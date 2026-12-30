import * as z from 'zod/v4';
import {createHash} from 'node:crypto';
import type {ProjectContextApp} from '../core/app.js';
import {ProjectContextError} from '../shared/errors.js';
import {existsSync} from 'node:fs';
import {join} from 'node:path';
import {openDatabase} from '../storage/database.js';
import {taskDetail,type TaskRecord} from './task-service.js';

import {expectedDeliveriesSchema} from './delivery-evidence.js';
const key=z.string().regex(/^[a-zA-Z0-9_.:/-]{1,128}$/);
export const planShape={requestId:key,nativeExecution:z.boolean().optional(),nodes:z.array(z.object({projectId:key,goal:z.string().trim().min(1).max(16000),
  expectedDeliveries:expectedDeliveriesSchema.optional(),after:z.array(key).max(15)}).strict()).min(1).max(16)};
const schema=z.object(planShape);
const invalid=()=>{throw new ProjectContextError('INVALID_TASK_OPTIONS','请检查联合任务的项目、重复项和依赖环。');};
const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');

type Plan=z.infer<typeof schema>;
const scopedTaskId=(projectId:string,source:string,startId:string)=>'task_'+digest([projectId,source,startId]).slice(0,32);
function inspectPlan(app:ProjectContextApp,input:Plan){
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
  const marker='plan:'+digest([requestId,nodes]);
  return {sorted,marker,source,startId:'plan:'+digest(requestId)};
}

function planSnapshot(task:ReturnType<ProjectContextApp['readTaskDetail']>){
  return {
    id:task.id,status:task.status,updatedAt:task.updatedAt,execution:task.execution,
    executor:task.executor,progress:task.progress,verificationSummary:task.verificationSummary,
    checkpoint:{changedFiles:task.checkpoint.changedFiles,deliveries:task.checkpoint.deliveries},
    ...(task.localExecution?.sessionId && {localExecution:{sessionId:task.localExecution.sessionId}}),
    ...(task.previousEvidence && {previousEvidence:{deliveries:task.previousEvidence.deliveries,
      verificationSummary:task.previousEvidence.verificationSummary}}),
  };
}

// Resolve the same scoped id as startTask, then verify the immutable creation event.
// A status request must never create tasks, upgrade a schema or release a dependency.
export function readPlan(app:ProjectContextApp,input:Plan,includeProgress=false){
  const {sorted,marker,source,startId}=inspectPlan(app,input);
  const refs=new Map<string,{projectId:string;taskId:string;status:string;stage?:string|undefined;
    blockedBy:string[];snapshot?:ReturnType<typeof planSnapshot>}>();
  for(const {projectId,goal,after} of sorted){
    const taskId=scopedTaskId(projectId,source,startId);
    const deps=after.map(id=>refs.get(id)!);
    const reason=[marker,...deps.map(d=>d.projectId+'/'+d.taskId)].join(' ');
    const db=app.projects.projectDatabase(projectId,{readonly:true});
    try {
      const initial=db.prepare("SELECT snapshot_json FROM task_events WHERE task_id=? AND kind='created' AND source=? ORDER BY sequence LIMIT 1").pluck().get(taskId,source);
      if(typeof initial!=='string'||JSON.parse(initial).checkpoint.waitingReason!==reason)invalid();
      const blockedBy=deps.filter(d=>d.status!=='completed'||d.blockedBy.length).map(d=>d.projectId);
      // Only public native status reads need the display snapshot, never scheduler ticks.
      const detail=includeProgress ? app.readTaskDetail(db,taskId,blockedBy) : undefined;
      const task=detail ?? taskDetail(db,taskId);
      if(task.goal!==goal)invalid();
      const snapshot=detail && planSnapshot(detail);
      refs.set(projectId,{projectId,taskId,status:task.status,stage:task.checkpoint.stage,blockedBy,...(snapshot && {snapshot})});
    } finally { db.close(); }
  }
  return {items:[...refs.values()]};
}

const queuePath=(app:ProjectContextApp)=>join(app.storageRoot,'native-plans.db');
function queue(app:ProjectContextApp){
  const db=openDatabase(queuePath(app));
  try {
    db.exec('CREATE TABLE IF NOT EXISTS plans (id TEXT PRIMARY KEY, marker TEXT NOT NULL, payload TEXT, roots TEXT NOT NULL)');
    return db;
  } catch(error){db.close();throw error;}
}

