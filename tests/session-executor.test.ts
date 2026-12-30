import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { migrateProject } from "../src/storage/schema.js";
import { dispatchTask, listTaskInstructions } from "../src/tasks/task-dispatch.js";
import { sessionRunnerDiscover, sessionRunnerReserve, sessionRunnerAck, sessionRunnerFinish, localSessionProvisionReserve,
  localSessionProvisionBind, localSessionProvisionRelease } from "../src/tasks/session-runner.js";
import { LOCAL_EXECUTION_PROJECT_ID, taskLocalExecution } from "../src/tasks/task-dispatch.js";
import { provisionLocalThread, runSessionInstruction, startSessionExecutor } from "../src/tasks/session-executor.js";
import { CodexRpcError } from "../src/tasks/codex-daemon.js";
import * as daemon from "../src/tasks/codex-daemon.js";
import { ProjectContextApp } from "../src/core/app.js";

const p = "a822f91a-bece-4bf8-bd55-66733109d2b7";
const session = "69ea2f9a-5fe9-417c-94c6-0554d048e31f";
const root = process.cwd();
let db: Database.Database;
beforeEach(() => { db = new Database(":memory:"); migrateProject(db); });
afterEach(() => db.close());
it("provisions one dedicated thread in the registered workspace with the user's existing Codex settings", async () => {
  const {taskId} = dispatchTask(db, { text:"执行测试", requestId:"first", localExecution:{mode:"new"} });
  const app = {
    localSessionProvisionReserve: (_:string, task:string, lease:string) => localSessionProvisionReserve(db,task,lease),
    localSessionProvisionBind: (_:string, task:string, lease:string,id:string) => localSessionProvisionBind(db,task,lease,id),
    localSessionProvisionRelease: (_:string, task:string, lease:string) => localSessionProvisionRelease(db,task,lease),
  } as ProjectContextApp;
  const request = vi.fn(async () => ({thread:{id:session,cwd:root,status:{type:"idle"}}}));
  await Promise.all([provisionLocalThread(app,"local",root,taskId,{request}), provisionLocalThread(app,"local",root,taskId,{request})]);
  expect(request.mock.calls).toEqual([["thread/start",{cwd:root,ephemeral:false}]]);
  expect(taskLocalExecution(db,taskId)).toMatchObject({mode:"new",sessionId:session,provisioning:false});
  expect(sessionRunnerDiscover(db,LOCAL_EXECUTION_PROJECT_ID).pending[0]).toMatchObject({taskId,localMode:"new",sessionId:session});
});

it("discards an unbound empty thread if the task changes during provisioning", async () => {
  const app = {localSessionProvisionReserve:()=>true,localSessionProvisionBind:()=>false} as unknown as ProjectContextApp;
  const request = vi.fn(async () => ({thread:{id:session,cwd:root,status:{type:"idle"}}}));
  await provisionLocalThread(app,"local",root,"stale",{request});
  expect(request.mock.calls).toEqual([["thread/start",{cwd:root,ephemeral:false}],["thread/unsubscribe",{threadId:session}]]);
});

it("recreates only an empty dedicated thread after Codex confirms its rollout was never written", async () => {
  const reset = vi.fn(() => true);
  const app = { localSessionProvisionRetryEmpty: reset } as unknown as ProjectContextApp;
  const job = { localMode:"new" as const, taskId:"t", instructionId:"i", sessionId:session, text:"check" };
  const request = vi.fn(async (method: string) => {
    throw new CodexRpcError(-32600, method === "thread/read" ? "thread not loaded: " + session : "no rollout found for thread id " + session);
  });
  await runSessionInstruction(app,"local",root,LOCAL_EXECUTION_PROJECT_ID,job,{request});
  expect(reset).toHaveBeenCalledWith("local", "t", session);
});

it("resumes the chosen persisted local history on dispatch and waits until the same thread is idle", async () => {
  const app = {
    sessionRunnerReserve: vi.fn(() => ({ granted: true, text: "follow up" })),
    sessionRunnerAck: vi.fn(),
  } as unknown as ProjectContextApp;
  const job = { localMode: "existing" as const, taskId: "t", instructionId: "i", sessionId: session, text: "follow up" };
  let status = "notLoaded";
  const metadata = () => ({ id: session, cwd: root, status: { type: status } });
  const request = vi.fn(async (method: string, args: Record<string, unknown>) => {
    if (method === "thread/list") return { data: [metadata()], nextCursor: null };
    expect(args.threadId).toBe(session);
    if (method === "thread/resume") { status = "active"; return { thread: metadata() }; }
    if (method === "turn/start") return { turn: { id: "follow-up-turn" } };
    throw Error("Unexpected call " + method);
  });
  const run = () => runSessionInstruction(app, "local", root, LOCAL_EXECUTION_PROJECT_ID, job, {request});
  await run();
  expect(app.sessionRunnerReserve).not.toHaveBeenCalled();
  status = "idle";
  await run();
  expect(request.mock.calls.map(([method]) => method)).toEqual(["thread/list", "thread/resume", "thread/list", "turn/start"]);
  expect(app.sessionRunnerAck).toHaveBeenCalledWith("local", expect.objectContaining({sessionId:session,turnId:"follow-up-turn"}));
});

