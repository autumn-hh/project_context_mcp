import * as z from 'zod/v4';
import {createHash} from 'node:crypto';
import type {ProjectContextApp} from '../core/app.js';
import {ProjectContextError} from '../shared/errors.js';

const key=z.string().regex(/^[a-zA-Z0-9_.:/-]{1,128}$/);
export const planShape={requestId:key,nativeExecution:z.boolean().optional(),nodes:z.array(z.object({projectId:key,goal:z.string().trim().min(1).max(16000),
  after:z.array(key).max(15)}).strict()).min(1).max(16)};
const schema=z.object(planShape);
const invalid=()=>{throw new ProjectContextError('INVALID_TASK_OPTIONS','请检查联合任务的项目、重复项和依赖环。');};
const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');

// Validate the full graph before writing. Creation receipts allow recovery across project databases.
export function reconcilePlan(app:ProjectContextApp,input:z.infer<typeof schema>){
  const {requestId,nodes,nativeExecution}=schema.parse(input);
  const source = nativeExecution ? 'mcp:pipeline' : 'mcp:plan';
  if (nativeExecution && nodes.some(node => node.goal.length > 4000)) {
    throw new ProjectContextError('INVALID_TASK_OPTIONS', '原生执行指令每个项目最多 4000 字符。');
  }
  const ids=new Set(nodes.map(n=>n.projectId));
  if(ids.size!==nodes.length)invalid();
  for(const node of nodes){
    if(app.projects.get(node.projectId).archivedAt || new Set(node.after).size!==node.after.length || node.after.some(id=>!ids.has(id)))invalid();
  }
  const sorted:typeof nodes=[];
  const seen=new Set<string>();
  while(sorted.length<nodes.length){
    const ready=nodes.filter(n=>!seen.has(n.projectId)&&n.after.every(id=>seen.has(id)));
    if(!ready.length)invalid();
    for(const n of ready){sorted.push(n);seen.add(n.projectId);}
  }
  const refs=new Map<string,{projectId:string;taskId:string;status:string;stage?:string|undefined;blockedBy:string[]}>();
  const marker='plan:'+digest([requestId,nodes]);
  for(const {projectId,goal,after} of sorted){
    const deps=after.map(id=>refs.get(id)!);
    const blockedBy=deps.filter(d=>d.status!=='completed'||d.blockedBy.length).map(d=>d.projectId);
    const reason=[marker,...deps.map(d=>d.projectId+'/'+d.taskId)].join(' ');
    let task=app.startTask(projectId,goal,{source,requestId:'plan:'+digest(requestId),stage:'waiting',waitingReason:reason});
    const current=app.taskDetail(projectId,task.id);
    const options={source:'mcp:plan',expectedRevision:current.revision,requestId:marker+':'+current.revision};
    if(blockedBy.length && current.status==='in_progress' && current.checkpoint.stage==='backlog'){
      task=app.checkpoint(projectId,task.id,{stage:'waiting',waitingReason:reason},options);
    }else if(!blockedBy.length && current.status==='in_progress' && current.checkpoint.stage==='waiting' && current.checkpoint.waitingReason===reason){
      task=app.checkpoint(projectId,task.id,{stage:'backlog',waitingReason:''},options);
    }else task=current;
    refs.set(projectId,{projectId,taskId:task.id,status:task.status,stage:task.checkpoint.stage,blockedBy});
  }
  if (nativeExecution) {
    for (const { projectId, goal } of sorted) {
      const node = refs.get(projectId)!;
      if (node.status !== 'in_progress' || node.stage !== 'backlog' || node.blockedBy.length) continue;
      app.dispatchTask(projectId, { taskId: node.taskId, text: goal, requestId: marker, localExecution: { mode: 'new' } });
    }
  }
  return {items:[...refs.values()]};
}