// Persist only explicitly submitted native graphs. A registry entry is never inferred
// from a waiting task, an imported project, a read or a historical backlog.
export function reconcilePlan(app:ProjectContextApp,input:Plan){
  const plan=schema.parse(input);
  const {sorted,marker,source,startId}=inspectPlan(app,plan);
  const register=()=>{
    const ids=new Map<string,string>();
    for(const {projectId,goal,after} of sorted){
      const reason=[marker,...after.map(id=>id+'/'+ids.get(id))].join(' ');
      const task=app.startTask(projectId,goal,{source,requestId:startId,stage:'waiting',waitingReason:reason});
      ids.set(projectId,task.id);
    }
  };
  if(plan.nativeExecution){
    const roots=JSON.stringify(sorted.map(n=>app.projects.get(n.projectId).rootPath));
    const db=queue(app);
    try {
      db.transaction(()=>{
        const created=db.prepare('INSERT OR IGNORE INTO plans(id,marker,payload,roots) VALUES(?,?,?,?)').run(startId,marker,JSON.stringify(plan),roots);
        if(!db.prepare('SELECT 1 FROM plans WHERE id=? AND marker=? AND roots=?').get(startId,marker,roots))invalid();
        // Only publish the graph after all creation receipts exist. An explicit
        // retry can finish partial registration, a background tick never creates tasks.
        if(created.changes)register();
        else readPlan(app,plan);
      }).immediate();
    } finally {db.close();}
  } else register();
  return advance(app,sorted,marker,source,startId);
}

function advance(app:ProjectContextApp,sorted:Plan['nodes'],marker:string,source:string,startId:string){
  const refs=new Map<string,{projectId:string;taskId:string;status:string;stage?:string|undefined;blockedBy:string[]}>();
  for(const {projectId,after} of sorted){
    const deps=after.map(id=>refs.get(id)!);
    const blockedBy=deps.filter(d=>d.status!=='completed'||d.blockedBy.length).map(d=>d.projectId);
    const reason=[marker,...deps.map(d=>d.projectId+'/'+d.taskId)].join(' ');
    const current=app.taskDetail(projectId,scopedTaskId(projectId,source,startId));
    let task:TaskRecord=current;
    const options={source:'mcp:plan',expectedRevision:current.revision,requestId:marker+':'+current.revision};
    if(blockedBy.length && current.status==='in_progress' && current.checkpoint.stage==='backlog'){
      task=app.checkpoint(projectId,task.id,{stage:'waiting',waitingReason:reason},options);
    }else if(!blockedBy.length && current.status==='in_progress' && current.checkpoint.stage==='waiting' && current.checkpoint.waitingReason===reason){
      task=app.checkpoint(projectId,task.id,{stage:'backlog',waitingReason:''},options);
    }
    refs.set(projectId,{projectId,taskId:task.id,status:task.status,stage:task.checkpoint.stage,blockedBy});
  }
  if (source==='mcp:pipeline') {
    for (const { projectId, goal, expectedDeliveries } of sorted) {
      const node = refs.get(projectId)!;
      if (node.status !== 'in_progress' || node.stage !== 'backlog' || node.blockedBy.length) continue;
      app.dispatchTask(projectId, { taskId: node.taskId, text: goal, expectedDeliveries, requestId: marker, localExecution: { mode: 'new' } });
    }
  }
  return {items:[...refs.values()]};
}

export function advanceNativePlans(app:ProjectContextApp,report:(error:unknown)=>void){
  const ready=new Set<string>();
  if(!existsSync(queuePath(app)))return ready;
  const db=queue(app);
  try {
    const rows=db.prepare('SELECT id,marker,payload,roots FROM plans WHERE payload IS NOT NULL').all() as Array<{id:string;marker:string;payload:string;roots:string}>;
    for(const row of rows){
      try {
        const plan=schema.parse(JSON.parse(row.payload));
        const {sorted,marker,source,startId}=inspectPlan(app,plan);
        if(!plan.nativeExecution||marker!==row.marker||startId!==row.id||
          JSON.stringify(sorted.map(n=>app.projects.get(n.projectId).rootPath))!==row.roots)invalid();
        let {items}=readPlan(app,plan);
        if(items.some(n=>n.status==='in_progress' && (n.stage==='backlog'||(n.stage==='waiting'&&!n.blockedBy.length)))){
          items=advance(app,sorted,marker,source,startId).items;
        }
        for(const n of items)if(n.stage==='backlog'&&!n.blockedBy.length&&n.status==='in_progress')ready.add(n.projectId);
        if(items.every(n=>n.status!=='in_progress'))db.prepare('UPDATE plans SET payload=NULL WHERE id=?').run(row.id);
      } catch(error){report(error);}
    }
  } finally {db.close();}
  return ready;
}