it("never substitutes a new thread for an archived, foreign or missing selected history", async () => {
  const app = { localSessionProvisionRetryEmpty: vi.fn(), sessionRunnerReserve: vi.fn() } as unknown as ProjectContextApp;
  const job = { localMode: "existing" as const, taskId: "t", instructionId: "i", sessionId: session, text: "follow up" };
  const item = { id: session, cwd: root, status: { type: "notLoaded" } };
  let visible = false;
  const request = vi.fn(async (method: string) => {
    if (method === "thread/list") return { data: [{ ...item, cwd: visible ? root : root + "/src" }], nextCursor: null };
    if (method === "thread/loaded/list") return { data: [], nextCursor: null };
    if (method === "thread/resume") throw new CodexRpcError(-32600, "no rollout found for thread id " + session);
    throw Error(method);
  });
  const run = () => runSessionInstruction(app, "local", root, LOCAL_EXECUTION_PROJECT_ID, job, {request});
  await expect(run()).rejects.toMatchObject({code: "LOCAL_SESSION_UNAVAILABLE"});
  expect(request.mock.calls.map(([method]) => method)).not.toContain("thread/resume");
  visible = true;
  await expect(run()).rejects.toThrow("no rollout found");
  expect(app.localSessionProvisionRetryEmpty).not.toHaveBeenCalled();
  expect(app.sessionRunnerReserve).not.toHaveBeenCalled();
});
function setup() {
  const task = dispatchTask(db, { text: "verify", sessionUrl: `http://localhost/?projectId=${p}&sessionId=${session}`, requestId: "r" });
  const bind = <T, R>(fn: (db: Database.Database, input: T) => R) => (_: string, input: T) => fn(db, input);
  const app = { sessionRunnerReserve: bind(sessionRunnerReserve), sessionRunnerAck: bind(sessionRunnerAck),
    sessionRunnerFinish: bind(sessionRunnerFinish) } as ProjectContextApp;
  const queue = () => sessionRunnerDiscover(db, p);
  const get = () => listTaskInstructions(db, task.taskId)[0]!;
  const run = (rpc: { request(method: string, args: Record<string, unknown>): Promise<unknown> }) =>
    runSessionInstruction(app, "local", root, p, queue().deliveries[0] ?? queue().pending[0]!, rpc);
  return { get, run };
}

it("holds busy, offline and wrong-workspace threads; reconnects to the same turn after a lost acknowledgement", async () => {
  const { get, run } = setup();
  let status = "notLoaded", cwd = root, deliveryId: unknown, starts = 0;
  const rpc = { request: vi.fn(async (method, args) => {
    expect(args.threadId).toBe(session);
    if (method === "thread/read") return { thread: { id: session, cwd, status: { type: status } } };
    if (method === "turn/start") { starts++; deliveryId = args.clientUserMessageId; throw new Error("connection lost"); }
    if (method === "thread/turns/list") return { nextCursor: null, data: [{ id: "turn-1", status: "completed", items: [
      { type: "userMessage", clientId: deliveryId }, { type: "agentMessage", text: "still testing", phase: "commentary" },
      { type: "agentMessage", text: "passed", phase: "final_answer" },
    ] }] };
    throw Error(method);
  }) };
  await run(rpc); status = "active"; await run(rpc);
  status = "idle"; cwd = root + "/src"; await run(rpc);
  expect(get()).toMatchObject({ status: "pending", deliveryStatus: null });
  cwd = root;
  await expect(run(rpc)).rejects.toThrow("connection lost");
  expect(get()).toMatchObject({ status: "pending", deliveryStatus: "unknown" });
  await run(rpc);
  expect(get()).toMatchObject({ status: "done", deliveryStatus: "completed", result: "passed" });
  expect(starts).toBe(1);
});

it("retries a definitively rejected request when the same thread is ready", async () => {
  const { get, run } = setup();
  let available = false;
  const rpc = { request: async (method: string) => {
    if (method === "thread/read") return { thread: { id: session, cwd: root, status: { type: "idle" } } };
    if (!available) throw new CodexRpcError(-32602, "thread unavailable");
    return { turn: { id: "turn-2" } };
  } };
  await expect(run(rpc)).rejects.toThrow("thread unavailable");
  expect(get()).toMatchObject({ status: "pending", deliveryStatus: "retry" });
  available = true; await run(rpc);
  expect(get()).toMatchObject({ status: "claimed", deliveryStatus: "started" });
});

