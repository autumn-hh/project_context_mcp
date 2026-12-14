import { expect, it } from 'vitest';
import { withTrace, type CallTrace } from '../src/monitor/trace.js';
import { packCompact } from '../src/context/compact-context.js';
import { estimateTokens } from '../src/context/context-service.js';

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
