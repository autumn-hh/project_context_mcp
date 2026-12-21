import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { baseResolver, exportSnapshot, resolveBase } from '../src/evaluation/git-snapshot.js';

let root: string;
const at = (day: number) => new Date(Date.UTC(2025, 0, day)).toISOString();
const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true }).trim();
const commit = (day: number) => {
  execFileSync('git', ['commit', '--quiet', '--allow-empty', '-m', 'change'], {
    cwd: root, windowsHide: true,
    env: { ...process.env, GIT_COMMITTER_DATE: at(day), GIT_AUTHOR_DATE: at(day) },
  });
  return git('rev-parse', 'HEAD');
};

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'git-replay-'));
  git('init', '--quiet');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.org');
  git('config', 'commit.gpgsign', 'false');
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

it('rejects future ancestors, equal-second commits and invalid timestamps', async () => {
  expect(await resolveBase(root, at(8))).toBeNull();
  const first = commit(1);
  commit(5);
  const last = commit(2);
  const resolve = await baseResolver(root);
  expect(resolve('invalid')).toBeNull();
  expect(resolve(at(1))).toBeNull();
  expect(resolve(at(3))).toBe(first);
  expect(resolve(at(5).replace('000Z', '999Z'))).toBe(first);
  expect(resolve(at(6))).toBe(last);
}, 20_000);

it('exports historical raw blobs without links, gitlinks, untracked files or workspace edits', async () => {
  const name = '空 格.ts';
  const file = join(root, name);
  await writeFile(file, 'old');
  git('add', '--', name);
  const parent = commit(1);
  const blob = git('hash-object', name);
  git('update-index', '--add', '--cacheinfo', '120000,' + blob + ',link');
  git('update-index', '--add', '--cacheinfo', '160000,' + parent + ',module');
  const base = commit(2);
  await writeFile(file, 'new');
  const dest = join(root, 'export');
  await exportSnapshot(root, base, dest);
  expect(await readdir(dest)).toEqual([name]);
  expect(await readFile(join(dest, name), 'utf8')).toBe('old');
  expect(await readFile(file, 'utf8')).toBe('new');
  await expect(exportSnapshot(root, base, dest)).rejects.toThrow('empty');
  await expect(exportSnapshot(root, 'HEAD', dest)).rejects.toThrow('hash');
}, 20_000);
