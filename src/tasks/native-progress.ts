import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { SqliteDatabase } from '../storage/database.js';
import type { TaskInstruction } from './task-dispatch.js';
import type { TaskRecord } from './task-service.js';
import { summarizeVerification } from './task-verification.js';

// Only publish categories. Raw commands, arguments, outputs and private model items stay in the daemon.
const labels = {
  running:'处理任务', command:'执行本地命令', files:'修改项目文件', search:'检索项目',
  tool:'调用工具', test:'运行测试', build:'构建项目', check:'检查代码', update:'汇报进展',
};
type Kind = keyof typeof labels;
type Item = {type:string;command?:string|null|undefined};
export function activityKind(items:Item[]):Kind {
  for (let i=items.length-1;i>=0;i--) {
    const item=items[i]!;
    switch(item.type){
      case 'commandExecution': {
        const cmd=item.command ?? '';
        if (/\b(vitest|pytest|jest|test|playwright)\b/i.test(cmd)) return 'test';
        if (/\b(build|compile|package)\b/i.test(cmd)) return 'build';
        if (/\b(lint|typecheck|tsc|check)\b/i.test(cmd)) return 'check';
        if (/\b(rg|grep|Get-Content|Select-String)\b/i.test(cmd)) return 'search';
        return 'command';
      }
      case 'fileChange':return 'files';
      case 'webSearch':return 'search';
      case 'mcpToolCall':case 'dynamicToolCall':return 'tool';
      case 'agentMessage':return 'update';
    }
  }
  return 'running';
}
const location=(root:string,id:string)=>join(root,'activity-'+createHash('sha256').update(id).digest('hex')+'.json');
// Transient liveness must not advance task revisions or trigger index/sync work.
export function observeActivity(root:string,id:string,items?:Item[]){
  try {
    const path=location(root,id);
    if(!items){unlinkSync(path);return;}
    const kind=activityKind(items), now=Date.now(), count=items.length;
    const prior=readActivity(root,id), samples=prior?.samples ?? [];
    if(samples.at(-1)?.kind!==kind) samples.push({kind,at:now});
    writeFileSync(path,JSON.stringify({kind,count,seen:now,at:prior?.kind===kind && prior.count===count ? prior.at : now,
      samples:samples.slice(-12)}));
  } catch { /* a missing sample never interrupts instruction delivery */ }
}
type Sample={kind:Kind;at:number};
function readActivity(root:string,id:string){
  try {
    const s=JSON.parse(readFileSync(location(root,id),'utf8'));
    if(typeof s.kind==='string' && Object.hasOwn(labels,s.kind) && Number.isSafeInteger(s.seen) &&
      Number.isSafeInteger(s.at) && s.at>0 && s.at<=s.seen && s.seen<=Date.now()) {
      const samples:Sample[]=Array.isArray(s.samples)?s.samples.slice(-12).filter((v:Sample)=>
        typeof v?.kind==='string' && Object.hasOwn(labels,v.kind) && Number.isSafeInteger(v.at) && v.at>0 && v.at<=s.seen):[{kind:s.kind,at:s.at}];
      return {kind:s.kind as Kind,count:s.count,at:s.at,seen:s.seen,samples,fresh:Date.now()-s.seen<20000};
    }
  } catch { /* no recent observation */ }
}
type Entry={at:string;kind:'started'|'activity'|'checkpoint'|'result';text:string};
function timelineFor(db:SqliteDatabase|undefined,id:string,turn:TaskInstruction|undefined,samples:Sample[]){
  const startedAt=turn?.claimedAt, finishedAt=turn?.resolvedAt;
  if(!startedAt) return {timeline:[] as Entry[]};
  const timeline:Entry[]=[{at:startedAt,kind:'started',text:'Agent 已领取指令'}];
  for(const sample of samples) timeline.push({at:new Date(sample.at).toISOString(),kind:'activity',text:labels[sample.kind]});
  // Compare with the claim snapshot to exclude inherited summaries and unrelated status updates.
  if(db){
    const rows=db.prepare(`SELECT recorded_at AS at,json_extract(snapshot_json,'$.checkpoint.summary') AS summary
      FROM task_events WHERE task_id=? AND sequence >= (SELECT max(sequence) FROM task_events
        WHERE task_id=? AND source='agent:claim' AND recorded_at>=?) AND (? IS NULL OR recorded_at<=?)
      ORDER BY sequence DESC LIMIT 64`).all(id,id,startedAt,finishedAt??null,finishedAt??null) as {at:string;summary:string|null}[];
    const seen=new Set<string>();
    rows.reverse().forEach(({at,summary},index)=>{
      if(typeof summary!=='string') return;
      const text=summary.replace(/\s+/g,' ').trim().slice(0,240);
      if(!text || seen.has(text)) return;
      seen.add(text);
      if(index && !/password|token|secret|api[_ -]?key|bearer|private key|<think|密码|密钥|私钥/i.test(summary))
        timeline.push({at,kind:'checkpoint',text});
    });
  }
  if(finishedAt) timeline.push({at:finishedAt,kind:'result',text:turn.deliveryStatus==='failed'?'执行失败':
    turn.deliveryStatus==='interrupted'?'执行中断':turn.status==='cancelled'?'已取消':'已收到本轮回执'});
  timeline.sort((a,b)=>a.at.localeCompare(b.at));
  if(timeline.length>20) timeline.splice(1,timeline.length-20);
  return {startedAt,finishedAt,timeline};
}
function unsettledDelivery(instructions:TaskInstruction[]){
  return instructions.find(i=>i.status==='pending' && (i.deliveryStatus==='unknown'||i.deliveryStatus==='reserved'))?.deliveryStatus;
}
export function nativeProgress(root:string,task:TaskRecord,instructions:TaskInstruction[],db?:SqliteDatabase){
  const c=task.checkpoint, criteria=c.acceptance ?? [];
  const current=instructions.find(i=>i.status==='claimed' && i.deliveryStatus==='started');
  const observation=task.status==='in_progress' && current ? readActivity(root,current.id) : undefined;
  const live=observation?.fresh?observation:undefined;
  // Polls update seen even during long commands. A missing heartbeat never authorizes a resend.
  const lastSeen=observation?.seen ?? Date.parse(current?.claimedAt ?? '');
  const stalled=task.status==='in_progress' && c.stage!=='paused' && Date.now()-lastSeen>=120_000;
  const unsettled=unsettledDelivery(instructions);
  const queued=task.status==='in_progress' && !current && !unsettled && instructions.some(i=>i.status==='pending') && !['paused','waiting'].includes(c.stage??'');
  const {unresolved}=summarizeVerification(c.verification);
  const phase=task.status!=='in_progress'?task.status:c.stage==='paused'?'paused':live?
    (['test','build','check'].includes(live.kind)?'verifying':unresolved && live.kind==='files'?'repairing':'running'):
    current||unsettled?'waiting':queued?'queued':instructions[0]?.status==='failed'?'failed':c.stage==='acceptance'?'review':'waiting';
  return {active:!!live,queued,phase,passed:criteria.filter(a=>a.status==='passed'&&a.evidence?.trim()).length,total:criteria.length,
    ...timelineFor(db,task.id,current??instructions[0],observation?.samples??[]),
    updatedAt:live?new Date(live.at).toISOString():task.updatedAt,
    ...(stalled && {stalled:true}),
    ...(current?{activity:stalled?'超过两分钟未收到会话心跳，等待原会话恢复':live?labels[live.kind]:'等待会话活动回执'}:{})};
}

