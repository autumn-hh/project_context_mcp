import { expect, it } from 'vitest';
import { withTrace, type CallTrace } from '../src/monitor/trace.js';
import { packCompact } from '../src/context/compact-context.js';
import { estimateTokens } from '../src/context/context-service.js';

it('keeps historical failure notices without suppressing verified excerpts after recovery',()=>{
  const message='1 historical index failures are retained; latest finished run completed (2026-12-23T07:03:22.247Z). Historical failures alone do not establish current index damage.';
  const run=(messages:string[])=>packCompact([{files:[{projectId:'a',path:'a.ts',line:1}],evidence:[],
    excerpts:new Map([['a.ts',{startLine:1,endLine:1,content:'x'}]]),warnings:messages.map(message=>({projectId:'a',message}))}],['a'],'modify',undefined,1,performance.now());
  const recovered=run([message]);
  expect(recovered.warningCount).toBe(1);
  expect(recovered.files[0]?.excerpt).toBeDefined();
  expect(run([message,'Tracking unavailable']).files[0]?.excerpt).toBeUndefined();
});

it('adds optional line hints only from spare automatic budget without displacing evidence',()=>{
  const file = {projectId:'a',path:'main.ts',line:10};
  const g = {files:[file],warnings:[],evidence:[{projectId:'a',kind:'constraint',preview:'keep'}]};
  const anchors = new Map([[file,[50,120]]]);
  const run = (budget?:number)=>packCompact([g],['a'],'modify',budget,1,performance.now(),undefined,0,anchors);
  expect(run(1000).files[0]).not.toHaveProperty('alsoLines');
  const r = run();
  expect(r.files[0]).toMatchObject({line:10,alsoLines:[50,120]});
  expect(r.evidence).toEqual(g.evidence);
  expect(r.budget.usedTokens).toBe(estimateTokens(JSON.stringify(r)));
  expect(r.budget.usedTokens).toBeLessThanOrEqual(r.budget.requestedTokens);
});

it('batches uncovered windows, merging neighbors without rereading supplied excerpts',()=>{
  const files = [30,20,1,8].map((line,i)=>({projectId:'a',path:i+'.ts',line}));
  const anchors = new Map([[files[0]!,[54,6]],[files[1]!,[44,68]]]);
  const excerpts = new Map([['0.ts',{startLine:23,endLine:49,content:'x'}]]);
  const r = packCompact([{files,excerpts,warnings:[],evidence:[]}],['a'],'modify',undefined,1,performance.now(),undefined,0,anchors);
  expect(r.next).toContain('Batch needed readRanges');
  expect(r.next).toContain('callers and tests');
  expect(r.files.map(f=>f.readRanges)).toEqual([[[1,22],[50,72]],[[15,86]],[[1,19]],undefined]);
  expect(r.budget.usedTokens).toBe(estimateTokens(JSON.stringify(r)));
  expect(r.budget.usedTokens).toBeLessThanOrEqual(r.budget.requestedTokens);
});

it('does not recommend stale ranges or replace recovery and fixed-budget instructions',()=>{
  const run = (intent:string, cap?:number, warn=false)=>packCompact([{
    files:[{projectId:'a',path:'a.ts',line:2}],warnings:warn?[{projectId:'a',message:'stale'}]:[],evidence:[],
    excerpts:new Map([['a.ts',{startLine:1,endLine:3,content:'a'}]])
  }],['a'],intent,cap);
  expect(run('modify').next).toContain('Use excerpts first');
  expect(run('modify',undefined,true).next).toContain('Check warnings');
  for (const r of [run('modify'),run('locate',1000),run('modify',undefined,true),run('resume'),run('release')]) {
    expect(r.files[0]).not.toHaveProperty('readRanges');
    expect(r.next).not.toContain('readRanges');
  }
});

