import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WindowWatch, readRecovery } from '../src/context/window-watch.js';
import type { WindowSample } from '../src/context/session-window.js';

const a = '01a26f40-3556-7c32-888b-ba510161f252';
const b = '01a26f40-3556-7c32-888b-ba510161f253';
const task = 'task_'+'a'.repeat(32);
const next = 'task_'+'b'.repeat(32);
let root: string;
let watch: WindowWatch;
const usage = (usedTokens: number, compactions = 0): WindowSample =>
  ({source:'codex',windowTokens:100000,usedTokens,sampledAt:Date.now(),compactions});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(),'window-watch-'));
  vi.useFakeTimers();
  vi.stubEnv('PROJECT_CONTEXT_SESSION_WINDOW','1');
});
afterEach(() => {
  watch.close();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(root,{recursive:true,force:true});
});

it('links only an active task on the same thread and project', () => {
  watch = new WindowWatch(async () => undefined);
  watch.bind(a,'p',task,root);
  expect(watch.taskFor(a,'p')).toBe(task);
  expect(watch.taskFor(b,'p')).toBeUndefined();
  expect(watch.taskFor(a,'other')).toBeUndefined();
  watch.unbind('p',task);
  expect(watch.taskFor(a,'p')).toBeUndefined();
});

it('prepares on pressure, saves once, survives restart and expires',async () => {
  let used = 92000;
  watch = new WindowWatch(async () => usage(used));
  const updatedAt = new Date().toISOString();
  watch.bind(a,'p',task,root,updatedAt);
  await vi.advanceTimersByTimeAsync(0);
  expect(readdirSync(root)).toEqual([]);
  used = 96000;
  await vi.advanceTimersByTimeAsync(15000);
  const sampledAt = Date.now();
  await vi.advanceTimersByTimeAsync(45000);
  watch.close();
  expect(await readRecovery(root,'p',a)).toEqual({taskId:task,sampledAt,updatedAt});
  expect(await readRecovery(root,'p',b)).toBeUndefined();
  expect(await readRecovery(root,'q',a)).toBeUndefined();
  expect(readFileSync(join(root,'context-recovery.sqlite')).includes(a)).toBe(false);
  vi.setSystemTime(sampledAt+7*86400000+1);
  expect(await readRecovery(root,'p',a)).toBeUndefined();
});

it('retains prepared progress if compaction skips the five percent threshold',async () => {
  let sample: WindowSample | undefined = usage(93000);
  watch = new WindowWatch(async () => sample);
  watch.bind(a,'p',task,root);
  await vi.advanceTimersByTimeAsync(0);
  sample = undefined;
  await vi.advanceTimersByTimeAsync(15000);
  sample = usage(10000,1);
  await vi.advanceTimersByTimeAsync(15000);
  expect(await readRecovery(root,'p',a)).toMatchObject({taskId:task});
  watch.unbind('p',task);
  expect(await readRecovery(root,'p',a)).toBeUndefined();
});

it('keeps concurrent bindings separate and drops obsolete targets',async () => {
  let used = 99000;
  watch = new WindowWatch(async () => usage(used));
  watch.bind(a,'p',task,root);
  watch.bind(b,'p',next,root);
  await vi.advanceTimersByTimeAsync(0);
  expect((await readRecovery(root,'p',a))?.taskId).toBe(task);
  expect((await readRecovery(root,'p',b))?.taskId).toBe(next);
  used = 2000;
  watch.bind(a,'p',next,root);
  expect(await readRecovery(root,'p',a)).toBeUndefined();
  expect((await readRecovery(root,'p',b))?.taskId).toBe(next);
});

it('skips disabled, invalid, expired and cancelled bindings',async () => {
  const sample = vi.fn(async () => undefined);
  watch = new WindowWatch(sample);
  vi.stubEnv('PROJECT_CONTEXT_SESSION_WINDOW','0');
  watch.bind(a,'p',task,root);
  vi.stubEnv('PROJECT_CONTEXT_SESSION_WINDOW','1');
  watch.bind('not-a-thread','p',task,root);
  expect(sample).not.toHaveBeenCalled();
  watch.bind(a,'p',task,root);
  await vi.advanceTimersByTimeAsync(30*60000);
  expect(vi.getTimerCount()).toBe(0);
  watch = new WindowWatch(async () => usage(99000));
  watch.bind(a,'p',task,root);
  watch.unbind('p',task);
  await vi.advanceTimersByTimeAsync(15000);
  expect(readdirSync(root)).toEqual([]);
});
