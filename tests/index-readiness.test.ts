import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/mcp/server.js";
import { ProjectContextApp, stopAllProjectWatches } from "../src/core/app.js";
import { processFreshness } from "../src/shared/process-freshness.js";

describe("managed index readiness", () => {
  let root: string, path: string, id: string, app: ProjectContextApp;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "mcp-ready-"));
    vi.stubEnv("PROJECT_CONTEXT_HOME", join(root, "memory"));
    vi.stubEnv("PROJECT_CONTEXT_ALLOWED_ROOTS", root);
    const dir = join(root, "project");
    await mkdir(dir);
    path = join(dir, "README.md");
    await writeFile(path, "original");
    app = await ProjectContextApp.create();
    id = (await app.openProject(dir)).id;
  });
  afterEach(async () => {
    stopAllProjectWatches();
    app.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  it("reconciles changes missed during downtime, once across simultaneous reads", async () => {
    await app.prepareProject(id);
    stopAllProjectWatches();
    await writeFile(path, "recoveredkeyword");
    const index = vi.spyOn(ProjectContextApp.prototype, "index");
    await Promise.all([app.ensureProjectReady(id), app.ensureProjectReady(id), app.prepareProject(id)]);
    expect(index).toHaveBeenCalledTimes(1);
    expect(app.search(id, "recoveredkeyword").length).toBeGreaterThan(0);
    expect(await app.prepareProject(id, "auto")).toMatchObject({ freshness: "tracked", managedIndex: null });
    expect(index).toHaveBeenCalledTimes(1);
    const verified = await app.prepareProject(id, "verify");
    expect(verified.managedIndex?.metrics.contentVerification).toBe(true);
  });

  it("fast requires a clean baseline, shares a queued refresh and waits on first search", async () => {
    expect((await app.prepareProject(id, "fast")).freshness).toBe("fresh");
    stopAllProjectWatches();
    await writeFile(path, "fastkeyword");
    const index = vi.spyOn(ProjectContextApp.prototype, "index");
    const results = await Promise.all([app.prepareProject(id, "fast"), app.prepareProject(id, "fast")]);
    for (const item of results) expect(item).toMatchObject({ freshness: "refreshing", managedIndex: null });
    expect(index).not.toHaveBeenCalled();
    await Promise.all([app.ensureProjectReady(id), app.ensureProjectReady(id)]);
    expect(index).toHaveBeenCalledTimes(1);
    expect(app.search(id, "fastkeyword").length).toBeGreaterThan(0);
  });

  it("auto waits for an in-flight fast reconciliation without scanning twice", async () => {
    await app.prepareProject(id);
    stopAllProjectWatches();
    await writeFile(path, "sharedrefreshkeyword");
    const index = vi.spyOn(ProjectContextApp.prototype, "index");
    expect((await app.prepareProject(id, "fast")).freshness).toBe("refreshing");
    const running = app.watchFlush(id);
    expect(app.watchList()[0].indexing).toBe(true);
    const opened = await app.prepareProject(id, "auto");
    await running;
    expect(opened).toMatchObject({ freshness: "tracked", managedIndex: null, watch: { pending: false } });
    expect(index).toHaveBeenCalledTimes(1);
    expect(app.search(id, "sharedrefreshkeyword").length).toBeGreaterThan(0);
  });

  it("verifies replaced content with identical size and mtime", async () => {
    const stamp = new Date("2025-01-01T00:00:00Z");
    await utimes(path, stamp, stamp);
    await app.prepareProject(id);
    stopAllProjectWatches();
    await writeFile(path, "modified");
    await utimes(path, stamp, stamp);
    const result = await app.prepareProject(id, "verify");
    expect(result.managedIndex?.metrics.contentVerification).toBe(true);
    expect(app.search(id, "modified").length).toBeGreaterThan(0);
  });

  it("reports failed background reconciliation and retries on the next read", async () => {
    await app.prepareProject(id);
    stopAllProjectWatches();
    await writeFile(path, "retrykeyword");
    vi.spyOn(ProjectContextApp.prototype, "index").mockRejectedValueOnce(new Error("refresh failed"));
    await app.prepareProject(id, "fast");
    await expect(app.ensureProjectReady(id)).rejects.toThrow("refresh failed");
    expect(await app.ensureProjectReady(id)).toMatchObject({ pending: false, lastError: null });
    expect(app.search(id, "retrykeyword").length).toBeGreaterThan(0);
  });

  it("exposes open modes and restores tracking through MCP search by ID", async () => {
    const server = createMcpServer();
    const client = new Client({ name: "readiness", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    try {
      const open = async (mode?: string) => (await client.callTool({ name: "project_open",
        arguments: { root: join(root, "project"), mode } })).structuredContent?.result;
      expect(await open()).toMatchObject({ freshness: "fresh", id });
      expect(await open("auto")).toMatchObject({ freshness: "tracked" });
      expect(await open("verify")).toMatchObject({ managedIndex: { metrics: { contentVerification: true } } });
      stopAllProjectWatches();
      for (const query of ["restartkeyword", "backgroundkeyword"]) {
        await writeFile(path, query);
        if (query === "backgroundkeyword") expect(await open("fast")).toMatchObject({ freshness: "refreshing" });
        const result = await client.callTool({ name: "project_search", arguments: { projectId: id, query } });
        expect(result.structuredContent?.result).toEqual(expect.arrayContaining([expect.any(Object)]));
        stopAllProjectWatches();
      }
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("honors manual stop, archival and an outdated process", async () => {
    app.watchStart(id, 100, false);
    app.watchStop(id);
    expect(await app.ensureProjectReady(id)).toBeNull();
    stopAllProjectWatches();
    app.archiveProject(id);
    expect(await app.ensureProjectReady(id)).toBeNull();
    app.unarchiveProject(id);
    vi.spyOn(processFreshness, "codeChanged").mockReturnValue(true);
    expect(await app.ensureProjectReady(id)).toBeNull();
    expect(app.watchList()).toHaveLength(0);
  });

  it("releases a failed preparation and lets a later read retry", async () => {
    vi.spyOn(app, "index").mockRejectedValueOnce(new Error("failed initialization"));
    await expect(app.ensureProjectReady(id)).rejects.toThrow("failed initialization");
    expect(app.watchList()).toHaveLength(0);
    expect(await app.ensureProjectReady(id)).toMatchObject({ projectId: id, pending: false });
  });
});
