import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/mcp/server.js";
import { ProjectContextApp, stopAllProjectWatches } from "../src/core/app.js";
import { processFreshness } from "../src/shared/process-freshness.js";
import { tryAcquireIndexLease, releaseIndexLease } from "../src/indexing/index-lease.js";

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

  it("auto reconnects after an interrupted scan and reconciles before reading", async () => {
    expect((await app.prepareProject(id, "auto")).freshness).toBe("indexing");
    await app.ensureProjectReady(id);
    stopAllProjectWatches();
    await writeFile(path, "reconnectkeyword");
    const cancel = new AbortController();
    await expect(app.index(id, { verifyContent: true, signal: cancel.signal,
      onProgress: () => cancel.abort() })).rejects.toThrow(/cancelled/i);
    await writeFile(path, "afterreconnectkeyword");
    const index = vi.spyOn(ProjectContextApp.prototype, "index");
    expect(await app.prepareProject(id, "auto")).toMatchObject({ freshness: "refreshing", managedIndex: null });
    expect(index).not.toHaveBeenCalled();
    await app.ensureProjectReady(id);
    expect(index).toHaveBeenCalledTimes(1);
    expect(app.search(id, "afterreconnectkeyword").length).toBeGreaterThan(0);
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

  it("auto shares an in-flight fast reconciliation without scanning twice", async () => {
    await app.prepareProject(id);
    stopAllProjectWatches();
    await writeFile(path, "sharedrefreshkeyword");
    const index = vi.spyOn(ProjectContextApp.prototype, "index");
    expect((await app.prepareProject(id, "fast")).freshness).toBe("refreshing");
    const running = app.watchFlush(id);
    expect(app.watchList()[0].indexing).toBe(true);
    const opened = await app.prepareProject(id, "auto");
    await running;
    expect(opened).toMatchObject({ freshness: "refreshing", managedIndex: null, watch: { indexing: true } });
    expect(index).toHaveBeenCalledTimes(1);
    expect(app.search(id, "sharedrefreshkeyword").length).toBeGreaterThan(0);
  });

  it("flushes a watched edit before reads without treating a partial run as full coverage", async () => {
    await writeFile(join(root, "project", "other.md"), "unrelatedkeyword");
    await app.prepareProject(id);
    const afterFull = new Date().toISOString();
    const index = vi.spyOn(ProjectContextApp.prototype, "index");
    await writeFile(path, "updatedkeyword");
    await vi.waitFor(() => expect(app.watchList()[0]?.lastEventAt).toBeTruthy());
    await app.ensureProjectReady(id);
    expect(await index.mock.results[0]?.value).toMatchObject({ scanned: 1, metrics: { changedPaths: 1 } });
    expect(app.search(id, "updatedkeyword").length).toBeGreaterThan(0);
    expect(app.search(id, "unrelatedkeyword").length).toBeGreaterThan(0);
    expect(await app.indexedSince(id, afterFull)).toBe(false);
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
      expect(await open()).toMatchObject({ freshness: "indexing", id });
      await app.ensureProjectReady(id);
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

  it("reads live files during a foreign lease and recovers after the owner finishes", async () => {
    const db = app.projects.projectDatabase(id);
    const client = new Client({name:'cold',version:'1'});
    const server = createMcpServer();
    const [a,b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a),client.connect(b)]);
    const call = async (name:string,args:Record<string,unknown>) => {
      const r = await client.callTool({name,arguments:args});
      expect(r.isError).toBeFalsy();
      return r.structuredContent?.result;
    };
    try {
      expect(tryAcquireIndexLease(db,'foreign','other').acquired).toBe(true);
      const controller = new AbortController();
      expect(await app.prepareProject(id,'auto',{signal:controller.signal})).toMatchObject({freshness:'indexing'});
      controller.abort();
      expect(await call('project_open',{root:join(root,'project')})).toMatchObject({freshness:'indexing'});
      const query = 'freshduringbuild';
      await writeFile(path,query);
      const args = {projectId:id,query};
      const [compact,full,search,find,model,code] = await Promise.all([
        call('project_context',{projectId:id,task:query,format:'compact',budgetTokens:500}),
        call('project_context',{projectId:id,task:query}),call('project_search',args),call('project_find_files',args),
        client.callTool({name:'project_search',arguments:{...args,view:'model'}}),
        call('project_search',{...args,codeOnly:true}),
      ]);
      expect(code).toMatchObject([{kind:'chunk',source:'README.md',content:query,startLine:1,status:'partial'}]);
      expect(model.structuredContent).toMatchObject({partial:true,warnings:[expect.any(String)],
        result:[{projectId:id,kind:'chunk',source:'README.md',startLine:1,status:'partial'}]});
      expect(JSON.stringify(model)).not.toContain(query);
      expect(compact).toMatchObject({warningCount:1,files:[{partial:true,excerpt:{content:query}}]});
      expect(full).toMatchObject({relevant:[{content:query,status:'partial'}]});
      expect(search).toMatchObject([{content:query,status:'partial'}]);
      expect(find).toMatchObject({partial:true,files:[{path:'README.md'}]});
      expect(app.watchList()[0]?.indexing).toBe(true);
      releaseIndexLease(db,'other');
      await app.ensureProjectReady(id);
      expect(await call('project_search',args)).toMatchObject([expect.objectContaining({source:'README.md'})]);
      expect(db.prepare("SELECT count(*) FROM index_runs WHERE status='failed'").pluck().get()).toBe(0);
    } finally {
      releaseIndexLease(db,'other');
      await app.watchFlush(id);
      db.close();
      await client.close();
      await server.close();
    }
  }, 15000);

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