it('recovers safeguards only when the automatic session has room and the retry helps', () => {
  const sample = {source:'client' as const,windowTokens:100000,usedTokens:30000,sampledAt:Date.now()};
  const warnings = Array.from({length:30},()=>({projectId:'p',message:'文'.repeat(150)}));
  const g = {warnings,files:[],evidence:[]};
  const run = (usedTokens:number, cap?:number) => packCompact([g],['p'],'locate',cap,1,performance.now(),{...sample,usedTokens});
  const boosted = run(30000);
  expect(boosted.budget.priorityBoost).toBe(1000);
  expect(boosted.budget.usedTokens).toBeLessThanOrEqual(4000);
  expect(boosted.warnings.length).toBeGreaterThan(run(30000,3000).warnings.length);
  expect(run(30000,3000).budget.priorityBoost).toBeUndefined();
  expect(run(70000).budget.priorityBoost).toBeUndefined();
  g.warnings = [{projectId:'p',message:'文'.repeat(8000)}];
  expect(run(30000).budget.priorityBoost).toBeUndefined();
});

it('prioritizes direct edges of the top debug file without losing rules or grouping', () => {
  const projectId = 'p';
  const rule = {projectId,kind:'constraint',preview:'keep'};
  const edge = {projectId,kind:'relation',from:'fn',source:'z.ts',type:'CALLS',to:'a',line:1};
  const g = {files:[{projectId,path:'z.ts'}],warnings:[],evidence:[
    ...Array.from({length:30},(_,i)=>({...edge,source:i+'.ts'})),rule,edge,{...edge,to:'b',line:2}]};
  const r = packCompact([g],[projectId],'debug',500);
  expect(r.evidence[0]).toEqual(rule);
  expect(r.evidence[1]).toEqual({...edge,also:[['b',2]]});
  expect(r.budget.truncated).toBe(true);
});

it('keeps rules ahead of secondary files and reports missing constraints separately', () => {
  const projectId = 'p';
  const files = Array.from({length:30},(_,i)=>({projectId,path:'src/module'+i+'.ts',line:1}));
  const evidence = Array.from({length:4},(_,i)=>({projectId,kind:'constraint',preview:'rule'+i}));
  const g = {files,evidence,warnings:[]};
  const r = packCompact([g],[projectId],'modify',500);
  expect(r.evidence).toEqual(evidence);
  expect(r.budget.omitted.files).toBeGreaterThan(0);
  expect(r.next).toContain('callers');
  const trace: CallTrace = {};
  evidence.push({projectId,kind:'constraint',preview:'文'.repeat(800)});
  const tight = withTrace(trace,()=>packCompact([g],[projectId],'modify',500));
  expect(trace).toMatchObject({omittedRules:1,originalLimit:500,adjustedLimit:500,recovery:false});
  expect(tight.next).toContain('review');
  expect(tight.budget.omitted.evidence).toBe(1);
  expect(packCompact([{files:[],warnings:[],evidence:[]}],[projectId],'debug').next).toContain('project_search');
});

function group(projectId: string) {
  const notes = Array.from({length:6}, (_,i) => ({projectId, id:String(i), kind:'decision', preview:'中文'.repeat(90)}));
  return {
    files:[{projectId,path:'src/main.ts',line:2}], warnings:[{projectId,message:'check freshness'}],
    evidence:[{projectId,kind:'constraint',preview:'规则'.repeat(50)}, ...notes,
      ...Array.from({length:40}, (_,i) => ({projectId,kind:'relation',source:'main.ts',from:'fn',type:'CALLS',to:'target'+i,line:i}))],
    notes:new Set(notes),
  };
}

it('suggests targeted follow-ups while respecting warnings', () => {
  const g = {files:group('a').files,warnings:[],evidence:[]};
  expect(packCompact([g],['a'],'locate',1000,2).next).toContain('before another lookup');
  expect(packCompact([{...g,warnings:group('a').warnings}],['a'],'locate',1000,2).next).not.toContain('before another lookup');
  const files = Array.from({length:50},(_,i)=>({...g.files[0],path:'file'+i}));
  expect(packCompact([{...g,files}],['a'],'locate',500,2).next).toContain('project_find_files');
});

