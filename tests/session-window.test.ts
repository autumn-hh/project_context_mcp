import { expect, it } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sessionWindow, sessionLimit, type WindowSample } from '../src/context/session-window.js';
import { packCompact } from '../src/context/compact-context.js';
import { estimateTokens } from '../src/context/context-service.js';

const now = Date.now();
const sample: WindowSample = {source:'client',sampledAt:now,windowTokens:100000,usedTokens:97000};
it.each([[40,6000],[39,4500],[20,4500],[19,3000],[10,3000],[9,1500],[5,1500],[4,500],[0.2,200]])(
  'applies session limit at %i percent remaining', (percent,expected) => {
    const usage = {...sample,usedTokens:100000-percent*1000};
    expect(sessionLimit(usage,6000).adjustedLimit).toBe(expected);
    const g = {files:Array.from({length:1000},()=>({projectId:'p',path:'abc.ts'})),warnings:[],evidence:[]};
    const r = packCompact([g],['p'],'debug',undefined,1,undefined,usage);
    expect(r.budget.requestedTokens).toBe(expected);
    expect(estimateTokens(JSON.stringify(r))).toBeLessThanOrEqual(expected);
  });
it('stops when exhausted and prioritizes rules and warnings over recovery tasks',()=>{
  const g = {files:[],warnings:[{message:'stale'}],evidence:[
    ...Array.from({length:30},()=>({kind:'active',goal:'x'.repeat(100)})),{kind:'constraint',preview:'keep'}]};
  expect(()=>packCompact([g],['p'],'resume',undefined,1,undefined,{...sample,usedTokens:100000})).toThrow(/compaction/);
  const result = packCompact([g],['p'],'resume',undefined,1,undefined,sample);
  expect(result.evidence[0]?.kind).toBe('constraint');
  expect(result.warnings).toEqual(g.warnings);
  expect(result.budget.truncated).toBe(true);
});
it('keeps recovery information and respects explicit limits',()=>{
  const g = {files:[],warnings:[],evidence:[{projectId:'p',kind:'active',goal:'任务'.repeat(90),summary:'正在进行'.repeat(40)}]};
  const r = packCompact([g],['p'],'modify',undefined,1,undefined,sample);
  expect(r.next).toContain('task_checkpoint');
  expect(r.evidence[0]?.summary).toContain('正在进行');
  expect(r.budget.shortened).toBe(1);
  expect(r.budget.usedTokens).toBeLessThanOrEqual(500);
  const fixed = packCompact([g],['p'],'modify',1200,1,undefined,sample);
  expect(fixed.budget.session).toBeUndefined();
  expect(fixed.budget.requestedTokens).toBe(1200);
  expect(sessionLimit({...sample,usedTokens:70000},4500).adjustedLimit).toBe(3375);
});
it('rejects old, future, impossible and disabled observations',async()=>{
  for (const change of [{sampledAt:now-120001},{sampledAt:now+1},{usedTokens:100001},{windowTokens:null}]) {
    expect(await sessionWindow({'project-context/sessionWindow':{...sample,...change}}, {},now)).toBeUndefined();
  }
  expect(await sessionWindow({'project-context/sessionWindow':sample},{PROJECT_CONTEXT_SESSION_WINDOW:'0'},now)).toBeUndefined();
});
it('isolates concurrent threads and drops pre-compaction samples',async()=>{
  const home = await mkdtemp(join(tmpdir(),'context-usage-'));
  const env = {CODEX_HOME:home};
  try {
    const dir = join(home,'sessions','2025','01','02');
    await mkdir(dir,{recursive:true});
    const prefix = new Date(2025,0,2,12).getTime().toString(16).padStart(12,'0');
    const a = prefix.slice(0,8)+'-'+prefix.slice(8)+'-7000-8000-000000000001';
    const b = a.slice(0,-1)+'2';
    const path = (id:string)=>join(dir,'rollout-date-'+id+'.jsonl');
    const timestamp = new Date(now).toISOString();
    const event = (used:number)=>JSON.stringify({timestamp,type:'event_msg',payload:{type:'token_count',info:{
      last_token_usage:{total_tokens:used},total_token_usage:{total_tokens:999999},model_context_window:100000}}});
    await writeFile(path(a),event(70000));
    await writeFile(path(b),event(98000));
    const read = (threadId:string)=>sessionWindow({threadId},env,now);
    expect((await Promise.all([read(a),read(b)])).map(x=>x?.usedTokens)).toEqual([70000,98000]);
    expect(await read('../bad')).toBeUndefined();
    const compact = JSON.stringify({timestamp,type:'compacted'});
    await writeFile(path(a),[event(70000),compact].join('\n'));
    expect(await read(a)).toBeUndefined();
    await writeFile(path(a),[compact,event(1200)].join('\n'));
    expect(await read(a)).toMatchObject({source:'codex',compactions:1,usedTokens:1200});
  } finally { await rm(home,{recursive:true,force:true}); }
});