// The reservation snapshot precedes the mandatory reset. Never merge it into current acceptance.
export function previousEvidence(db:SqliteDatabase,id:string){
  const row=db.prepare(`SELECT sequence,snapshot_json FROM task_events WHERE task_id=? AND source='terminal:reserved'
    AND (json_array_length(snapshot_json,'$.checkpoint.verification')>0 OR json_array_length(snapshot_json,'$.checkpoint.deliveries')>0)
    ORDER BY sequence DESC LIMIT 1`).get(id) as {sequence:number;snapshot_json:string}|undefined;
  if(!row)return;
  const {checkpoint:c}=JSON.parse(row.snapshot_json) as TaskRecord;
  const {current,unresolved}=summarizeVerification(c.verification??[]);
  return {revision:row.sequence,deliveries:c.deliveries??[],verificationSummary:{total:current.length,unresolved}};
}

// Keep task lifecycle, delivery, and review decisions in one snapshot for all clients.
export function executionState(task: TaskRecord & {
  revision:number; instructions:TaskInstruction[]; stopping?:boolean; awaitingUser?:boolean;
  progress?:ReturnType<typeof nativeProgress>; verificationSummary:{total:number;unresolved:number};
}, executor:string, blockedBy:string[] = []) {
  const {checkpoint:c,status,instructions}=task;
  const latest=instructions[0];

  const claimed=instructions.some(i=>i.status==='claimed');
  const pending=instructions.some(i=>i.status==='pending');
  const view:{reviewRequired?:boolean;reviewRevision?:number;canConfirm?:boolean}={};
  if(task.stopping)return {stage:'stopping',label:'正在停止',message:'MCP 已请求中断，等待会话确认'};
  if(status==='in_progress' && c.stage!=='paused' && !blockedBy.length){
    if(task.progress?.stalled)return {stage:'waiting',label:'会话心跳超时',message:task.progress.activity};
    const delivery=unsettledDelivery(instructions);
    if(delivery==='unknown')return {stage:'waiting',label:'投递待核实',message:'未确认指令是否已启动，等待原会话回执，未重复投递'};
    if(delivery==='reserved')return {stage:'waiting',label:'正在投递',message:'等待会话确认启动'};
  }
  const failed=latest?.status==='failed'&&status==='in_progress'&&!blockedBy.length;
  const stage=status!=='in_progress'?status:c.stage==='paused'?'paused':
    blockedBy.length?'waiting':failed?'error':task.progress?.active || claimed?'executing':
    c.stage==='waiting'?'waiting':task.progress?.queued || pending?'queued':
    c.stage==='acceptance'?'acceptance':c.blockers?.length?'error':c.stage||'backlog';
  if(stage==='acceptance'&&(c.blockers?.length||task.verificationSummary?.unresolved||c.acceptance?.some(a=>a.status==='pending'&&!(task.awaitingUser&&a.criterion==='等待用户验收'))))view.reviewRequired=true;
  if(['acceptance','error'].includes(stage)&&Number.isSafeInteger(task.revision)&&
      !pending&&!claimed){
    view.reviewRevision=task.revision;
    if(stage==='acceptance'&&task.awaitingUser&&!view.reviewRequired&&!c.next?.length&&
       task.verificationSummary?.total&&latest?.deliveryStatus==='completed')view.canConfirm=true;
  }

  const labels={completed:'已完成',cancelled:'已取消',paused:'已暂停',waiting:blockedBy.length?'等待依赖':'等待处理',
    error:'待核对',acceptance:view.reviewRequired?'验收待核实':'待用户验收',untriaged:'待研判',
    executing:task.progress?.phase==='waiting'?'等待会话回执':task.progress?.phase==='verifying'?'验证中':
      task.progress?.phase==='repairing'?'修复中':'执行中',queued:'等待启动',backlog:'待安排'};
  const unavailable=executor==='offline'?'执行器离线':executor==='degraded'?'连接重试中':executor==='draining'?'执行器切换中':undefined;
  const label=(stage==='queued'||stage==='backlog')&&unavailable?unavailable:labels[stage];
  const message=stage==='cancelled'||stage==='paused'?label:
    stage==='waiting'&&blockedBy.length?'等待前置项目完成':
    stage==='queued'?(unavailable?unavailable+'，指令已保存':'等待 MCP 原生会话接收指令'):
    failed?latest.result||'MCP 会话执行失败':stage==='executing'&&claimed?task.progress?.activity||label:
    c.blockers?.join(' · ')||(stage==='waiting'&&!c.waitingReason?.startsWith('plan:')&&c.waitingReason)||c.summary||latest?.result||label;
  return {...view,stage,label,message};
}
