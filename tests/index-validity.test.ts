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
