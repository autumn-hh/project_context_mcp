import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {mkdtemp,mkdir,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ProjectContextApp} from '../src/core/app.js';

let app:ProjectContextApp,root:string,dir:string,project:string;
beforeEach(async()=>{
  root=await mkdtemp(join(tmpdir(),'native-gate-'));
  dir=join(root,'project');await mkdir(dir);
  vi.stubEnv('PROJECT_CONTEXT_HOME',join(root,'context'));
  vi.stubEnv('PROJECT_CONTEXT_ALLOWED_ROOTS',root);
  await writeFile(join(dir,'a.js'),'export const x=1');
  app=await ProjectContextApp.create();project=(await app.openProject(dir)).id;
});
afterEach(async()=>{app.close();vi.unstubAllEnvs();await rm(root,{recursive:true,force:true});});
const sessionId='664690b3-e670-4b41-838d-d9d66e8512db';
function start(taskId:string,deliveryId='first'){
  if(deliveryId==='first'){
    app.localSessionProvisionReserve(project,taskId,'lease');
    app.localSessionProvisionBind(project,taskId,'lease',sessionId);
  }
  const args={projectId:'local-codex',sessionId,deliveryId,instructionId:app.taskDetail(project,taskId).instructions[0]!.id};
  expect(app.sessionRunnerReserve(project,args).granted).toBe(true);
  app.sessionRunnerAck(project,{...args,turnId:deliveryId,outcome:'started'});
  return {...args,turnId:deliveryId,result:'fixture',outcome:'completed' as const};
}
function report(taskId:string,changedFiles=['a.js']){
  app.checkpoint(project,taskId,{stage:'acceptance',summary:'fixture',changedFiles,blockers:[],next:[],
    acceptance:[{criterion:'x=2',evidence:'fixture',status:'passed'}],verification:[{command:'test',status:'passed'}]});
}
it('cannot accept an unchanged existing file as a source edit',()=>{
  const {taskId}=app.routePipeline(project,{requestId:'edit',text:'Change x to 2'});
  const turn=start(taskId);
  app.checkpoint(project,taskId,{expectedDeliveries:[{kind:'source',path:'a.js'}]});
  report(taskId);app.sessionRunnerFinish(project,{...turn,observedCommands:[{command:'test',exitCode:0}]});
  expect(app.task(project,taskId).status).toBe('in_progress');
  app.sessionRunnerFinish(project,turn);
  expect(app.taskDetail(project,taskId).instructions).toHaveLength(2);
  const retry=start(taskId,'repair');report(taskId);
  app.sessionRunnerFinish(project,{...retry,observedCommands:[{command:'test',exitCode:0}]});
  expect(app.taskDetail(project,taskId).instructions).toHaveLength(2);
  expect(app.task(project,taskId).checkpoint.blockers.join()).toContain('内容未变化');
});
it('keeps an unnamed EXE requirement until its path is supplied',()=>{
  const {taskId}=app.routePipeline(project,{requestId:'exe',text:'build Windows EXE',expectedDeliveries:[{kind:'requirement',type:'exe'}]});
  const turn=start(taskId);report(taskId,[]);
  app.sessionRunnerFinish(project,{...turn,observedCommands:[{command:'test',exitCode:0}]});
  expect(app.task(project,taskId).checkpoint.summary).toContain('EXE');
  expect(app.task(project,taskId).status).toBe('in_progress');
});
const targets=[{kind:'source' as const,path:'a.js'}];
it('checks the original working copy and the current turn only',async()=>{
  const args={requestId:'modify',text:'modify a.js',expectedDeliveries:targets};
  const {taskId}=app.routePipeline(project,args);
  expect(()=>app.routePipeline(project,{...args,expectedDeliveries:[]})).toThrow();
  const turn=start(taskId);
  await writeFile(join(dir,'a.js'),'export const x=2');
  app.checkpoint(project,taskId,{expectedDeliveries:targets});report(taskId);
  app.sessionRunnerFinish(project,{...turn,observedCommands:[{command:'pwsh -Command "test"',exitCode:0}]});
  expect(app.task(project,taskId).status).toBe('completed');
});
it('rejects a made-up pass and a failed retry without replaying a push',async()=>{
  const {taskId}=app.routePipeline(project,{requestId:'push',text:'modify and push a.js',expectedDeliveries:targets});
  const turn=start(taskId);await writeFile(join(dir,'a.js'),'export const x=2');report(taskId);
  app.sessionRunnerFinish(project,{...turn,observedCommands:[{command:'test',exitCode:0},{command:'test',exitCode:1}]});
  expect(app.taskDetail(project,taskId).instructions).toHaveLength(1);
  expect(()=>app.completeTask(project,taskId,{blockers:[]})).toThrow('成功执行回执');
});
it('cannot omit a requested artifact or reuse a previous verification',()=>{
  const {taskId}=app.routePipeline(project,{requestId:'build',text:'build app.exe',expectedDeliveries:[{kind:'artifact',path:'app.exe'}]});
  const turn=start(taskId);report(taskId,[]);
  app.sessionRunnerFinish(project,{...turn,observedCommands:[{command:'test',exitCode:0}]});
  const retry=start(taskId,'repair');report(taskId,[]);app.sessionRunnerFinish(project,retry);
  const reason=app.task(project,taskId).checkpoint.blockers.join();
  expect(reason).toContain('app.exe');expect(reason).toContain('成功执行回执');
});
