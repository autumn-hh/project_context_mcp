import { mkdtempSync, mkdirSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { batchExcerpts } from '../src/context/batch-excerpts.js';
import { redactLikelySecretLines } from '../src/indexing/file-policy.js';
import { sha256 } from '../src/shared/ids.js';

let base: string, root: string;
beforeEach(()=>{
  base = mkdtempSync(join(tmpdir(),'project-fresh-'));
  root = join(base,'repo');
  mkdirSync(root);
});
afterEach(()=>rmSync(base,{recursive:true,force:true}));

function fixture(path:string, disk:string, chunk?:string) {
  const db = new Database(':memory:');
  try {
    db.exec('CREATE TABLE sources(id INTEGER,path TEXT,kind TEXT,content_hash TEXT); CREATE TABLE chunks(source_id INTEGER,start_line INTEGER,end_line INTEGER,content TEXT)');
    const {content} = redactLikelySecretLines(disk);
    db.prepare("INSERT INTO sources VALUES(1,?,'code',?)").run(path,sha256(content));
    db.prepare('INSERT INTO chunks VALUES(1,1,3,?)').run(chunk ?? content.replaceAll('\r\n','\n'));
    const stats = {checked:0,rejected:0};
    const candidates = batchExcerpts(db,[{path,score:1,hits:[{startLine:1}]}],'modify',root,stats);
    return {stats,read:()=>candidates.get(path)};
  } finally { db.close(); }
}

it('checks redacted UTF-8 right before attachment, even for same-size rewrites with restored timestamps',()=>{
  const path = join(root,'a.ts');
  const raw = 'const 标签 = 1;\r\npassword=ABCDEFGHIJKLMNOP\r\n';
  writeFileSync(path,raw);
  const original = statSync(path);
  const {stats,read} = fixture('a.ts',raw);
  expect(stats.checked).toBe(0);
  expect(read()?.content).toMatch(/^const 标签 = 1;\n +\n$/);
  writeFileSync(path,raw.replace('1','2'));
  utimesSync(path,original.atime,original.mtime);
  expect(read()).toBeUndefined();
  unlinkSync(path);
  expect(read()).toBeUndefined();
  expect(stats).toEqual({checked:3,rejected:2});
});

it('fails closed for mismatching chunk text or binary content',()=>{
  writeFileSync(join(root,'a.ts'),'now');
  expect(fixture('a.ts','now','earlier').read()).toBeUndefined();
  writeFileSync(join(root,'a.ts'),'now\0');
  expect(fixture('a.ts','now\0').read()).toBeUndefined();
});

it('rejects traversal and directories replaced with links outside the project',()=>{
  const outside = join(base,'other');
  mkdirSync(outside);
  writeFileSync(join(outside,'a.ts'),'example');
  symlinkSync(outside,join(root,'dir'),'junction');
  for (const path of ['../other/a.ts','dir/a.ts']) {
    expect(fixture(path,'example').read()).toBeUndefined();
  }
});
