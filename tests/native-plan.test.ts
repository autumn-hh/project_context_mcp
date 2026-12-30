import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ProjectContextApp} from '../src/core/app.js';
import {advanceNativePlans,readPlan,reconcilePlan} from '../src/tasks/task-plan.js';

let app:ProjectContextApp,root:string,a:string,b:string;
beforeEach(async()=>{
  root=await mkdtemp(join(tmpdir(),'plan-isolated-'));
  vi.stubEnv('PROJECT_CONTEXT_HOME',join(root,'context'));
  vi.stubEnv('PROJECT_CONTEXT_ALLOWED_ROOTS',root);
  app=await ProjectContextApp.create();
  await mkdir(join(root,'a'));
  await mkdir(join(root,'b'));
  a=(await app.openProject(join(root,'a'))).id;
  b=(await app.openProject(join(root,'b'))).id;
});
afterEach(async()=>{app.close();vi.unstubAllEnvs();await rm(root,{recursive:true,force:true});});
const graph=()=>({requestId:'native-plan',nativeExecution:true,nodes:[
  {projectId:a,goal:'produce',after:[]},{projectId:b,goal:'consume',after:[a]}]});
const run=()=>advanceNativePlans(app,error=>{throw error;});
function finish(taskId:string){
  const sessionId='664690b3-e670-4b41-838d-d9d66e8512db';
  expect(app.localSessionProvisionReserve(a,taskId,'lease')).toBe(true);
  expect(app.localSessionProvisionBind(a,taskId,'lease',sessionId)).toBe(true);
  const args={projectId:'local-codex',sessionId,deliveryId:'delivery',instructionId:app.taskDetail(a,taskId).instructions[0]!.id};
  expect(app.sessionRunnerReserve(a,args).granted).toBe(true);
  app.sessionRunnerAck(a,{...args,turnId:'turn',outcome:'started'});
  app.checkpoint(a,taskId,{stage:'acceptance',summary:'verified',acceptance:[{criterion:'ok',evidence:'fixture',status:'passed'}],verification:[{command:'test',status:'passed'}]});
  app.sessionRunnerFinish(a,{...args,observedCommands:[{command:'test',exitCode:0}],turnId:'turn',result:'verified',outcome:'completed'});
  expect(app.task(a,taskId).status).toBe('completed');
}

it('reads without writes and releases a dependent once after executor restart',async()=>{
  const input=graph();
  expect(()=>readPlan(app,input)).toThrow();
  expect(app.tasks(a)).toHaveLength(0);
  const plan=reconcilePlan(app,input);
  expect(readPlan(app,input)).toEqual(plan);
  const [up,down]=plan.items;
  const revision=app.taskDetail(b,down!.taskId).revision;
  const snapshots=readPlan(app,input,true);
  expect(snapshots.items).toMatchObject([{snapshot:{execution:{stage:'queued'}}},
    {snapshot:{execution:{stage:'waiting',label:'等待依赖'}}}]);
  expect(JSON.stringify(snapshots)).not.toMatch(/instructions|waitingReason|command/);
  finish(up!.taskId);
  expect(readPlan(app,input).items[1]).toMatchObject({stage:'waiting',blockedBy:[]});
  expect(app.taskDetail(b,down!.taskId)).toMatchObject({revision,instructions:[]});
  app.close();app=await ProjectContextApp.create({initializeProjects:false});
  expect(run().has(b)).toBe(true);
  run();
  expect(app.taskDetail(b,down!.taskId).instructions).toHaveLength(1);
});

it('does not promote paused or unrelated backlog tasks, or accept changed graphs',()=>{
  const input=graph();
  const plan=reconcilePlan(app,input);
  const unrelated=app.startTask(b,'older',{stage:'backlog'});
  const [up,down]=plan.items;
  app.checkpoint(b,down!.taskId,{stage:'paused',waitingReason:'user'});
  finish(up!.taskId);
  run();
  expect(app.taskDetail(b,down!.taskId)).toMatchObject({checkpoint:{stage:'paused'},instructions:[]});
  expect(app.taskDetail(b,unrelated.id).instructions).toEqual([]);
  input.nodes[1]!.after=[];
  expect(()=>reconcilePlan(app,input)).toThrow();
  expect(()=>readPlan(app,input)).toThrow();
});

it('does not release a cancelled dependency, register on read, or execute non-native plans',()=>{
  const input=graph();
  const manual=reconcilePlan(app,{...input,nativeExecution:false});
  const active=reconcilePlan(app,input);
  expect(reconcilePlan(app,input)).toEqual(active);
  app.cancelTask(a,active.items[0]!.taskId);
  expect(run().size).toBe(0);
  expect(readPlan(app,input).items[1]).toMatchObject({stage:'waiting',blockedBy:[a]});
  for(const n of [...manual.items,active.items[1]!]){
    expect(app.taskDetail(n.projectId,n.taskId).instructions).toEqual([]);
  }
});