it('reconciles a lost native acknowledgement after a daemon restart without resending', async () => {
  const {taskId} = dispatchTask(db, {text:'verify',requestId:'restart',localExecution:{mode:'new'}});
  localSessionProvisionReserve(db,taskId,'lease');
  localSessionProvisionBind(db,taskId,'lease',session);
  const bind = <T, R>(fn: (db: Database.Database, input: T) => R) => (_: string, input: T) => fn(db, input);
  const app = {sessionRunnerReserve:bind(sessionRunnerReserve),sessionRunnerAck:bind(sessionRunnerAck),
    sessionRunnerFinish:bind(sessionRunnerFinish)} as ProjectContextApp;
  let deliveryId: unknown;
  const request = vi.fn(async (method:string,args:Record<string,unknown>) => {
    expect(args.threadId).toBe(session);
    if (method==='thread/read') {
      if (deliveryId) throw new CodexRpcError(-32600,'thread not loaded: '+session);
      return {thread:{id:session,cwd:root,status:{type:'idle'}}};
    }
    if (method==='turn/start') { deliveryId=args.clientUserMessageId; throw Error('disconnect'); }
    if (method==='thread/resume') return {thread:{id:session,cwd:root,status:{type:'idle'}}};
    if (method==='thread/turns/list') return {nextCursor:null,data:[{id:'original',status:'completed',items:[
      {type:'userMessage',clientId:deliveryId},{type:'agentMessage',text:'verified',phase:'final_answer'},
    ]}]};
    throw Error(method);
  });
  const run=()=>{
    const queue=sessionRunnerDiscover(db,LOCAL_EXECUTION_PROJECT_ID);
    return runSessionInstruction(app,'local',root,LOCAL_EXECUTION_PROJECT_ID,queue.deliveries[0]??queue.pending[0]!,{request});
  };
  await expect(run()).rejects.toThrow('disconnect');
  expect(listTaskInstructions(db,taskId)[0]?.deliveryStatus).toBe('unknown');
  await run();
  expect(request.mock.calls.map(([method])=>method)).toEqual(['thread/read','turn/start','thread/read','thread/resume','thread/turns/list']);
  expect(listTaskInstructions(db,taskId)[0]).toMatchObject({status:'done',result:'verified'});
});

it('passes only command outcomes from the matched native turn to the acceptance gate', async () => {
  const finish=vi.fn();
  const app={sessionRunnerFinish:finish} as unknown as ProjectContextApp;
  const job={taskId:'t',instructionId:'i',sessionId:session,deliveryId:'d',state:'started' as const,
    localMode:'new' as const,turnId:'mine',updatedAt:new Date().toISOString()};
  const item={type:'commandExecution',command:'npm test',exitCode:0,status:'completed',aggregatedOutput:'private'};
  const request=async(method:string)=>method==='thread/read' ? {thread:{id:session,cwd:root,status:{type:'idle'}}} : {
    nextCursor:null,data:[{id:'other',status:'completed',items:[item]},
      {id:'mine',status:'completed',items:[item,{...item,status:'failed',exitCode:1},
        {...item,status:'inProgress'},{...item,exitCode:null},{...item,type:'agentMessage'}]}]};
  await runSessionInstruction(app,'local',root,LOCAL_EXECUTION_PROJECT_ID,job,{request});
  expect(finish.mock.calls[0]?.[1].observedCommands).toEqual([0,1,null,null].map(exitCode=>({command:'npm test',exitCode})));
  expect(JSON.stringify(finish.mock.calls)).not.toContain('private');
});

it('never replaces or replays an uncertain delivery when the dedicated history is missing or mismatched', async () => {
  const app = {localSessionProvisionRetryEmpty:vi.fn(),sessionRunnerAck:vi.fn()} as unknown as ProjectContextApp;
  const job = {taskId:'t',instructionId:'i',sessionId:session,deliveryId:'lost',state:'unknown' as const,
    localMode:'new' as const,turnId:null,updatedAt:new Date(0).toISOString()};
  let missing=true;
  const request=vi.fn(async(method:string)=>{
    if (method==='thread/read') return {thread:{id:session,cwd:root,status:{type:'notLoaded'}}};
    if (method!=='thread/resume') throw Error(method);
    if (missing) throw new CodexRpcError(-32600,'no rollout found for thread id '+session);
    return {thread:{id:session,cwd:root+'/src',status:{type:'idle'}}};
  });
  const run=()=>runSessionInstruction(app,'local',root,LOCAL_EXECUTION_PROJECT_ID,job,{request});
  await expect(run()).rejects.toThrow('no rollout found');
  missing=false;
  await run();
  expect(app.localSessionProvisionRetryEmpty).not.toHaveBeenCalled();
  expect(app.sessionRunnerAck).not.toHaveBeenCalled();
});

