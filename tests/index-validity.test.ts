import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rename, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { indexProject } from "../src/indexing/indexer.js";
import { openDatabase, type SqliteDatabase } from "../src/storage/database.js";
import { migrateProject } from "../src/storage/schema.js";
import type { ProjectRecord } from "../src/projects/project-service.js";

// Windows cannot create arbitrary non-UTF8 names. Override just one entry's
// raw bytes there, leaving the walker, metadata and analyzer unchanged.
const faults = vi.hoisted(() => ({ directory: "", file: "" }));
vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    async readdir(path: string, options: { encoding: "buffer"; withFileTypes: true }) {
      const entries = await fs.readdir(path, options);
      if (path === faults.directory) for (const e of entries) {
        if (e.name.toString() === "module") e.name = Buffer.from([0xff]);
      }
      return entries;
    },
    async readFile(path: string) {
      if (path === faults.file) throw new Error("fixture read failure");
      return fs.readFile(path);
    },
  };
});

describe("incremental index validity", () => {
  let db: SqliteDatabase;
  let root: string;
  let project: ProjectRecord;
  const old = new Date("2020-01-01T00:00:00Z");
  const source = "int doWork(void) { return helper(); }";
  async function put(name: string, content = source) {
    await writeFile(join(root, name), content);
    await utimes(join(root, name), old, old);
  }
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "pc-validity-"));
    db = openDatabase(":memory:");
    migrateProject(db);
    project = { id: "prj_validity", rootPath: root } as ProjectRecord;
    await mkdir(join(root, "module"));
    await put("module/main.c");
    await put("stable.c", "int helper(void) { return 1; }");
  });
  afterEach(async () => {
    faults.directory = faults.file = "";
    db.close();
    await rm(root, { recursive: true, force: true });
  });

  it("locates old FTS rows once per table, including duplicates and unrelated rowids", async () => {
    const prepare = vi.spyOn(db, "prepare");
    const scans = () => prepare.mock.calls.filter(([sql]) => /SELECT rowid, .*_id AS id FROM .*_fts/.test(String(sql)));
    expect((await indexProject(db, project)).errors).toEqual([]);
    expect(scans()).toHaveLength(0);
    db.exec(`INSERT INTO chunks_fts(rowid,chunk_id,source_path,content)
      SELECT 9000,chunk_id,source_path,content FROM chunks_fts LIMIT 1;
      INSERT INTO symbols_fts(rowid,symbol_id,name,qualified_name,signature)
      SELECT 9000,symbol_id,name,qualified_name,signature FROM symbols_fts LIMIT 1;`);
    await put("module/main.c", "int newMain(void) { return 2; }");
    await put("stable.c", "int newHelper(void) { return 3; }");
    expect((await indexProject(db, project, { verifyContent: true })).errors).toEqual([]);
    expect(scans()).toHaveLength(2);
    for (const table of ["chunks_fts", "symbols_fts"]) {
      expect(db.prepare(`SELECT count(*) FROM ${table}`).pluck().get()).toBe(2);
      expect(db.prepare(`SELECT count(*) FROM ${table} WHERE ${table} MATCH 'helper OR doWork'`).pluck().get()).toBe(0);
    }
  });

  it("refreshes symbols and relations after a hidden directory returns even at the same mtime", async () => {
    await indexProject(db, project);
    faults.directory = root;
    db.exec(
      "UPDATE symbols SET name='oldName' WHERE source_path='module/main.c';" +
      "UPDATE relations SET to_name='oldCall' WHERE source_path='module/main.c';" +
      "UPDATE metadata SET value='{}' WHERE key='code_analyzer_versions'",
    );
    expect(await indexProject(db, project)).toMatchObject({
      indexed: 1, removed: 0, errors: [{ kind: "path-encoding" }], metrics: { deferred: 1, analysisRefreshes: 1 },
    });
    for (let i = 0; i < 2; i++) expect((await indexProject(db, project)).metrics)
      .toMatchObject({ read: 0, analyzed: 0, invalidPaths: 1, reused: 1 });
    faults.directory = "";
    const recovered = await indexProject(db, project);
    expect(recovered.metrics).toMatchObject({ read: 1, analyzed: 1, reused: 1, deferred: 0 });
    expect(db.prepare("SELECT name FROM symbols WHERE source_path='module/main.c'").pluck().all()).toContain("doWork");
    expect(db.prepare("SELECT to_name FROM relations WHERE source_path='module/main.c'").pluck().all()).toContain("helper");
    const log = db.prepare("SELECT log_json FROM index_runs WHERE id=?").pluck().get(recovered.runId) as string;
    expect(JSON.parse(log).metrics).toEqual(recovered.metrics);
    expect((await indexProject(db, project)).metrics).toMatchObject({ read: 0, reused: 2 });
  });

  it("verifies recovered content after content-rule changes while retaining normal deletion and reuse", async () => {
    await put("gone.txt", "gone");
    await indexProject(db, project);
    await rm(join(root, "gone.txt"));
    faults.directory = root;
    await put("module/main.c", source.replace("doWork", "doMore"));
    db.exec("DELETE FROM metadata WHERE key='content_verification'");
    expect(await indexProject(db, project)).toMatchObject({ removed: 1, metrics: { contentVerification: true, deferred: 1 } });
    faults.directory = "";
    expect((await indexProject(db, project)).metrics).toMatchObject({ contentVerification: false, read: 1, analyzed: 1 });
    expect(db.prepare("SELECT name FROM symbols WHERE source_path='module/main.c'").pluck().all()).toContain("doMore");
  });

  it("refreshes later metadata when indexing changes another file in the batch", async () => {
    const order: string[] = [];
    await indexProject(db, project, { onProgress(p) {
      if (p.phase === "indexing") order.push(p.path!);
    } });
    expect(order).toHaveLength(2);
    await put(order[0]!, "int firstChangedBeforeScan(void) { return 10; }");
    const run = await indexProject(db, project, { async onProgress(p) {
      if (p.phase === "indexing" && p.path === order[0]) {
        await put(order[1]!, "int secondChangedDuringScan(void) { return 20; }");
      }
    } });
    expect(run).toMatchObject({ indexed: 2, errors: [] });
    expect(db.prepare("SELECT name FROM symbols").pluck().all()).toContain("secondChangedDuringScan");
  });

  it("reads only changed leaves, including same-size edits, and preserves unrelated sources and protection", async () => {
    await put("image.png", "skip");
    await indexProject(db, project);
    await put("module/main.c", source.replace("doWork", "doMore"));
    const changed = await indexProject(db, project, { changedPaths: ["module/main.c", "module/main.c"] });
    expect(changed).toMatchObject({ scanned: 1, indexed: 1, removed: 0, metrics: { changedPaths: 1, read: 1 } });
    const names = () => db.prepare("SELECT name FROM symbols").pluck().all();
    expect(names()).toEqual(expect.arrayContaining(["doMore", "helper"]));
    await rename(join(root, "module/main.c"), join(root, "renamed.c"));
    const moved = await indexProject(db, project, { changedPaths: ["module/main.c", "renamed.c"] });
    expect(moved).toMatchObject({ indexed: 1, removed: 1, scanned: 1 });
    await rename(join(root, "renamed.c"), join(root, "Renamed.c"));
    await indexProject(db, project, { changedPaths: ["renamed.c", "Renamed.c"] });
    expect(db.prepare("SELECT path FROM sources ORDER BY path").pluck().all()).toEqual(["Renamed.c", "stable.c"]);
    await rm(join(root, "Renamed.c"));
    expect(await indexProject(db, project, { changedPaths: ["Renamed.c"] })).toMatchObject({ scanned: 0, removed: 1 });
    expect(names()).toEqual(["helper"]);
    expect(db.prepare("SELECT count(*) FROM chunks_fts WHERE chunk_id NOT IN (SELECT id FROM chunks)").pluck().get()).toBe(0);
    expect(db.prepare("SELECT value FROM metadata WHERE key='index_content_protection'").pluck().get()).toContain("image.png");
  });

  it("reconciles missing baselines, removed subtrees, changed ignore rules and overdue verification", async () => {
    const update = (path: string) => indexProject(db, project, { changedPaths: [path] });
    expect((await update("stable.c")).scanned).toBe(2);
    await rename(join(root, "module"), join(root, "other"));
    expect(await update("module")).toMatchObject({ scanned: 2, indexed: 1, removed: 1 });
    await put(".gitignore", "other/");
    expect((await update("stable.c")).removed).toBe(1);
    db.prepare("DELETE FROM metadata WHERE key='content_verification'").run();
    expect((await update("stable.c")).metrics.contentVerification).toBe(true);
    expect((await update("../outside.c")).metrics.changedPaths).toBeUndefined();
  });

  it("checks small directory events locally and reconciles when a child moved out", async () => {
    await indexProject(db, project);
    await put("module/main.c", source.replace("doWork", "doMore"));
    const update = () => indexProject(db, project, { changedPaths: ["module"] });
    expect(await update()).toMatchObject({ scanned: 1, indexed: 1, metrics: { changedPaths: 2 } });
    expect(db.prepare("SELECT name FROM symbols").pluck().all()).toContain("doMore");
    await mkdir(join(root, "module/nested"));
    await put("module/nested/notes.md", "nested");
    expect(await update()).toMatchObject({ scanned: 2, indexed: 1 });
    await rename(join(root, "module/main.c"), join(root, "outside.c"));
    expect(await update()).toMatchObject({ scanned: 3, removed: 1, indexed: 1, metrics: { fullScanReason: "unresolved-path" } });
  });

  it("seeks exact chunk rows despite FTS token collisions and duplicate rows", async () => {
    await put("a-b.css", "oldword");
    await put("a_b.css", "untouched");
    await indexProject(db, project);
    db.exec("INSERT INTO chunks_fts SELECT * FROM chunks_fts WHERE source_path='a-b.css'");
    const spy = vi.spyOn(db, "prepare");
    await put("a-b.css", "newword");
    const update = () => indexProject(db, project, { changedPaths: ["a-b.css"] });
    expect(await update()).toMatchObject({ indexed: 1, errors: [] });
    expect(spy.mock.calls.some(([sql]) => String(sql).includes("DELETE FROM chunks_fts WHERE chunk_id IN"))).toBe(false);
    expect(db.prepare("SELECT content FROM chunks_fts WHERE source_path LIKE '%.css' ORDER BY content").pluck().all()).toEqual(["newword", "untouched"]);
    db.exec("UPDATE chunks_fts SET source_path='legacy.css' WHERE source_path='a-b.css'");
    await put("a-b.css", "latest");
    expect(await update()).toMatchObject({ indexed: 1, errors: [] });
    expect(db.prepare("SELECT count(*) FROM chunks_fts WHERE chunks_fts MATCH 'newword'").pluck().get()).toBe(0);
  });

  it("preserves relation targets on text-only updates and refreshes them on code changes", async () => {
    await put("style.css", "body { color: red }");
    await indexProject(db, project);
    db.exec("CREATE TEMP TRIGGER detect_reset BEFORE DELETE ON metadata WHEN OLD.key='relation_targets_version' BEGIN SELECT RAISE(ABORT, 'unexpected reset'); END");
    await put("style.css", "body { color: blue }");
    expect(await indexProject(db, project, { changedPaths: ["style.css"] })).toMatchObject({ indexed: 1, errors: [] });
    db.exec("DROP TRIGGER detect_reset");
    await put("stable.c", "int renamed(void) { return 1; }");
    expect(await indexProject(db, project, { changedPaths: ["stable.c"] })).toMatchObject({ indexed: 1, errors: [] });
    expect(db.prepare("SELECT count(*) FROM relation_targets WHERE to_source_path='stable.c'").pluck().get()).toBe(0);
  });

  it("honors explicit content verification even with identical size and mtime", async () => {
    await indexProject(db, project);
    await put("module/main.c", source.replace("doWork", "doMore"));
    expect(await indexProject(db, project, { verifyContent: true })).toMatchObject({ indexed: 1, metrics: { read: 2 } });
    expect(db.prepare("SELECT name FROM symbols").pluck().all()).toContain("doMore");
  });

  it("keeps verification pending on read errors and cancellation", async () => {
    faults.file = join(root, "stable.c");
    const verified = () => db.prepare("SELECT value FROM metadata WHERE key='content_verification'").get();
    expect((await indexProject(db, project)).errors).toMatchObject([{ kind: "file-processing" }]);
    expect(verified()).toBeUndefined();
    faults.file = "";
    const controller = new AbortController();
    await expect(indexProject(db, project, { signal: controller.signal, onProgress(p) {
      if (p.phase === "finalizing") controller.abort();
    } })).rejects.toMatchObject({ code: "INDEX_CANCELLED" });
    expect(verified()).toBeUndefined();
    expect(await indexProject(db, project)).toMatchObject({ errors: [], metrics: { read: 2 } });
    expect(verified()).toBeDefined();
  });

  it.skipIf(process.platform === "win32")("distinguishes raw invalid bytes from literal U+FFFD on POSIX", async () => {
    const invalid = Buffer.concat([Buffer.from(root + "/"), Buffer.from([0xff])]);
    const file = Buffer.concat([invalid, Buffer.from(".c")]);
    await rename(join(root, "module"), invalid);
    await writeFile(file, source);
    try {
      await put("�.c");
      expect((await indexProject(db, project)).metrics).toMatchObject({ invalidPaths: 2, analyzed: 2 });
      expect((await indexProject(db, project)).metrics).toMatchObject({ invalidPaths: 2, reused: 2, read: 0 });
    } finally {
      await rename(invalid, join(root, "module"));
      await rm(file);
    }
  });
});
