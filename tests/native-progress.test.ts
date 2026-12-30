import {expect,it,vi} from 'vitest';
import Database from 'better-sqlite3';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {executionState,nativeProgress,observeActivity,activityKind} from '../src/tasks/native-progress.js';
import type {TaskInstruction} from '../src/tasks/task-dispatch.js';
import type {TaskRecord} from '../src/tasks/task-service.js';

it('counts only recently observed turns, isolates instructions and hides command data',()=>{
  const root=mkdtempSync(join(tmpdir(),'progress-'));
  vi.useFakeTimers();
  try {
    const task={status:'in_progress',checkpoint:{verification:[],acceptance:[{criterion:'UI',status:'passed',evidence:'test'}]}} as unknown as TaskRecord;
    const current={id:'id',status:'claimed',deliveryStatus:'started',claimedAt:new Date().toISOString()} as TaskInstruction;
    const pending={id:'next',status:'pending'} as TaskInstruction;
    const read=()=>nativeProgress(root,task,[pending,current]);
    expect(nativeProgress(root,task,[pending])).toMatchObject({phase:'queued',active:false});
    expect(read().active).toBe(false);
    observeActivity(root,'id',[{type:'commandExecution',command:'npm test -- private'}]);
    expect(read()).toMatchObject({phase:'verifying',passed:1,total:1,activity:'运行测试',active:true,queued:false});
    expect(JSON.stringify(read())).not.toContain('private');
    expect(nativeProgress(root,task,[{...current,id:'other'}]).active).toBe(false);
    task.checkpoint.verification=[{command:'test',status:'failed'}];
    observeActivity(root,'id',[{type:'fileChange'}]);
    expect(read().phase).toBe('repairing');
    observeActivity(root,'id',[{type:'fileChange'}]);
    expect(read().timeline.map(e=>e.text)).toEqual(['Agent 已领取指令','运行测试','修改项目文件']);
    vi.advanceTimersByTime(21000);
    expect(read().active).toBe(false);
    observeActivity(root,'id',[]);
    observeActivity(root,'id');
    expect(read().active).toBe(false);
    expect(activityKind([{type:'reasoning'}])).toBe('running');
    task.checkpoint.stage='acceptance';
    expect(nativeProgress(root,task,[]).phase).toBe('review');
  } finally {vi.useRealTimers();rmSync(root,{recursive:true,force:true});}
});

it('detects missing heartbeats without confusing long commands or follow-ups with lost turns',()=>{
  const root=mkdtempSync(join(tmpdir(),'progress-'));
  vi.useFakeTimers();
  try {
    const task={status:'in_progress',checkpoint:{stage:'executing',verification:[]}} as unknown as TaskRecord;
    const current={id:'a',status:'claimed',deliveryStatus:'started',claimedAt:new Date().toISOString()} as TaskInstruction;
    const pending={id:'b',status:'pending'} as TaskInstruction;
    const read=()=>{
      const instructions=[pending,current];
      const progress=nativeProgress(root,task,instructions);
      return executionState({...task,instructions,progress,revision:1,verificationSummary:{total:0,unresolved:0}},'online');
    };
    vi.advanceTimersByTime(120000);
    expect(read()).toMatchObject({stage:'waiting',label:'会话心跳超时'});
    const heartbeat=()=>observeActivity(root,'a',[{type:'commandExecution'}]);
    heartbeat();
    vi.advanceTimersByTime(150000);
    heartbeat();
    expect(read()).toMatchObject({stage:'executing',label:'执行中'});
    vi.advanceTimersByTime(21000);
    expect(read()).toMatchObject({stage:'executing',label:'等待会话回执'});
    vi.advanceTimersByTime(99000);
    expect(read()).toMatchObject({stage:'waiting',label:'会话心跳超时'});
    heartbeat();
    expect(read().stage).toBe('executing');
    current.status='pending';
    current.deliveryStatus='unknown';
    expect(nativeProgress(root,task,[pending,current]).queued).toBe(false);
    expect(read()).toMatchObject({stage:'waiting',label:'投递待核实'});
    current.deliveryStatus='reserved';
    expect(read().label).toBe('正在投递');
    current.deliveryStatus='retry';
    expect(read().stage).toBe('queued');
  } finally {vi.useRealTimers();rmSync(root,{recursive:true,force:true});}
});

it('keeps only distinct milestones from this claim through receipt',()=>{
  const db=new Database(':memory:');
  try {
    db.exec('CREATE TABLE task_events(sequence INTEGER PRIMARY KEY,task_id TEXT,source TEXT,recorded_at TEXT,snapshot_json TEXT)');
    const add=(at:string,summary:string,source='checkpoint')=>db.prepare('INSERT INTO task_events VALUES(NULL,?,?,?,?)')
      .run('t',source,at,JSON.stringify({checkpoint:{summary}}));
    add('1','old','agent:claim'); add('2','old','agent:claim'); add('3','old'); add('4','changes');
    add('5','changes'); add('6','token=abc'); add('8','later');
    const task={id:'t',status:'in_progress',checkpoint:{verification:[]}} as unknown as TaskRecord;
    const turn={status:'done',deliveryStatus:'completed',claimedAt:'2',resolvedAt:'7'} as TaskInstruction;
    const progress=nativeProgress('',task,[turn],db);
    expect(progress.timeline.map(e=>e.text)).toEqual(['Agent 已领取指令','changes','已收到本轮回执']);
    expect(progress).toMatchObject({startedAt:'2',finishedAt:'7',active:false});
  } finally {db.close();}
});

it('separates queued instructions, current turns, dependency waits and confirmation',()=>{
  const state=(instructions:Partial<TaskInstruction>[],patch={},deps:string[]=[])=>executionState({
    status:'in_progress',revision:7,checkpoint:{stage:'acceptance',next:[],blockers:[]},
    verificationSummary:{total:1,unresolved:0},awaitingUser:true,instructions,...patch
  } as Parameters<typeof executionState>[0],'offline',deps);
  const done:Partial<TaskInstruction>={status:'done',deliveryStatus:'completed'};
  expect(state([done])).toMatchObject({stage:'acceptance',canConfirm:true,reviewRevision:7});
  expect(state([done],{verificationSummary:{total:2,unresolved:1}})).toMatchObject({reviewRequired:true});
  expect(state([{status:'pending'},done])).toMatchObject({stage:'queued',label:'执行器离线'});
  expect(state([{status:'pending'},{status:'claimed'}],{progress:{phase:'verifying'}})).toMatchObject({stage:'executing',label:'验证中'});
  expect(state([{status:'failed'}])).toMatchObject({stage:'error',reviewRevision:7});
  expect(state([done],{},['parent'])).toEqual({stage:'waiting',label:'等待依赖',message:'等待前置项目完成'});
  expect(state([],{status:'cancelled',stopping:true}).stage).toBe('stopping');
  expect(state([],{status:'completed'}).stage).toBe('completed');
});
