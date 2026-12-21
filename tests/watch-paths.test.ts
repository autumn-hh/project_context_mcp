import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectWatchService } from "../src/indexing/watch-service.js";

// Supply deterministic event sequences including overflow and edits during a run.
let event: (type: "rename" | "change", file: string | null) => void;
vi.mock("node:fs", async importOriginal => ({
  ...await importOriginal<typeof import("node:fs")>(),
  watch(_path: string, _options: unknown, callback: typeof event) {
    event = callback;
    return Object.assign(new EventEmitter(), { close() {} });
  },
}));

describe("watch index batches", () => {
  let root: string;
  const run = vi.fn<ConstructorParameters<typeof ProjectWatchService>[0]>();
  const service = new ProjectWatchService(run);
  const flush = () => service.flushPending("project");
  const batches = () => run.mock.calls.map(call => call[3]);
  beforeEach(async () => {
    run.mockReset().mockResolvedValue(undefined);
    root = await mkdtemp(join(tmpdir(), "watch-paths-"));
    service.start("project", root, 60000, false);
  });
  afterEach(async () => {
    service.stopAll();
    await rm(root, { recursive: true, force: true });
  });

  it("requires a baseline, then merges duplicate changes and both sides of renames", async () => {
    event("change", "first.ts");
    await flush();
    event("change", "src/old.ts");
    event("rename", "src/old.ts");
    event("rename", "src/new.ts");
    event("change", "src/new.ts");
    event("change", ".env");
    event("rename", "node_modules/file.ts");
    await writeFile(join(root, "image.png"), "ignored");
    event("rename", "image.png");
    await Promise.all([flush(), flush()]);
    expect(batches()).toEqual([undefined, ["src/old.ts", "src/new.ts"]]);
  });

  it("filters Windows directory metadata events while preserving file edits and directory moves", async () => {
    await mkdir(join(root, "src"));
    await writeFile(join(root, "src", "a.ts"), "export {}");
    await service.refresh("project", async () => { event("change", "src"); });
    await flush();
    expect(batches()).toEqual(process.platform === "win32" ? [] : [["src"]]);
    event("change", "src/a.ts");
    event("change", "missing.ts");
    event("rename", "src");
    await flush();
    expect(batches().at(-1)).toEqual(["src/a.ts", "missing.ts", "src"]);
  });

  it("preserves later edits and full reconciliation requests received during a run", async () => {
    await service.refresh("project", async () => { event("change", "a.ts"); });
    run.mockImplementationOnce(async () => { event("change", "a.ts"); });
    await flush();
    run.mockImplementationOnce(async () => { event("change", ".gitignore"); });
    await flush();
    await flush();
    expect(batches()).toEqual([["a.ts"], ["a.ts"], undefined]);
  });

  it("falls back to reconciliation for unknown paths, bulk changes and failed batches", async () => {
    await service.refresh("project", async () => {});
    event("rename", null);
    event("change", "a.ts");
    await flush();
    for (let i = 0; i < 129; i++) event("change", i + ".ts");
    await flush();
    run.mockRejectedValueOnce(new Error("fixture failure"));
    event("change", "b.ts");
    await expect(flush()).rejects.toThrow("fixture failure");
    await flush();
    expect(batches()).toEqual([undefined, undefined, ["b.ts"], undefined]);
    expect(run.mock.calls.map(call => call[4])).toEqual(["unknown-event", "overflow", "paths", "retry"]);
    expect(run.mock.calls[1][1]).toBeTruthy();
    expect(run.mock.calls[3][1]).toBeNull();
  });
});