it('interrupts only the matched running native turn and waits for confirmation', async () => {
  const app = {pipelineStopRequested:vi.fn(()=>true),sessionRunnerFinish:vi.fn()} as unknown as ProjectContextApp;
  const job = {taskId:'t',instructionId:'i',sessionId:session,deliveryId:'delivery',state:'started' as const,
    localMode:'new' as const,turnId:'mine',updatedAt:new Date().toISOString()};
  const request=vi.fn(async(method:string, _args:unknown)=>method==='thread/read' ?
    {thread:{id:session,cwd:root,status:{type:'notLoaded'}}} : method==='thread/resume' ?
    {thread:{id:session,cwd:root,status:{type:'active'}}} : {data:['other','mine'].map(id=>({id,status:'inProgress',items:[]})),nextCursor:null});
  await runSessionInstruction(app,'local',root,LOCAL_EXECUTION_PROJECT_ID,job,{request});
  expect(request).toHaveBeenLastCalledWith('turn/interrupt',{threadId:session,turnId:'mine'});
  expect(app.sessionRunnerFinish).not.toHaveBeenCalled();
});

it('reconciles empty idle history without reissuing an uncertain turn after two minutes',async()=>{
  const ack=vi.fn();
  const app={sessionRunnerAck:ack} as unknown as ProjectContextApp;
  const job={taskId:'t',instructionId:'i',sessionId:session,deliveryId:'lost',turnId:null,updatedAt:new Date(0).toISOString()};
  const request=vi.fn(async(method:string)=>method==='thread/read' ?
    {thread:{id:session,cwd:root,status:{type:'idle'}}}:{data:[],nextCursor:null});
  for(const state of ['reserved','unknown'] as const) await runSessionInstruction(app,'local',root,p,{...job,state},{request});
  expect(ack).toHaveBeenCalledTimes(1);
  expect(ack).toHaveBeenCalledWith('local',expect.objectContaining({deliveryId:'lost',outcome:'unknown'}));
  expect(request.mock.calls.flat()).not.toContain('turn/start');
});

it('backs off rejected model requests independently and replaces a broken connection before the next job',async()=>{
  vi.useFakeTimers();
  vi.stubEnv('CODE_TERMINAL_STATE',root+'/nonexistent-executor-fixture.json');
  const attempts = new Map<string,number>();
  const jobs=['network','rate','model','healthy'].map(instructionId=>({instructionId,taskId:instructionId,sessionId:instructionId,text:'test'}));
  let finish:()=>void;
  const app={storageRoot:root+'/nonexistent-executor-storage',projects:{list:()=>[{id:'local',rootPath:root}]},
    sessionExecutorMayHaveJobs:()=>true,localSessionProvisionList:()=>[],
    sessionRunnerDiscover:()=>({pending:jobs,deliveries:[]}),close:()=>finish()};
  vi.spyOn(ProjectContextApp,'create').mockResolvedValue(app as unknown as ProjectContextApp);
  vi.spyOn(console,'error').mockImplementation(()=>{});
  const broken={request:vi.fn().mockRejectedValue(Error('disconnected')),close:vi.fn()};
  const working={request:vi.fn(async(method:string,args:Record<string,unknown>)=>{
    const id=String(args.threadId);
    attempts.set(id,(attempts.get(id)??0)+1);
    if(id==='rate')throw new CodexRpcError(429,'rate limit');
    if(id==='model')throw new CodexRpcError(-32602,'model not found');
    return {thread:{id,cwd:root,status:{type:'active'}}};
  }),close:vi.fn()};
  const connect=vi.spyOn(daemon,'connectCodexDaemon').mockResolvedValueOnce(broken).mockResolvedValue(working);
  const stop=startSessionExecutor();
  const tick=async(ms=3500)=>{
    const done=new Promise<void>(resolve=>{finish=resolve;});
    await vi.advanceTimersByTimeAsync(ms);
    await done;
    await vi.advanceTimersByTimeAsync(0);
  };
  try {
    await tick(150);
    expect(broken.close).toHaveBeenCalledTimes(1);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(attempts.get('healthy')).toBe(1);
    for(let i=0;i<8;i++)await tick();
    expect(attempts.get('network')).toBe(8);
    expect(attempts.get('healthy')).toBe(9);
    expect(attempts.get('rate')).toBe(1);
    await tick();
    expect(attempts.get('rate')).toBe(2);
    expect(attempts.get('model')).toBe(1);
    for(let i=0;i<26;i++)await tick();
    expect(attempts.get('model')).toBe(2);
    expect(connect).toHaveBeenCalledTimes(2);
  } finally {
    await stop();vi.restoreAllMocks();vi.unstubAllEnvs();vi.useRealTimers();
  }
});
