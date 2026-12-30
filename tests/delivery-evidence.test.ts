import { afterEach, beforeEach, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { captureSourceBaseline, deliveryIssue, expectedDeliveriesSchema } from '../src/tasks/delivery-evidence.js';

let root:string;
beforeEach(async()=>{ root=await mkdtemp(join(tmpdir(),'delivery-evidence-')); });
afterEach(async()=>{await rm(root,{recursive:true,force:true});});

it('compares source contents against the actual working copy, including pre-existing edits',async()=>{
  const file = join(root,'a.js');
  await writeFile(file,'x=1');
  const expected = expectedDeliveriesSchema.parse([{kind:'source',path:'a.js'}]);
  const sourceBaseline = captureSourceBaseline(root,['a.js']);
  const run = () => deliveryIssue(root,['a.js'],[],{expected,sourceBaseline});
  expect(deliveryIssue(root,[],[],{expected,sourceBaseline})).toContain('缺少计划变更');
  expect(deliveryIssue(root,['a.js'],[],{expected})).toContain('缺少变更前基线');
  expect(deliveryIssue(root,['a.js'])).toContain('缺少变更前基线');
  expect(run()).toContain('内容未变化');
  await utimes(file,1,1);
  expect(run()).toContain('内容未变化');
  await writeFile(file,'x=2');
  await utimes(file,1,1);
  expect(run()).toBeUndefined();
  await writeFile(file,'x=1');
  expect(run()).toContain('内容未变化');
});

it('distinguishes new files, genuine deletions and paths never registered',async()=>{
  await writeFile(join(root,'old.ts'),'old');
  const sourceBaseline = captureSourceBaseline(root,['old.ts','new.ts','missing.ts']);
  await rm(join(root,'old.ts'));
  await writeFile(join(root,'new.ts'),'new');
  const deleted = (path:string) => ({kind:'deleted' as const,path});
  expect(deliveryIssue(root,['old.ts','new.ts'],[deleted('old.ts')],{sourceBaseline})).toBeUndefined();
  expect(deliveryIssue(root,['old.ts'],[deleted('old.ts')],{sourceBaseline,expected:[{kind:'source',path:'old.ts'}]})).toContain('缺少计划变更');
  expect(deliveryIssue(root,[],[deleted('missing.ts')],{sourceBaseline})).toContain('已不存在');
  expect(deliveryIssue(root,['new.ts'],[],{sourceBaseline:{}})).toContain('基线');
  expect(() => captureSourceBaseline(root,['../outside'])).toThrow();
  expect(() => captureSourceBaseline(root,['.git/config'])).toThrow();
});

it('blocks a missing goal and stale artifact before checking the latest matching launch observation',async()=>{
  const path='app demo.exe';
  const command='smoke "./app demo.exe"';
  const artifact={kind:'artifact' as const,path,launchCommand:command};
  const expected=[{kind:'artifact' as const,path,launch:true}];
  const reservedAt=new Date(Date.now()-5000).toISOString();
  const run=(verification:{command:string,status:string,summary?:string}[])=>deliveryIssue(root,[],[artifact],{reservedAt,expected,verification});
  expect(deliveryIssue(root,[],[],{expected})).toContain('计划交付');
  expect(deliveryIssue(root,[],[{kind:'artifact',path}],{expected})).toContain('计划交付');
  await writeFile(join(root,path),'fixture');
  await utimes(join(root,path),1,1);
  expect(run([])).toContain('时间不符');
  await writeFile(join(root,path),'rebuilt');
  const pass={command,status:'passed',summary:'main window appeared'};
  expect(run([{command,status:'passed'}])).toContain('启动');
  expect(run([pass,{command,status:'failed'}])).toContain('启动');
  expect(run([pass])).toBeUndefined();
  const mismatch={...artifact,launchCommand:'smoke "app demo.exe.bak"'};
  expect(deliveryIssue(root,[],[mismatch],{expected,verification:[{...pass,command:mismatch.launchCommand}]})).toContain('启动');
});

it('requires the reported remote ref, local tracking ref and HEAD to agree without contacting any server',()=>{
  const git=(...args:string[])=>execFileSync('git',args,{cwd:root,encoding:'utf8',windowsHide:true}).trim();
  git('init','--quiet');
  git('-c','user.email=test@example.com','-c','user.name=Test','-c','commit.gpgsign=false','commit','--allow-empty','-m','fixture');
  const revision=git('rev-parse','HEAD');
  const push={remote:'origin',branch:'feature/demo'};
  const commit={kind:'commit' as const,revision,push};
  const expected=[{kind:'commit' as const,push}];
  const command='git ls-remote --heads origin refs/heads/feature/demo';
  const result={command,status:'passed',summary:revision+'\trefs/heads/feature/demo'};
  expect(deliveryIssue(root,[],[{kind:'commit',revision}],{expected})).toContain('计划交付');
  expect(deliveryIssue(root,[],[commit],{expected,verification:[result]})).toContain('远端跟踪引用');
  git('update-ref','refs/remotes/origin/feature/demo',revision);
  expect(deliveryIssue(root,[],[commit],{expected,verification:[{...result,summary:revision+' refs/heads/other'}]})).toContain('远端分支查询回执');
  expect(deliveryIssue(root,[],[commit],{expected,verification:[result]})).toBeUndefined();
  expect(expectedDeliveriesSchema.safeParse([{kind:'commit',push:{...push,remote:'https://invalid'}}]).success).toBe(false);
});
