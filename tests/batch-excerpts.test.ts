import Database from 'better-sqlite3';
import { expect, it } from 'vitest';
import { indexedExcerpts } from '../src/context/batch-excerpts.js';
import { packCompact } from '../src/context/compact-context.js';
import { estimateTokens } from '../src/context/context-service.js';

it('separates budget expansion from filling spare space after truncation',()=>{
  const run = (arm:'A'|'B'|'D')=>packCompact([{
    files:[{projectId:'p',path:'index.ts',line:1}], warnings:[],
    evidence:[{projectId:'p',kind:'fact',preview:'x'.repeat(18800)}],
    excerpts:new Map([['index.ts',{startLine:1,endLine:1,content:'export const n = 1;'}]])
  }],['p'],'modify',undefined,1,performance.now(),undefined,0,undefined,arm);
  const a=run('A'), b=run('B'), d=run('D');
  expect(a.budget.truncated).toBe(true);
  expect(a.files[0]?.excerpt).toBeUndefined();
  expect(b.evidence).toHaveLength(1);
  expect(d.evidence).toEqual(a.evidence);
  expect(d.budget.omitted).toEqual(a.budget.omitted);
  expect(d.files[0]?.excerpt).toBeDefined();
  expect(d.budget.usedTokens).toBeLessThanOrEqual(d.budget.requestedTokens);
});

it('merges close hits across indexed chunks, skips weak and non-code hits and refreshes content',()=>{
  const db = new Database(':memory:');
  try {
    db.exec(`CREATE TABLE sources(id INTEGER,path TEXT,kind TEXT);
      CREATE TABLE chunks(source_id INTEGER,start_line INTEGER,end_line INTEGER,content TEXT);
      INSERT INTO sources VALUES(1,'a','code'),(2,'b','code'),(3,'c','doc');`);
    const insert = db.prepare('INSERT INTO chunks VALUES(?,?,?,?)');
    insert.run(1,1,3,'one\ntwo\n[redacted]');
    insert.run(1,4,24,Array.from({length:21},(_,i)=>String(i+4)).join('\n'));
    insert.run(2,1,1,'weak');
    insert.run(3,1,1,'doc');
    const files = ['a','b','c'].map(path=>({path,score:path==='b'?.3:1,
      hits:[{startLine:1},{startLine:16}]}));
    const run = (intent='modify')=>indexedExcerpts(db,files,intent);
    expect(run('locate').size).toBe(0);
    expect([...run().keys()]).toEqual(['a']);
    expect(run().get('a')).toMatchObject({startLine:1,endLine:21,content:expect.stringContaining('[redacted]\n4')});
    db.prepare('UPDATE chunks SET content=? WHERE source_id=1 AND start_line=1').run('changed\ntwo\nthree');
    expect(run().get('a')?.content).toContain('changed');
  } finally { db.close(); }
});

it('respects project boundaries, intent, warnings, explicit caps and the session ceiling',()=>{
  const run = (cap?:number,warn=false,usedTokens=0)=>{
    const groups = ['a','b','c'].map(projectId=>({files:[{projectId,path:'index.ts',line:1}],
      warnings:warn?[{projectId,message:'stale'}]:[],evidence:[],
      excerpts:new Map([['index.ts',{startLine:1,endLine:1,content:projectId.repeat(1800)}]])}));
    const r = packCompact(groups,['a','b','c'],'explain',cap,1,performance.now(),
      {source:'client',windowTokens:10000,usedTokens,sampledAt:Date.now()});
    expect(r.budget.usedTokens).toBe(estimateTokens(JSON.stringify(r)));
    expect(r.budget.usedTokens).toBeLessThanOrEqual(r.budget.requestedTokens);
    return r.files.map(f=>f.excerpt);
  };
  expect(run()).toEqual([expect.objectContaining({content:'a'.repeat(1800)}),
    expect.objectContaining({content:'b'.repeat(1800)}),undefined]);
  expect(run(3000).filter(Boolean)).toHaveLength(0);
  expect(run(undefined,true).filter(Boolean)).toHaveLength(0);
  expect(run(undefined,false,9400).filter(Boolean)).toHaveLength(0);
});