it('retains every relation and rule under pressure and leaves generous responses unchanged', () => {
  const g = group('a');
  const r = packCompact([g],['a'],'locate',1200);
  expect(r.budget.truncated).toBe(false);
  expect(r.budget.shortened).toBeGreaterThan(0);
  expect(r.evidence[0]).toEqual(g.evidence[0]);
  const edges = r.evidence.filter(e => e.kind === 'relation');
  expect(edges).toHaveLength(1);
  expect(edges[0]?.also).toEqual(Array.from({length:39},(_,i)=>['target'+(i+1),i+1]));
  const full = packCompact([g],['a'],'locate',10000);
  expect(full.evidence).toEqual(g.evidence);
  expect(full.evidence.every(e=>!e.also)).toBe(true);
  expect(full.budget.shortened).toBe(0);
});

it('only grows the automatic budget for actual content and leaves explicit caps unchanged', () => {
  const small = {files:[{projectId:'a',path:'index.ts',line:1}], warnings:[], evidence:[]};
  const empty = {files:[],warnings:[],evidence:[]};
  const sparse = packCompact([small,empty],['a','b'],'debug');
  expect(sparse.budget).toMatchObject({automatic:true,requestedTokens:1000,truncated:false});
  const dense = {...small, warnings:Array.from({length:20},()=>({projectId:'a',message:'文'.repeat(155)}))};
  const locate = packCompact([dense,empty],['a','b'],'locate');
  expect(locate.budget).toMatchObject({requestedTokens:3000,truncated:true});
  expect(locate.budget.omitted.warnings).toBeGreaterThan(0);
  const debug = packCompact([dense],['a'],'debug');
  expect(debug.budget.requestedTokens).toBeGreaterThan(3000);
  expect(debug.budget.requestedTokens % 500).toBe(0);
  expect(debug.budget.truncated).toBe(false);
  const fixed = packCompact([dense],['a'],'debug',3000);
  expect(fixed.budget).toMatchObject({requestedTokens:3000,truncated:true});
  expect(fixed.budget.automatic).toBeUndefined();
});

it.each([['locate',3000],['modify',4500],['impact',6000]] as const)(
  'bounds automatic %s across one to four repositories', (intent,base) => {
    for (let n=1;n<=4;n++) {
      const ids = Array.from({length:n},(_,i)=>String(i));
      const groups = ids.map(projectId => ({...group(projectId),
        warnings:Array.from({length:80},()=>({projectId,message:'文'.repeat(150)}))}));
      const r = packCompact(groups,ids,intent);
      expect(r.files.map(f=>f.projectId)).toEqual(ids);
      expect(r.budget.requestedTokens).toBe(Math.min(10000,base+1500*(n-1)));
      expect(r.budget.usedTokens).toBe(estimateTokens(JSON.stringify(r)));
      expect(r.budget.usedTokens).toBeLessThanOrEqual(r.budget.requestedTokens);
      expect(r.budget.truncated).toBe(true);
    }
  });

it('accounts for every omission across projects and respects the serialized token limit', () => {
  const ids = ['a','b','c','d'].map(c=>'prj_'+c.repeat(32));
  const groups = ids.map(group);
  groups[0]!.warnings.push({projectId:ids[0]!,message:'警告'.repeat(500)});
  for (const n of [500,501,750,999,1000,3000,9999]) {
    const r = packCompact(groups,ids,'release',n);
    expect(r.files.map(f=>f.projectId)).toEqual(ids);
    expect(r.budget.usedTokens).toBe(estimateTokens(JSON.stringify(r)));
    expect(r.budget.usedTokens).toBeLessThanOrEqual(n);
    const missed = Object.values(r.budget.omitted).reduce((a,b)=>a+b);
    expect(r.metrics.returned + missed).toBe(r.metrics.candidates);
    expect(r.budget.truncated).toBe(missed>0);
    if (n===500) expect(r.budget.omitted.warnings).toBeGreaterThan(0);
  }
});
