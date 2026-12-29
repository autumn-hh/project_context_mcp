import { afterEach, beforeEach, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deliveryIssue, expectedDeliveriesSchema } from '../src/tasks/delivery-evidence.js';

let root:string;
beforeEach(async()=>{ root=await mkdtemp(join(tmpdir(),'delivery-evidence-')); });
afterEach(async()=>{await rm(root,{recursive:true,force:true});});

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
