import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { measureCall } from '../src/monitor/capture.js';
import { historyBoost } from '../src/monitor/history.js';

const projectId = 'prj_' + 'c'.repeat(32);
let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'context-history-'));
  vi.stubEnv('PROJECT_CONTEXT_HOME', root);
  vi.stubEnv('PROJECT_CONTEXT_MONITOR', '1');
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, {recursive:true, force:true});
});

const boost = () => historyBoost(root, projectId, 'locate');
function observe(task:string, files:number, evidence=0, options:{manual?:boolean; failed?:boolean; reuse?:string} = {}) {
  const args = {projectId, task, budgetTokens:options.manual ? 3000 : undefined, reuse:options.reuse};
  const session = {source:'client', sampledAt:Date.now(), windowTokens:20000, usedTokens:4000,
    remainingTokens:16000, originalLimit:3000, adjustedLimit:3000};
  const budget = {automatic:true, requestedTokens:3000, session, omitted:{files,evidence}};
  return measureCall('project_context', args, () => ({isError:options.failed,
    structuredContent:{result:{files:[], projects:[projectId], intent:'locate', budget}}}));
}

it('counts a mixed omission once and ignores repeats, manual budgets and failed requests', async () => {
  await observe('a', 1, 2, {reuse:'start'});
  await observe('a', 1, 2, {reuse:'snapshot'});
  await observe('b', 0, 1);
  await observe('manual', 2, 3, {manual:true});
  await observe('failed', 2, 3, {failed:true});
  expect(boost()).toBe(0);
  await observe('c', 1);
  expect(boost()).toBe(500);
});

it('limits file pressure to one step and retires it after two distinct clean requests', async () => {
  for (const task of ['a','b','c','d','e']) await observe(task, 10);
  expect(boost()).toBe(500);
  await observe('e', 0);
  await observe('e', 0);
  expect(boost()).toBe(500);
  await observe('d', 0);
  expect(boost()).toBe(0);
});
