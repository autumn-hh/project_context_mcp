import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ProjectContextApp, stopAllProjectWatches } from '../src/core/app.js';
import type { SqliteDatabase } from '../src/storage/database.js';

let root: string, app: ProjectContextApp, db: SqliteDatabase, id: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'watch-lease-'));
  vi.stubEnv('PROJECT_CONTEXT_HOME', join(root, 'memory'));
  vi.stubEnv('PROJECT_CONTEXT_ALLOWED_ROOTS', root);
  const dir = join(root, 'repo');
  await mkdir(dir);
  await writeFile(join(dir, 'README.md'), 'new text');
  app = await ProjectContextApp.create();
  id = (await app.openProject(dir)).id;
  db = app.projects.projectDatabase(id);
});

afterEach(async () => {
  stopAllProjectWatches();
  db.close();
  app.close();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

it('rechecks coverage under the lease when another window wins the acquisition race', async () => {
  await app.index(id);
  // Simulate the winning window publishing its full run just before we get the lease.
  db.exec(
    "CREATE TRIGGER competing_window BEFORE INSERT ON metadata WHEN NEW.key='index_lease' BEGIN " +
    "UPDATE index_runs SET started_at='2026-11-01T00:00:00.002Z'; END"
  );
  db.exec("UPDATE index_runs SET started_at='2026-11-01T00:00:00.000Z'");
  const since = '2026-11-01T00:00:00.001Z';
  expect(await app.indexedSince(id, since)).toBe(false);
  expect(await app.index(id, {}, since)).toBeNull();
  expect(db.prepare('SELECT count(*) FROM index_runs').pluck().get()).toBe(1);
  expect(db.prepare("SELECT count(*) FROM metadata WHERE key='index_lease'").pluck().get()).toBe(0);
});

it('reuses only an identical successful watch batch newer than the last event', async () => {
  await app.index(id);
  const paths = ['README.md', 'extra.ts'];
  const options = {trigger: 'paths', changedPaths: paths};
  await writeFile(join(root, 'repo', 'extra.ts'), 'export const value = 1;');
  const since = new Date().toISOString();
  await new Promise(resolve => setTimeout(resolve, 20));
  const first = await app.index(id, options, since);
  expect(first?.metrics?.changedPaths).toBe(2);
  expect(await app.index(id, {...options, changedPaths: [...paths].reverse()}, since)).toBeNull();
  expect(await app.index(id, options, new Date().toISOString())).not.toBeNull();
  expect(await app.index(id, {...options, changedPaths: ['README.md']}, since)).not.toBeNull();
  expect(await app.index(id, options, since)).not.toBeNull();
  db.prepare("INSERT INTO index_runs(id, started_at, status) VALUES ('failed-batch', ?, 'failed')").run(new Date().toISOString());
  expect(await app.index(id, options, since)).not.toBeNull();
  expect(await app.index(id, {...options, verifyContent: true}, since)).not.toBeNull();
});

it('requires the right coverage and rescans after a later failed writer', async () => {
  await app.index(id);
  const since = new Date().toISOString();
  await new Promise(resolve => setTimeout(resolve, 20));
  await app.index(id);
  expect(await app.indexedSince(id, since)).toBe(true);
  expect(await app.indexedSince(id, since, undefined, true)).toBe(false);
  expect(await app.index(id, {trigger: 'overflow'}, since)).toMatchObject({scanned:1});
  await app.index(id, {verifyContent:true});
  expect(await app.index(id, {trigger: 'overflow'}, since)).toBeNull();
  db.prepare("INSERT INTO index_runs(id, started_at, status) VALUES ('interrupted', ?, 'failed')").run(new Date().toISOString());
  expect(await app.indexedSince(id, since)).toBe(false);
  expect(await app.index(id, {}, since)).toMatchObject({scanned:1});
});
