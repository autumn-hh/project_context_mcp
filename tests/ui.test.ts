import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ProjectContextApp } from "../src/core/app.js";
import { startUiServer, type UiServerHandle } from "../src/ui/server.js";
import { PROJECT_SCHEMA_VERSION } from "../src/storage/schema.js";

describe("localhost rule manager", () => {
  let tempRoot: string;
  let projectRoot: string;
  let previousEnvironment: Record<string, string | undefined>;
  let ui: UiServerHandle | undefined;

  beforeEach(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), "project-context-ui-"));
    projectRoot = join(tempRoot, "project");
    await mkdir(projectRoot, { recursive: true });
    await writeFile(join(projectRoot, "README.md"), "# UI test\n", "utf8");
    await mkdir(join(projectRoot, "src"), { recursive: true });
    await writeFile(join(projectRoot, "src", "service.ts"), `
      import { helper } from "./helper";
      export function run() { return helper(); }
    `, "utf8");
    await writeFile(join(projectRoot, "src", "helper.ts"), `
      export function helper() { return "ok"; }
    `, "utf8");
    previousEnvironment = {
      PROJECT_CONTEXT_HOME: process.env.PROJECT_CONTEXT_HOME,
      PROJECT_CONTEXT_ALLOWED_ROOTS: process.env.PROJECT_CONTEXT_ALLOWED_ROOTS,
      PROJECT_CONTEXT_ALLOWED_OUTPUT_ROOTS: process.env.PROJECT_CONTEXT_ALLOWED_OUTPUT_ROOTS,
    };
    process.env.PROJECT_CONTEXT_HOME = join(tempRoot, "memory");
    process.env.PROJECT_CONTEXT_ALLOWED_ROOTS = tempRoot;
    process.env.PROJECT_CONTEXT_ALLOWED_OUTPUT_ROOTS = tempRoot;
  });

  afterEach(async () => {
    await ui?.close();
    for (const [name, value] of Object.entries(previousEnvironment)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(tempRoot, { recursive: true, force: true });
  });

  it("keeps older project knowledge visible when task summaries fill the recent queue", async () => {
    const app = await ProjectContextApp.create();
    try {
      const project = await app.openProject(projectRoot);
      const decision = app.remember(project.id, {
        type: "decision", title: "Durable policy", content: "Memory acceptance requires review.", sourceKind: "user",
      });
      const knowledgeTask = app.startTask(project.id, "Record durable policy");
      app.completeTask(project.id, knowledgeTask.id, {
        acceptance:[{criterion:'Knowledge fixture',status:'passed',evidence:'test:fixture'}],
        completed: ["Decision: source evidence remains available."], next: [], changedFiles: [], verification: [], blockers: [], risks: [],
      });
      for (let index = 0; index < 8; index += 1) {
        const task = app.startTask(project.id, `Task summary ${index}`);
        app.completeTask(project.id, task.id, {
          acceptance:[{criterion:'Summary fixture',status:'passed',evidence:'test:fixture'}],
          summary: `Completed execution ${index}.`, completed: [], next: [], changedFiles: [], verification: [], blockers: [], risks: [],
        });
        const candidate = app.candidates(project.id).find((item) => item.sourceRef === `task:${task.id}`)!;
        if (index < 7) app.acceptCandidate(project.id, candidate.id);
      }
      const portrait = app.portrait(project.id) as {
        recentMemories: Array<{ id: string; type: string }>; taskSummaries: Array<{ type: string }>;
        knowledgeCandidates: Array<{ sourceRef: string; type: string }>; taskSummaryCandidates: Array<{ type: string }>;
      };
      expect(portrait.recentMemories).toEqual([expect.objectContaining({ id: decision.id, type: "decision" })]);
      expect(portrait.taskSummaries).toHaveLength(6);
      expect(portrait.taskSummaries.every((item) => item.type === "task-summary")).toBe(true);
      expect(portrait.knowledgeCandidates).toEqual([expect.objectContaining({ sourceRef: `task:${knowledgeTask.id}`, type: "decision" })]);
      expect(portrait.taskSummaryCandidates).toHaveLength(1);
      expect(portrait.taskSummaryCandidates[0]?.type).toBe("task-summary");
    } finally { app.close(); }
  });

  it("authenticates locally and completes create, version, soft-delete, and context-preview flows", async () => {
    const app = await ProjectContextApp.create();
    const project = await app.openProject(projectRoot);
    await app.index(project.id);
    const staleMemory = app.remember(project.id, {
      type: "decision", title: "Old UI baseline", content: "The previous UI baseline is obsolete.",
      status: "stale", sourceKind: "user",
    });
    const activeMemory = app.remember(project.id, {
      type: "constraint", title: "Keep active", content: "Active project memory must not be deleted by stale cleanup.",
      sourceKind: "user",
    });
    const reviewTask = app.startTask(project.id, "Generate review candidates");
    app.completeTask(project.id, reviewTask.id, {
      acceptance:[{criterion:'Review fixture',status:'passed',evidence:'test:fixture'}],
      summary: "The project portrait must expose explicit knowledge review actions.",
      completed: [], next: [], changedFiles: [], verification: [], blockers: [],
      risks: ["Automatic indexing must never accept memory candidates."],
    });
    await writeFile(
      join(projectRoot, "README.md"),
      "# UI test\n\nDecision: project memory review remains explicit.\n",
      "utf8",
    );
    await app.index(project.id);
    const taskToComplete = app.startTask(project.id, "Finish project portrait cleanup");
    app.checkpoint(project.id,taskToComplete.id,{...taskToComplete.checkpoint,completed:['Cleanup fixture complete'],acceptance:[{criterion:'Cleanup fixture',status:'passed',evidence:'test:fixture'}]});
    const taskToCancel = app.startTask(project.id, "Retire obsolete project portrait work");
    app.close();
    ui = await startUiServer({ openBrowser: false });
    const origin = ui.url;
    const page = await fetch(origin);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");
    const pageHtml = await page.text();
    expect(pageHtml).toContain("Project Context");
    expect(pageHtml).toContain("任务流水线");
    expect(pageHtml).toContain("task-workspace");
    expect(pageHtml).toContain('<section id="task-view" class="task-view">');
    expect(pageHtml).toContain('<section id="portrait-view" class="portrait-view" hidden>');
    expect(pageHtml).toContain("task-project-search");
    expect(pageHtml).toContain("ranking-settings-form");
    expect(pageHtml).toContain("optimize-index");
    expect(pageHtml).toContain("portrait-task-summaries");
    expect(pageHtml).toContain("portrait-task-summary-candidates");
    expect(pageHtml).toContain("candidate-form");
    const [styles, appScript] = await Promise.all([
      fetch(`${origin}/styles.css`).then((response) => response.text()),
      fetch(`${origin}/app.js`).then((response) => response.text()),
    ]);
    expect(styles).toContain(".factory-scene");
    expect(styles).toContain(".task-toolbar { position: relative; z-index: 10;");
    expect(styles).toContain(".task-project-results { position: absolute;");
    expect(styles).toContain("max-height: min(262px, 42vh);");
    expect(appScript).toContain('event.key === "Escape") { event.preventDefault(); closeTaskProjectResults();');
    expect(appScript).toContain('els["task-project-search"].addEventListener("click"');
    expect(appScript).toContain('var TASK_PROJECT_STORAGE_KEY = "project-context-mcp:task-project-id";');
    expect(appScript).toContain('current = readTaskProjectId()');
    expect(appScript).toContain('storeTaskProjectId(els["task-project"].value)');
    expect(appScript).toContain('storeTaskProjectId(select.value)');
    expect(styles).toContain(".factory-station-label");
    expect(appScript).toContain("任务记录阶段");
    expect(appScript).toContain('"factory-station-label"');
    expect(appScript).toContain("factory-work-orders");
    expect(appScript).toContain("等待验证结果");
    expect(pageHtml).toContain('id="portrait-storage-hint"');
    expect(pageHtml).toContain('id="reclaim-dialog"');
    expect(pageHtml).toContain("启用自动维护（默认开启）");
    expect(appScript).toContain("renderStorageHint(portrait.storage)");
    expect(() => new Function(appScript)).not.toThrow();

    const unauthenticated = await api(origin, "/api/bootstrap");
    expect(unauthenticated.response.status).toBe(401);

    const launch = new URL(ui.launchUrl);
    const token = new URLSearchParams(launch.hash.slice(1)).get("token");
    const session = await api(origin, "/api/session", { method: "POST", body: { token } });
    expect(session.response.status).toBe(200);
    const cookie = session.response.headers.get("set-cookie")?.split(";")[0];
    expect(cookie).toMatch(new RegExp("^project_context_ui_" + launch.port + "="));
    const browserStyleGet = await fetch(`${origin}/api/bootstrap`, {
      headers: { "X-Project-Context-UI": "1", Cookie: cookie ?? "" },
    });
    expect(browserStyleGet.status).toBe(200);

    const defaultRanking = await api(origin, `/api/projects/${project.id}/search-ranking`, { cookie });
    expect(defaultRanking.response.status).toBe(200);
    expect(defaultRanking.body).toEqual({ businessChunk: 1, businessSymbol: 1.12, memory: 0.78, lowRelevanceChunk: 0.48, lowRelevanceSymbol: 0.62 });
    const savedRanking = await api(origin, `/api/projects/${project.id}/search-ranking`, {
      method: "PUT", cookie,
      body: { businessChunk: 1, businessSymbol: 1.3, memory: 0.7, lowRelevanceChunk: 0.4, lowRelevanceSymbol: 0.55 },
    });
    expect(savedRanking.response.status).toBe(200);
    expect(savedRanking.body).toMatchObject({ businessSymbol: 1.3, memory: 0.7 });
    const invalidRanking = await api(origin, `/api/projects/${project.id}/search-ranking`, {
      method: "PUT", cookie,
      body: { businessChunk: 3, businessSymbol: 1, memory: 1, lowRelevanceChunk: 1, lowRelevanceSymbol: 1 },
    });
    expect(invalidRanking.response.status).toBe(400);

    const portrait = await api(origin, `/api/projects/${project.id}/portrait`, { cookie });
    expect(portrait.response.status).toBe(200);
    expect(portrait.body).toMatchObject({
      project: { id: project.id, name: "project" },
      health: { sources: 3, schemaVersion: PROJECT_SCHEMA_VERSION, contentProtection: expect.objectContaining({ skippedTotal: expect.any(Number), redactedTotal: expect.any(Number) }) },
      statuses: {
        memories: { active: 1, stale: 1 }, candidates: { pending: 2 },
        tasks: { completed: 1, in_progress: 2 },
      },
    });
    expect((portrait.body as { fileTypes: Array<{ extension: string; count: number }> }).fileTypes)
      .toEqual(expect.arrayContaining([expect.objectContaining({ extension: ".ts", count: 2 })]));
    expect((portrait.body as { activeTasks: Array<{ id: string; checkpoint: { next: string[] } }> }).activeTasks)
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ id: taskToComplete.id, checkpoint: expect.objectContaining({ next: [] }) }),
      ]));
    expect((portrait.body as { completedTasks: Array<{ id: string }> }).completedTasks)
      .toEqual(expect.arrayContaining([expect.objectContaining({ id: reviewTask.id })]));
    expect((portrait.body as { pendingCandidates: Array<{ sourceRef: string | null }> }).pendingCandidates
      .filter((candidate) => candidate.sourceRef === `task:${reviewTask.id}`)).toHaveLength(1);

    await writeFile(join(projectRoot, "src", "generated.ts"), "export const generated = true;\n", "utf8");
    const indexedGenerated = await api(origin, `/api/projects/${project.id}/index`, { method: "POST", cookie, body: {} });
    expect(indexedGenerated.body).toMatchObject({ errors: [] });
    const initialIgnore = await api(origin, `/api/projects/${project.id}/ignore`, { cookie });
    expect(initialIgnore.body).toEqual({ content: "" });
    const previewIgnore = await api(origin, `/api/projects/${project.id}/ignore/preview`, {
      method: "POST", cookie, body: { content: "src/generated.ts\n" },
    });
    expect(previewIgnore.response.status).toBe(200);
    expect(previewIgnore.body).toMatchObject({ matchedCount: 1, totalIndexed: 4, samplePaths: ["src/generated.ts"] });
    await expect(readFile(join(projectRoot, ".project-context-ignore"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    const invalidPreview = await api(origin, `/api/projects/${project.id}/ignore/preview`, {
      method: "POST", cookie, body: { content: "src/generated.ts\n", unexpected: true },
    });
    expect(invalidPreview.response.status).toBe(400);
    const savedIgnore = await api(origin, `/api/projects/${project.id}/ignore`, {
      method: "PUT", cookie, body: { content: "src/generated.ts\r\n*.o\r\n*.a\r\n" },
    });
    expect(savedIgnore.response.status).toBe(200);
    expect(savedIgnore.body).toMatchObject({
      content: "src/generated.ts\n*.o\n*.a\n",
      index: { removed: 1, errors: [] },
    });
    expect(await readFile(join(projectRoot, ".project-context-ignore"), "utf8"))
      .toBe("src/generated.ts\n*.o\n*.a\n");
    const invalidIgnore = await api(origin, `/api/projects/${project.id}/ignore`, {
      method: "PUT", cookie, body: { content: "bad\0pattern" },
    });
    expect(invalidIgnore.response.status).toBe(400);
    const unexpectedIgnoreField = await api(origin, `/api/projects/${project.id}/ignore`, {
      method: "PUT", cookie, body: { content: "dist/\n", unexpected: true },
    });
    expect(unexpectedIgnoreField.response.status).toBe(400);
    const oversizedIgnore = await api(origin, `/api/projects/${project.id}/ignore`, {
      method: "PUT", cookie, body: { content: "x".repeat(60_001) },
    });
    expect(oversizedIgnore.response.status).toBe(400);
    const missingProjectIgnore = await api(origin, "/api/projects/not-a-project/ignore", { cookie });
    expect(missingProjectIgnore.response.status).toBe(404);

    const indexed = await api(origin, `/api/projects/${project.id}/index`, { method: "POST", cookie, body: {} });
    expect(indexed.body).toMatchObject({ errors: [] });
    const watchStarted = await api(origin, `/api/projects/${project.id}/watch`, {
      method: "POST", cookie, body: {},
    });
    expect(watchStarted.body).toMatchObject({ projectId: project.id, debounceMs: 300 });
    const watchedPortrait = await api(origin, `/api/projects/${project.id}/portrait`, { cookie });
    expect(watchedPortrait.body).toMatchObject({ watch: { projectId: project.id } });
    const watchStopped = await api(origin, `/api/projects/${project.id}/watch`, { method: "DELETE", cookie });
    expect(watchStopped.body).toMatchObject({ projectId: project.id });

    const projectMemoryBlocked = await api(origin, `/api/projects/${project.id}/memories/${activeMemory.id}/status`, {
      method: "PATCH", cookie, body: { status: "deleted" },
    });
    expect(projectMemoryBlocked.response.status).toBe(400);
    expect(projectMemoryBlocked.body).toMatchObject({ code: "PROJECT_MEMORY_DELETE_BLOCKED" });
    const staleDeleted = await api(origin, `/api/projects/${project.id}/memories/${staleMemory.id}/status`, {
      method: "PATCH", cookie, body: { status: "deleted" },
    });
    expect(staleDeleted.body).toMatchObject({ id: staleMemory.id, status: "deleted" });

    const candidates = (portrait.body as { pendingCandidates: Array<{ id: string }> }).pendingCandidates;
    const accepted = await api(origin, `/api/projects/${project.id}/candidates/${candidates[0]!.id}/accept`, {
      method: "POST", cookie, body: { type: "decision", title: "Explicit memory review", content: "Project memories require explicit review before acceptance." },
    });
    expect(accepted.body).toMatchObject({ status: "active", type: "decision", title: "Explicit memory review", content: "Project memories require explicit review before acceptance." });
    const rejected = await api(origin, `/api/projects/${project.id}/candidates/${candidates[1]!.id}/reject`, {
      method: "POST", cookie, body: {},
    });
    expect(rejected.body).toMatchObject({ status: "rejected" });

    const completedTask = await api(origin, `/api/projects/${project.id}/tasks/${taskToComplete.id}/complete`, {
      method: "POST", cookie, body: {},
    });
    expect(completedTask.body).toMatchObject({ status: "completed" });
    const cancelledTask = await api(origin, `/api/projects/${project.id}/tasks/${taskToCancel.id}/cancel`, {
      method: "POST", cookie, body: {},
    });
    expect(cancelledTask.body).toMatchObject({ status: "cancelled" });
    const cleanPortrait = await api(origin, `/api/projects/${project.id}/portrait`, { cookie });
    expect(cleanPortrait.body).toMatchObject({
      statuses: {
        memories: { active: 2, deleted: 1 }, candidates: { accepted: 1, rejected: 1 },
        tasks: { completed: 2, cancelled: 1 },
      },
      staleMemories: [], activeTasks: [], pendingCandidates: [], watch: null,
    });

    const vendor = await fetch(`${origin}/vendor/cytoscape.js`);
    expect(vendor.status).toBe(200);
    expect(await vendor.text()).toContain("cytoscape");

    const graph = await api(origin, `/api/projects/${project.id}/graph?relation=CALLS&relation=IMPORTS`, { cookie });
    expect(graph.response.status).toBe(200);
    expect(graph.body).toMatchObject({ mode: "files", truncated: false });
    expect((graph.body as { nodes: unknown[]; edges: unknown[] }).nodes).toHaveLength(4);
    expect((graph.body as { edges: Array<{ relationType: string }> }).edges.map((edge) => edge.relationType))
      .toEqual(expect.arrayContaining(["CALLS", "IMPORTS"]));

    const graphSearch = await api(origin, `/api/projects/${project.id}/graph/search?q=run`, { cookie });
    expect(graphSearch.response.status).toBe(200);
    const graphResult = (graphSearch.body as { results: Array<{ id: string; label: string }> }).results[0]!;
    expect(graphResult.label).toBe("run");

    const graphNode = await api(origin, `/api/projects/${project.id}/graph/nodes/${encodeURIComponent(graphResult.id)}`, { cookie });
    expect(graphNode.body).toMatchObject({ id: graphResult.id, nodeType: "symbol", name: "run" });

    const graphNeighbors = await api(origin, `/api/projects/${project.id}/graph/neighbors?node=${encodeURIComponent(graphResult.id)}&depth=1`, { cookie });
    expect(graphNeighbors.body).toMatchObject({ mode: "symbols", root: graphResult.id });
    expect((graphNeighbors.body as { nodes: Array<{ label: string }> }).nodes.map((node) => node.label)).toContain("helper");

    const invalidGraphDepth = await api(origin, `/api/projects/${project.id}/graph/neighbors?node=${encodeURIComponent(graphResult.id)}&depth=3`, { cookie });
    expect(invalidGraphDepth.response.status).toBe(400);
    const invalidGraphRelation = await api(origin, `/api/projects/${project.id}/graph?relation=EXECUTES`, { cookie });
    expect(invalidGraphRelation.response.status).toBe(400);

    const created = await api(origin, "/api/memories", {
      method: "POST",
      cookie,
      body: {
        type: "constraint",
        title: "Project checks",
        content: "Run typecheck before tests.",
        scopeLevel: "project",
        projectId: project.id,
      },
    });
    expect(created.response.status).toBe(200);
    const createdMemory = created.body as { id: string };

    const versioned = await api(origin, `/api/memories/${createdMemory.id}`, {
      method: "PUT",
      cookie,
      body: {
        type: "constraint",
        title: "Project checks",
        content: "Run typecheck and focused tests before the full suite.",
        scopeLevel: "project",
        projectId: project.id,
      },
    });
    expect(versioned.response.status).toBe(200);
    const newMemory = versioned.body as { id: string; supersedesId: string };
    expect(newMemory.supersedesId).toBe(createdMemory.id);
    const invalidReactivation = await api(origin, `/api/memories/${createdMemory.id}/status`, {
      method: "PATCH", cookie, body: { status: "active" },
    });
    expect(invalidReactivation.response.status).toBe(400);
    expect(invalidReactivation.body).toMatchObject({ code: "USER_MEMORY_REACTIVATION_BLOCKED" });

    const preview = await api(origin, "/api/context-preview", {
      method: "POST",
      cookie,
      body: { projectId: project.id, task: "run project checks", budgetTokens: 2_000 },
    });
    expect(preview.response.status).toBe(200);
    expect((preview.body as { userMemories: Array<{ id: string }> }).userMemories.map((item) => item.id))
      .toContain(newMemory.id);

    const deleted = await api(origin, `/api/memories/${newMemory.id}/status`, {
      method: "PATCH", cookie, body: { status: "deleted" },
    });
    expect(deleted.body).toMatchObject({ id: newMemory.id, status: "deleted" });
    const bootstrap = await api(origin, "/api/bootstrap", { cookie });
    const memories = (bootstrap.body as { memories: Array<{ id: string; status: string }> }).memories;
    expect(memories).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: createdMemory.id, status: "superseded" }),
      expect.objectContaining({ id: newMemory.id, status: "deleted" }),
    ]));
  });

  it("previews database cleanup, requires project confirmation and saves default-on maintenance settings", async () => {
    const app = await ProjectContextApp.create();
    const project = await app.openProject(projectRoot);
    await app.index(project.id);
    const cleanupDb = app.projects.projectDatabase(project.id);
    for (let i = 0; i < 14; i++) cleanupDb.prepare("INSERT INTO index_runs (id, started_at, completed_at, status, scanned, indexed) VALUES (?, ?, ?, 'completed', 8, 3)")
      .run(`preview-log-${i}`, "2020-01-01T00:00:00.000Z", "2020-01-01T00:01:00.000Z");
    cleanupDb.close();
    app.close();
    ui = await startUiServer({ openBrowser: false });
    const base = `/api/projects/${project.id}`;
    const denied = await api(ui.url, `${base}/cleanup`, { method: "POST", body: {} });
    expect(denied.response.status).toBe(401);
    const token = new URLSearchParams(new URL(ui.launchUrl).hash.slice(1)).get("token");
    const session = await api(ui.url, "/api/session", { method: "POST", body: { token } });
    const cookie = session.response.headers.get("set-cookie")?.split(";")[0];
    const usage = await api(ui.url, `${base}/storage`, { cookie });
    expect(usage.response.status).toBe(200);
    expect(usage.body).toMatchObject({ databaseBytes: expect.any(Number), totalBytes: expect.any(Number), reclaimableBytes: expect.any(Number), counts: expect.any(Object) });
    const firstLogs = await api(ui.url, `${base}/index-logs?limit=10&status=completed`, { cookie });
    expect(firstLogs.body).toMatchObject({ total: 15, limit: 10, offset: 0, hasMore: true });
    expect((firstLogs.body as { items: unknown[] }).items).toHaveLength(10);
    const secondLogs = await api(ui.url, `${base}/index-logs?limit=10&offset=10&status=completed`, { cookie });
    expect(secondLogs.body).toMatchObject({ total: 15, hasMore: false });
    expect((secondLogs.body as { items: unknown[] }).items).toHaveLength(5);
    expect((await api(ui.url, `${base}/index-logs?status=failed`, { cookie })).body).toMatchObject({ total: 0, items: [] });
    expect((await api(ui.url, `${base}/index-logs`)).response.status).toBe(401);
    for (const query of ["limit=101", "offset=-1", "status=invalid", "limit=1.2"]) {
      expect((await api(ui.url, `${base}/index-logs?${query}`, { cookie })).response.status).toBe(400);
    }
    const settings = await api(ui.url, `${base}/maintenance`, { cookie });
    // On by default: the first index already ran it, before the old logs above were added.
    expect(settings.body).toMatchObject({ enabled: true, retentionDays: 30, lastRun: expect.objectContaining({ deletedIndexRuns: 0 }) });
    expect((await api(ui.url, `${base}/portrait`, { cookie })).body).toMatchObject({
      storage: { databaseBytes: expect.any(Number), reclaimableBytes: expect.any(Number), autoVacuum: "none", automaticMaintenance: true, retentionDays: 30 },
    });
    const preview = await api(ui.url, `${base}/cleanup`, { method: "POST", cookie, body: {} });
    expect(preview.response.status).toBe(200);
    expect(preview.body).toMatchObject({ dryRun: true, retentionDays: 30, deletedIndexRuns: 0, vacuumCompleted: false });
    expect(preview.body).toMatchObject({ eligibleIndexRuns: 5, details: expect.arrayContaining([expect.objectContaining({ scanned: 8, indexed: 3 })]) });
    expect((await api(ui.url, `${base}/storage`, { cookie })).body).toMatchObject({ cleanupHistory: [] });
    expect((preview.body as { before: unknown; after: unknown }).after).toEqual((preview.body as { before: unknown }).before);
    for (const confirmProjectId of [undefined, "another-project"]) {
      const blocked = await api(ui.url, `${base}/cleanup`, { method: "POST", cookie, body: { dryRun: false, confirmProjectId } });
      expect(blocked.response.status).toBe(400);
      expect(blocked.body).toMatchObject({ code: "CLEANUP_CONFIRMATION_REQUIRED" });
    }
    for (const retentionDays of [0, 3651, 1.5, "30"]) {
      const invalid = await api(ui.url, `${base}/cleanup`, { method: "POST", cookie, body: { retentionDays } });
      expect(invalid.response.status).toBe(400);
      const invalidSettings = await api(ui.url, `${base}/maintenance`, { method: "PUT", cookie, body: { enabled: true, retentionDays } });
      expect(invalidSettings.response.status).toBe(400);
    }
    const executed = await api(ui.url, `${base}/cleanup`, { method: "POST", cookie, body: { dryRun: false, confirmProjectId: project.id } });
    expect(executed.response.status).toBe(200);
    expect(executed.body).toMatchObject({ dryRun: false, deletedIndexRuns: 5, vacuumCompleted: true, after: expect.any(Object), history: [expect.objectContaining({ deletedIndexRuns: 5, trigger: "manual", phase: "finished" })] });
    expect((executed.body as { details: unknown }).details).toEqual((preview.body as { details: unknown }).details);
    expect((await api(ui.url, `${base}/storage`, { cookie })).body).toMatchObject({ cleanupHistory: (executed.body as { history: unknown }).history });
    // The first compaction switches the database to step-wise reclamation.
    expect((await api(ui.url, `${base}/portrait`, { cookie })).body).toMatchObject({ storage: { autoVacuum: "incremental" } });
    const badInterval = await api(ui.url, `${base}/maintenance`, { method: "PUT", cookie, body: { enabled: true, retentionDays: 60, intervalHours: 0 } });
    expect(badInterval.response.status).toBe(400);
    const enabled = await api(ui.url, `${base}/maintenance`, { method: "PUT", cookie, body: { enabled: true, retentionDays: 60, intervalHours: 48 } });
    expect(enabled.body).toMatchObject({ enabled: true, retentionDays: 60, intervalHours: 48 });
    const reloaded = await api(ui.url, `${base}/maintenance`, { cookie });
    expect(reloaded.body).toMatchObject({ enabled: true, retentionDays: 60, intervalHours: 48 });
    const disabled = await api(ui.url, `${base}/maintenance`, { method: "PUT", cookie, body: { enabled: false, retentionDays: 30 } });
    expect(disabled.body).toMatchObject({ enabled: false, retentionDays: 30 });
    const unknown = await api(ui.url, "/api/projects/missing/storage", { cookie });
    expect(unknown.response.status).toBe(404);
  });

  it("automatically finds a renamed project directory and rebinds its active watcher", async () => {
    const app = await ProjectContextApp.create();
    const project = await app.openProject(projectRoot);
    await app.index(project.id);
    app.close();

    ui = await startUiServer({ openBrowser: false });
    const origin = ui.url;
    const launch = new URL(ui.launchUrl);
    const token = new URLSearchParams(launch.hash.slice(1)).get("token");
    const session = await api(origin, "/api/session", { method: "POST", body: { token } });
    const cookie = session.response.headers.get("set-cookie")?.split(";")[0];

    const watchStarted = await api(origin, `/api/projects/${project.id}/watch`, {
      method: "POST", cookie, body: { debounceMs: 450 },
    });
    expect(watchStarted.body).toMatchObject({ rootPath: projectRoot, debounceMs: 450 });

    const renamedRoot = join(tempRoot, "renamed-project");
    await rename(projectRoot, renamedRoot);
    const bootstrap = await api(origin, "/api/bootstrap", { cookie });
    expect(bootstrap.body).toMatchObject({
      projects: [expect.objectContaining({ id: project.id, name: "renamed-project", rootPath: renamedRoot })],
    });
    const portrait = await api(origin, `/api/projects/${project.id}/portrait`, { cookie });
    expect(portrait.body).toMatchObject({
      project: { id: project.id, name: "renamed-project", rootPath: renamedRoot },
      watch: { projectId: project.id, rootPath: renamedRoot, debounceMs: 450 },
    });

    const updated = await api(origin, `/api/projects/${project.id}`, {
      method: "PUT", cookie, body: { name: "Renamed Project", rootPath: renamedRoot },
    });
    expect(updated.response.status).toBe(200);
    expect(updated.body).toMatchObject({ id: project.id, name: "Renamed Project", rootPath: renamedRoot });

    const invalid = await api(origin, `/api/projects/${project.id}`, {
      method: "PUT", cookie, body: { name: "", rootPath: renamedRoot },
    });
    expect(invalid.response.status).toBe(400);
    await api(origin, `/api/projects/${project.id}/watch`, { method: "DELETE", cookie });
  });

  it("rejects cross-origin API requests and oversized bodies", async () => {
    ui = await startUiServer({ openBrowser: false });
    const crossOrigin = await fetch(`${ui.url}/api/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://evil.example", "X-Project-Context-UI": "1" },
      body: JSON.stringify({ token: "anything" }),
    });
    expect(crossOrigin.status).toBe(403);

    const token = new URLSearchParams(new URL(ui.launchUrl).hash.slice(1)).get("token");
    const session = await api(ui.url, "/api/session", { method: "POST", body: { token } });
    const cookie = session.response.headers.get("set-cookie")?.split(";")[0];
    const oversized = await fetch(`${ui.url}/api/memories`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: ui.url,
        "X-Project-Context-UI": "1",
        Cookie: cookie ?? "",
      },
      body: JSON.stringify({ content: "x".repeat(70_000) }),
    });
    expect(oversized.status).toBe(413);
  });
});

async function api(origin: string, path: string, options: {
  method?: string;
  body?: unknown;
  cookie?: string;
} = {}): Promise<{ response: Response; body: unknown }> {
  const response = await fetch(`${origin}${path}`, {
    method: options.method ?? "GET",
    headers: {
      "Content-Type": "application/json",
      Origin: origin,
      "X-Project-Context-UI": "1",
      ...(options.cookie ? { Cookie: options.cookie } : {}),
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  return { response, body: await response.json() };
}
