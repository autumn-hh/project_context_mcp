import { expect, it } from 'vitest';
import { packCompact } from '../src/context/compact-context.js';
import { estimateTokens } from '../src/context/context-service.js';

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
