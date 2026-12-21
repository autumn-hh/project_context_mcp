import Database from "better-sqlite3";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { indexProject, type IndexedWrite } from "../src/indexing/indexer.js";
import type { ProjectRecord } from "../src/projects/project-service.js";
import { migrateProject } from "../src/storage/schema.js";

it("restores WAL settings after cancellation and success and respects caller overrides", async () => {
  const dir = await mkdtemp(join(tmpdir(), "index-wal-"));
  const rootPath = join(dir, "repo");
  const project = { id: "prj_wal", rootPath } as ProjectRecord;
  const sql: string[] = [];
  const db = new Database(join(dir, "test.db"), { verbose: query => sql.push(String(query)) });
  try {
    await mkdir(rootPath);
    await writeFile(join(rootPath, "a.md"), "initial");
    db.pragma("journal_mode=WAL");
    migrateProject(db);
    const checkpoint = () => db.pragma("wal_autocheckpoint", { simple: true });
    const changes = () => sql.filter(s => /wal_autocheckpoint\s*=/i.test(s));
    for (const initial of [1000, 250]) {
      db.pragma(`wal_autocheckpoint=${initial}`);
      sql.length = 0;
      await expect(indexProject(db, project, { signal: AbortSignal.abort() })).rejects.toMatchObject({ code: "INDEX_CANCELLED" });
      expect(checkpoint()).toBe(initial);
      expect(changes()).toHaveLength(initial === 1000 ? 2 : 0);
    }
    db.pragma("wal_autocheckpoint=1000");
    expect(await indexProject(db, project)).toMatchObject({ indexed: 1, metrics: { insertBatches: 1 } });
    expect(checkpoint()).toBe(1000);
    sql.length = 0;
    await indexProject(db, project);
    expect(changes()).toHaveLength(0);
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it("shares commits during initial indexing and isolates a failed source", async () => {
  const rootPath = await mkdtemp(join(tmpdir(), "index-write-"));
  let commits = 0;
  const db = new Database(":memory:", { verbose: sql => { if (sql === "COMMIT") commits++; } });
  const project = { id: "prj_batch", rootPath } as ProjectRecord;
  try {
    migrateProject(db);
    await Promise.all(Array.from({ length: 40 }, (_, i) => writeFile(join(rootPath, i + ".txt"), "searchable")));
    db.exec("CREATE TRIGGER fail_one AFTER INSERT ON chunks WHEN NEW.source_path = '14.txt' BEGIN SELECT RAISE(ABORT, 'fixture'); END");
    commits = 0;
    const writes: IndexedWrite[] = [];
    const result = await indexProject(db, project, {}, writes);
    expect(commits).toBeGreaterThan(0);
    expect(commits).toBeLessThan(40);
    expect(result).toMatchObject({ indexed: 39, errors: [{ path: "14.txt", kind: "file-processing" }] });
    expect(writes).toHaveLength(39);
    expect(writes.some(write => write.path === "14.txt")).toBe(false);
    expect(db.prepare("SELECT count(*) FROM sources").pluck().get()).toBe(39);
    expect(db.prepare("SELECT count(*) FROM chunks_fts").pluck().get()).toBe(39);
    db.exec("DROP TRIGGER fail_one");
    expect(await indexProject(db, project)).toMatchObject({ indexed: 1, errors: [] });
  } finally {
    db.close();
    await rm(rootPath, { recursive: true, force: true });
  }
});
