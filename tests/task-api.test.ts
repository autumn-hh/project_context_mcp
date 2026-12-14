import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer, get, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectContextApp } from "../src/core/app.js";
import { startUiServer, type UiServerHandle } from "../src/ui/server.js";
import type { TaskCheckpoint } from "../src/tasks/task-service.js";
import { exportProject } from "../src/maintenance/maintenance-service.js";
import { ProjectService } from "../src/projects/project-service.js";
import * as localCodex from "../src/tasks/local-codex.js";
import * as daemon from "../src/tasks/codex-daemon.js";
import { ProjectContextError } from "../src/shared/errors.js";
import { completedFixture, fixtureAcceptance } from './helpers/task-acceptance.js';

describe("complete task browsing and history API", () => {
  let root: string;
  let app: ProjectContextApp;
  let ui: UiServerHandle;
  let cookie: string;
  let previous: Record<string, string | undefined>;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "context-task-api-"));
    previous = Object.fromEntries(["PROJECT_CONTEXT_HOME", "PROJECT_CONTEXT_ALLOWED_ROOTS", "PROJECT_CONTEXT_ALLOWED_OUTPUT_ROOTS", "CODE_TERMINAL_ADDR", "CODE_TERMINAL_PUBLIC_ORIGIN", "CODE_TERMINAL_STATE"]
      .map(key => [key, process.env[key]]));
    process.env.PROJECT_CONTEXT_HOME = join(root, "memory");
    process.env.PROJECT_CONTEXT_ALLOWED_ROOTS = root;
    process.env.PROJECT_CONTEXT_ALLOWED_OUTPUT_ROOTS = root;
    app = await ProjectContextApp.create();
    ui = await startUiServer({ openBrowser: false });
    const token = new URLSearchParams(new URL(ui.launchUrl).hash.slice(1)).get("token");
    const session = await fetch(`${ui.url}/api/session`, {
      method: "POST", headers: { Origin: ui.url, "X-Project-Context-UI": "1", "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
    });
    cookie = session.headers.get("set-cookie")!.split(";")[0]!;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await ui?.close();
    app?.close();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });

  async function project(name: string) {
    const path = join(root, name);
    await mkdir(path);
    return app.openProject(path);
  }

  function request(path: string, method = "GET") {
    return fetch(`${ui.url}${path}`, { method, headers: { Cookie: cookie, Origin: ui.url, "X-Project-Context-UI": "1" } });
  }

  it("opens the bound thread through the Web Workbench registry without changing or forwarding the instruction", async () => {
    const p = await project("workspace");
    const other = await project("unrelated");
    const webProject = "370e229e-d2ea-4c66-95ef-fa648b5745fb";
    const sessionId = "ebe5b43a-b77e-45e9-b0ff-338e515db8a7";
    vi.spyOn(daemon, "connectCodexDaemon").mockRejectedValue(new Error("fixture offline"));
    const task = app.dispatchTask(p.id, { requestId: "bound", text: "private task instruction",
      localExecution: { mode: "existing", sessionId } });
    const before = app.taskDetail(p.id, task.taskId);
    const unbound = app.startTask(p.id, "unbound");
    const base = `/api/projects/${p.id}/tasks/`;
    const link = base + task.taskId + "/workbench-session";

    const projects = [{ id: "03b5e470-8b4f-4840-b670-5bef8a4adfa1", path: other.rootPath }, { id: webProject, path: p.rootPath }];
    delete process.env.CODE_TERMINAL_PUBLIC_ORIGIN;
    let requireWorkbenchLogin = false;
    const lookups: Array<{ method?: string; url?: string; headers: IncomingHttpHeaders; body: string }> = [];
    const workbench = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      lookups.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
      if (requireWorkbenchLogin) { res.writeHead(401).end(); return; }
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ projects }));
    });
    await new Promise<void>(resolve => workbench.listen(0, "127.0.0.1", resolve));
    const port = (workbench.address() as { port: number }).port;
    process.env.CODE_TERMINAL_ADDR = "127.0.0.1:" + port;
    const navigation = { "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document" };
    // node:http preserves browser navigation metadata and does not follow redirects with the test cookie.
    const visit = (path: string, headers: Record<string, string>) => new Promise<{
      status: number; headers: IncomingHttpHeaders; body: string;
    }>((resolve, reject) => {
      get(ui.url + path, { headers }, response => {
        let body = "";
        response.setEncoding("utf8").on("data", chunk => { body += chunk; });
        response.on("end", () => resolve({ status: response.statusCode!, headers: response.headers, body }));
        response.on("error", reject);
      }).on("error", reject);
    });
    try {
      const anonymous = await visit(link, navigation);
      expect(anonymous.status).toBe(401);
      expect(anonymous.headers["content-type"]).toContain("application/json");
      for (const metadata of [{ "Sec-Fetch-Site": "cross-site" }, { "Sec-Fetch-Mode": "cors" }, { "Sec-Fetch-Dest": "iframe" }]) {
        const denied = await visit(link, { ...navigation, Cookie: cookie, ...metadata });
        expect(denied.status).toBe(403);
        expect(denied.headers["content-type"]).toContain("application/json");
      }
      expect((await visit(base + task.taskId, { ...navigation, Cookie: cookie })).status).toBe(403);
      expect(lookups).toHaveLength(0);

      const attempts = [
        await visit(link + "?url=https://example.invalid/&projectId=wrong&sessionId=wrong", { ...navigation, Cookie: cookie }),
        await visit(link, { Cookie: cookie, Origin: ui.url, "X-Project-Context-UI": "1" }),
      ];
      for (const attempt of attempts) {
        expect(attempt.status).toBe(302);
        const target = new URL(attempt.headers.location!);
        expect(target.origin).toBe("http://localhost:" + port);
        expect(target.pathname).toBe("/");
        expect(Array.from(target.searchParams.entries()).sort()).toEqual([["projectId", webProject], ["sessionId", sessionId]]);
        expect(target.hash).toBe("");
      }
      // The HTTPS gateway has its own login. Resolve its registry locally and only expose the bound IDs.
      requireWorkbenchLogin = true;
      process.env.CODE_TERMINAL_STATE = join(root, "workbench-state.json");
      await writeFile(process.env.CODE_TERMINAL_STATE, JSON.stringify({ projects }));
      process.env.CODE_TERMINAL_PUBLIC_ORIGIN = "https://workbench.example:8443/";
      const external = await visit(link, { ...navigation, Cookie: cookie, "X-Forwarded-Host": "other.example" });
      expect(external.status).toBe(302);
      expect(external.headers.location).toBe("https://workbench.example:8443/?projectId=" + webProject + "&sessionId=" + sessionId);
      for (const invalid of ["http://workbench.example", "https://localhost:8787", "https://127.1", "https://[::1]",
        "https://user:password@workbench.example", "https://workbench.example/?token=secret", "https://workbench.example/#token=secret"]) {
        process.env.CODE_TERMINAL_PUBLIC_ORIGIN = invalid;
        const failure = await visit(link, { ...navigation, Cookie: cookie });
        expect(failure.status).toBe(400);
        expect(failure.headers.location).toBeUndefined();
        expect(failure.body).not.toContain("secret");
      }
      delete process.env.CODE_TERMINAL_PUBLIC_ORIGIN;
      requireWorkbenchLogin = false;
      const noSession = await visit(base + unbound.id + "/workbench-session", { ...navigation, Cookie: cookie });
      projects.pop();
      const noProject = await visit(link, { ...navigation, Cookie: cookie });
      for (const failure of [noSession, noProject]) {
        expect(failure.status).toBeGreaterThanOrEqual(400);
        expect(failure.status).toBeLessThan(500);
        expect(failure.headers["content-type"]).toContain("text/plain");
        expect(failure.body).toMatch(/会话|项目/);
      }
      expect(lookups.length).toBeGreaterThan(0);
      for (const lookup of lookups) {
        expect(lookup).toMatchObject({ method: "GET", url: "/api/load_state", body: "" });
        expect(lookup.headers.cookie).toBeUndefined();
        expect(lookup.headers["x-project-context-ui"]).toBeUndefined();
        expect(JSON.stringify(lookup.headers)).not.toContain("private task instruction");
      }
      expect(app.taskDetail(p.id, task.taskId)).toEqual(before);
    } finally {
      await new Promise<void>(resolve => { workbench.closeAllConnections(); workbench.close(() => resolve()); });
    }
  });

  it("authenticates conversation previews and resolves their workspace from the project registry", async () => {
    const p = await project("preview");
    const id = "2e1c88c0-3aa6-4d99-a932-b67b06f5f203";
    const path = `/api/projects/${p.id}/local-sessions/${id}/preview`;
    const page = { id, title: "测试会话", updatedAt: 123, status: "notLoaded",
      messages: [{ role: "user" as const, text: "上次的要求" }], nextCursor: null };
    const preview = vi.spyOn(localCodex, "readLocalExecutionSessionPreview").mockResolvedValue(page);
    expect((await fetch(ui.url + path, { headers: { "X-Project-Context-UI": "1" } })).status).toBe(401);
    expect((await request(path.replace(id, "invalid"))).status).toBe(400);
    expect((await request(path + "?cursor=")).status).toBe(400);
    expect(preview).not.toHaveBeenCalled();
    const response = await request(path + "?cursor=older");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual(page);
    expect(preview).toHaveBeenCalledWith(p.rootPath, id, "older");
  });

  it("discovers only the selected project's sessions, verifies the target on first dispatch and replays a saved receipt offline", async () => {
    const p = await project("local-dispatch");
    const base = `/api/projects/${p.id}`;
    const sessionId = "1e5103c5-bdd4-4ae8-893a-e3fb37f608c3";
    vi.spyOn(daemon, "connectCodexDaemon").mockRejectedValue(new Error("fixture offline"));
    const list = vi.spyOn(localCodex, "listLocalExecutionSessions").mockResolvedValue({ available: true, sessions: [] });
    const validate = vi.spyOn(localCodex, "validateLocalExecutionSession").mockResolvedValue(undefined);
    const post = (body: unknown, path = base + "/tasks/dispatch") => fetch(ui.url + path, {
      method: "POST", headers: { Cookie: cookie, Origin: ui.url, "X-Project-Context-UI": "1", "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    expect((await fetch(ui.url + base + "/local-sessions", { headers: { "X-Project-Context-UI": "1" } })).status).toBe(401);
    expect(list).not.toHaveBeenCalled();
    expect(await (await request(base + "/local-sessions")).json()).toEqual({ available: true, sessions: [] });
    expect(list).toHaveBeenCalledWith(p.rootPath);
    const body = { requestId: "local-1", text: "Run locally", localExecution: { mode: "existing", sessionId } };
    const saved = await (await post(body)).json();
    expect(saved.instruction.status).toBe("pending");
    expect(validate).toHaveBeenCalledWith(p.rootPath, sessionId);
    validate.mockRejectedValue(new ProjectContextError("LOCAL_SESSION_NOT_FOUND", "unavailable"));
    expect((await (await post(body)).json()).taskId).toBe(saved.taskId);
    expect(validate).toHaveBeenCalledTimes(1);
    expect((await post({ ...body, requestId: "other" })).status).toBe(404);
    const first = await (await post({ requestId: "queue", text: "Already in queue" })).json();
    const path = base + "/tasks/" + first.taskId;
    const old = await (await request(path)).json();
    expect((await post({ expectedRevision: old.revision, localExecution: { mode: "new" } }, path + "/session")).status).toBe(200);
    expect(await (await request(path)).json()).toMatchObject({ localExecution: { mode: "new" } });
    expect((await post({ expectedRevision: old.revision, localExecution: { mode: "new" }, sessionUrl: null }, path + "/session")).status).toBe(400);
  });

  it("posts Web instructions to the selected project, preserves retries and validates session links", async () => {
    const target = await project("dispatch"), other = await project("other");
    const collection = `/api/projects/${target.id}/tasks`;
    const post = (path: string, data: unknown, authenticated = true) => fetch(ui.url + path, {
      method: "POST", headers: { Origin: ui.url, "X-Project-Context-UI": "1", "Content-Type": "application/json",
        ...(authenticated ? { Cookie: cookie } : {}) }, body: JSON.stringify(data),
    });
    const sessionUrl = "http://localhost:8789/?projectId=de0a382e-82d5-48b4-96cb-7b0ea8278121&sessionId=07f7c484-c3f7-4f47-a8bc-a0686b0f8c2c";
    const targetTask = { text: "检查流水线", requestId: "web-1", sessionUrl };
    expect((await post(collection + "/dispatch", targetTask, false)).status).toBe(401);
    for (const invalid of [sessionUrl + "#token=secret", sessionUrl + "&cmd=bad", "javascript:run()"]) {
      expect((await post(collection + "/dispatch", { ...targetTask, sessionUrl: invalid })).status).toBe(400);
    }
    const first = await (await post(collection + "/dispatch", targetTask)).json();
    expect(first.instruction.status).toBe("pending");
    expect((await (await post(collection + "/dispatch", targetTask)).json()).taskId).toBe(first.taskId);
    expect((await post(`/api/projects/${other.id}/tasks/${first.taskId}/instructions`, { text: "x", requestId: "new" })).status).toBe(404);
    const path = collection + "/" + first.taskId;
    expect((await post(path + "/instructions", { text: "补测", requestId: "web-2" })).status).toBe(200);
    const details = await (await request(path)).json();
    expect(details.sessionUrl).toBe(sessionUrl);
    expect(details.instructions.map((i: { text: string }) => i.text)).toEqual(["补测", "检查流水线"]);
    expect(app.claimTaskInstruction(target.id, { taskId: first.taskId, workerId: "another-agent" })).toBeNull();
    expect((await post(path + "/session", { expectedRevision: details.revision, sessionUrl: null })).status).toBe(200);
    app.archiveProject(target.id);
    expect((await post(collection + "/dispatch", { text: "x", requestId: "archived" })).ok).toBe(false);
  });

  it("starts task browsing without global maintenance or rules and returns bounded summaries with separate full details", async () => {
    const target = await project("large-checkpoint");
    const task = app.startTask(target.id, "Large task");
    const completed = Array.from({ length: 5000 }, (_, index) => `completed-${index}-${"x".repeat(100)}`);
    app.checkpoint(target.id, task.id, { summary: "S".repeat(3000), completed, next: [], changedFiles: [], verification: [], blockers: ["blocked"], risks: [] });
    const maintenance = vi.spyOn(ProjectService.prototype, "migrateLegacyDatabases");
    const discovery = vi.spyOn(ProjectService.prototype, "reconcileMovedProjects");
    const memories = vi.spyOn(ProjectContextApp.prototype, "allUserMemories");
    const bootstrap = await (await request("/api/bootstrap?view=tasks")).json();
    expect(bootstrap.projects.some((item: { id: string }) => item.id === target.id)).toBe(true);
    expect(bootstrap).not.toHaveProperty("memories");
    const summaryResponse = await request(`/api/tasks?view=summary&projectId=${target.id}`);
    const summaryText = await summaryResponse.text();
    expect(summaryText.length).toBeLessThan(3000);
    const summary = JSON.parse(summaryText).items[0];
    expect(summary).not.toHaveProperty("checkpoint");
    expect(summary.summary).toHaveLength(500);
    expect(summary.hasBlockers).toBe(true);
    const full = await (await request(`/api/projects/${target.id}/tasks/${task.id}`)).json();
    expect(full.revision).toBe(app.taskHistory(target.id,task.id).items[0]!.sequence);
    expect(full.checkpoint.completed).toEqual(completed);
    const history = await (await request(`/api/projects/${target.id}/tasks/${task.id}/history`)).json();
    expect(history.items[0].snapshot.checkpoint.completed).toEqual(completed);
    expect(maintenance).not.toHaveBeenCalled();
    expect(discovery).not.toHaveBeenCalled();
    expect(memories).not.toHaveBeenCalled();
    expect((await fetch(`${ui.url}/api/tasks?view=summary`, { headers: { Origin: ui.url, "X-Project-Context-UI": "1" } })).status).toBe(401);
  });

  it('validates workflow edits, authorization, completion rejection and explicit reopening', async () => {
    const p=await project('workflow');const other=await project('other');
    const task=app.startTask(p.id,'download and launch');
    const path=`/api/projects/${p.id}/tasks/${task.id}`;
    const send=(suffix:string,body:unknown,authenticated=true)=>fetch(`${ui.url}${path}/${suffix}`,{method:'POST',
      headers:{...(authenticated?{Cookie:cookie}:{}),Origin:ui.url,'X-Project-Context-UI':'1','Content-Type':'application/json'},body:JSON.stringify(body)});
    const workflow={stage:'acceptance',expectedUpdatedAt:task.updatedAt,expectedRevision:app.taskHistory(p.id,task.id).items[0]!.sequence,acceptance:[{criterion:'launch',status:'pending'}]};
    expect((await send('workflow',workflow,false)).status).toBe(401);
    expect((await request(`/api/projects/${other.id}/tasks/${task.id}/complete`,'POST')).status).toBe(404);
    expect((await send('workflow',{...workflow,stage:'invalid'})).status).toBe(400);
    expect((await send('workflow',{...workflow,expectedUpdatedAt:'old'})).status).toBe(400);
    expect((await send('workflow',workflow)).status).toBe(200);
    expect((await send('complete',{})).status).toBe(400);
    app.checkpoint(p.id,task.id,completedFixture());
    const view=await (await request(path)).json();
    app.checkpoint(p.id,task.id,{summary:'Newer evidence'});
    expect((await send('complete',{expectedRevision:view.revision})).status).toBe(400);
    expect((await send('cancel',{expectedRevision:view.revision})).status).toBe(400);
    expect(app.task(p.id,task.id).status).toBe('in_progress');
    const done=await send('complete',{});expect(done.status).toBe(200);
    const timestamp=(await done.json()).completedAt;
    expect((await send('reopen',{reason:' ' })).status).toBe(400);
    const reopenRequest={reason:'required device test omitted',requestId:'web-reopen',expectedRevision:app.taskHistory(p.id,task.id).items[0]!.sequence};
    const reopened=await send('reopen',reopenRequest);
    expect(await reopened.json()).toMatchObject({status:'in_progress',completedAt:null,checkpoint:{stage:'acceptance'}});
    expect(app.taskHistory(p.id,task.id).items.find(e=>e.kind==='completed')?.snapshot.completedAt).toBe(timestamp);
    app.completeTask(p.id,task.id,completedFixture());
    expect(await (await send('reopen',reopenRequest)).json()).toMatchObject({status:'completed'});
    expect((await send('reopen',{...reopenRequest,requestId:'stale-new'})).status).toBe(400);
  });

  it("authenticates missing-registration removal and refuses healthy databases or wrong confirmation", async () => {
    const target = await project("missing-registration");
    const path = `/api/projects/${target.id}/unregister-missing`;
    const send = (confirmation: string, authenticated = true) => fetch(`${ui.url}${path}`, {
      method: "POST", headers: { ...(authenticated ? { Cookie: cookie } : {}), Origin: ui.url, "X-Project-Context-UI": "1", "Content-Type": "application/json" },
      body: JSON.stringify({ confirmProjectId: confirmation }),
    });
    expect((await send(target.id, false)).status).toBe(401);
    expect(await (await send("wrong")).json()).toMatchObject({ code: "PROJECT_UNREGISTER_CONFIRMATION_MISMATCH" });
    expect(await (await send(target.id)).json()).toMatchObject({ code: "PROJECT_DATABASE_PRESENT" });
    await rename(join(target.rootPath, ".project-context"), join(target.rootPath, "retained-index"));
    const result = await send(target.id);
    const payload = await result.json();
    expect(payload).toMatchObject({ projectId: target.id, unregistered: true, filesDeleted: false });
    expect(result.status).toBe(200);
    expect(app.projects.list(true).some(item => item.id === target.id)).toBe(false);
    expect((await readFile(join(target.rootPath, "retained-index", "project.db"))).length).toBeGreaterThan(0);
  });

  it("lists every task across projects and protects task/history reads with existing authentication", async () => {
    const a = await project("a");
    const b = await project("b");
    for (let n = 0; n < 13; n++) app.startTask(a.id, `任务 ${n}`);
    for (let n = 0; n < 7; n++) app.completeTask(b.id, app.startTask(b.id, `已完成 ${n}`).id, completedFixture());
    const cancelled = app.startTask(b.id, "取消的任务");
    app.cancelTask(b.id, cancelled.id);
    const seen: string[] = [];
    for (const offset of [0, 10, 20]) {
      const response = await request(`/api/tasks?limit=10&offset=${offset}`);
      expect(response.status).toBe(200);
      const page = await response.json();
      expect(page).toMatchObject({ total: 21, partial: false });
      seen.push(...page.items.map((item: { id: string }) => item.id));
    }
    expect(new Set(seen).size).toBe(21);
    const page = await (await request("/api/tasks?status=cancelled")).json();
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({ id: cancelled.id, projectId: b.id, projectName: "b" });
    for (const path of ["/api/tasks", `/api/projects/${b.id}/tasks/${cancelled.id}/history`]) {
      const denied = await fetch(`${ui.url}${path}`, { headers: { "X-Project-Context-UI": "1" } });
      expect(denied.status).toBe(401);
    }
    for (const query of ["limit=0", "offset=-1", "status=unknown", "sort=invalid", "includeArchived=maybe", `q=${"a".repeat(201)}`]) {
      expect((await request(`/api/tasks?${query}`)).status).toBe(400);
    }
    expect((await request("/api/tasks?projectId=missing")).status).toBe(404);
    expect((await request(`/api/projects/${a.id}/tasks/${cancelled.id}/history`)).status).toBe(404);
  });

  it("records correctly routed Web lifecycle events, exports history, and retains it through cleanup and restore", async () => {
    const a = await project("a");
    const b = await project("b");
    const unrelated = app.startTask(a.id, "Keep this task running");
    const target = app.startTask(b.id, "Review before completing");
    const checkpoint: TaskCheckpoint = {
      ...fixtureAcceptance(),
      summary: "Verification does not imply all production cases passed", completed: ["local implementation"],
      next: [], changedFiles: ["src/very-long-module.ts"],
      verification: [{ command: "npm test", status: "passed", summary: "local fixtures only" }],
      blockers: [], risks: ["Remote database has not been tested"],
    };
    app.checkpoint(b.id, target.id, checkpoint, { requestId: "api-fixture", source: "test" });
    expect((await request(`/api/projects/${a.id}/tasks/${target.id}/complete`, "POST")).status).toBe(404);
    expect((await request(`/api/projects/${b.id}/tasks/${target.id}/complete`, "POST")).status).toBe(200);
    expect((await request(`/api/projects/${b.id}/tasks/${target.id}/complete`, "POST")).status).toBe(200);
    expect(app.task(a.id, unrelated.id).status).toBe("in_progress");
    const result = await (await request(`/api/projects/${b.id}/tasks/${target.id}/history?limit=1`)).json();
    expect(result).toMatchObject({ total: 3, limit: 1, offset: 0 });
    expect(result.items[0]).toMatchObject({ kind: "completed", source: "web", snapshot: { checkpoint } });
    const output = join(root, "export");
    await app.export(b.id, output);
    expect((await readFile(join(output, "task-events.jsonl"), "utf8")).trim().split("\n")).toHaveLength(3);
    expect((await readFile(join(output, "task-checkpoint-requests.jsonl"), "utf8"))).toContain("api-fixture");
    app.cleanupProject(b.id, { dryRun: false, vacuum: true, confirmProjectId: b.id });
    expect(app.taskHistory(b.id, target.id).total).toBe(3);
    const backup = join(root, "backup.db");
    await app.backup(b.id, backup);
    const restoreRoot = join(root, "restored");
    await mkdir(restoreRoot);
    const restored = (await app.restoreProject({ source: backup, root: restoreRoot })).project as { id: string };
    expect(app.taskHistory(restored.id, target.id).items).toEqual(app.taskHistory(b.id, target.id).items);
    expect(app.storageUsage(restored.id).counts.task_events).toBe(3);
  });

  it("exports latest tasks and history from one SQLite snapshot while another connection commits", async () => {
    const a = await project("export-snapshot");
    const task = app.startTask(a.id, "Snapshot consistency");
    const db = app.projects.projectDatabase(a.id);
    try {
      const originalPrepare = db.prepare.bind(db);
      let injected = false;
      vi.spyOn(db, "prepare").mockImplementation(((sql: string) => {
        const statement = originalPrepare(sql);
        if (sql === "SELECT * FROM tasks ORDER BY created_at") {
          const originalAll = statement.all.bind(statement);
          vi.spyOn(statement, "all").mockImplementation((...args: unknown[]) => {
            const rows = originalAll(...args);
            app.checkpoint(a.id, task.id, { ...task.checkpoint, summary: "Concurrent update" }, { requestId: "concurrent" });
            injected = true;
            return rows;
          });
        }
        return statement;
      }) as typeof db.prepare);
      const destination = join(root, "consistent-export");
      await exportProject(db, a, destination, [root]);
      expect(injected).toBe(true);
      const exported = JSON.parse((await readFile(join(destination, "tasks.jsonl"), "utf8")).trim());
      expect(JSON.parse(exported.checkpoint_json).summary).toBeUndefined();
      expect((await readFile(join(destination, "task-events.jsonl"), "utf8")).trim().split("\n")).toHaveLength(1);
      expect(await readFile(join(destination, "task-checkpoint-requests.jsonl"), "utf8")).toBe("");
      expect(app.taskHistory(a.id, task.id).total).toBe(2);
    } finally { vi.restoreAllMocks(); db.close(); }
  });

  it("excludes archived projects unless requested and reports unavailable projects without losing available tasks", async () => {
    const a = await project("available");
    const b = await project("archived");
    const c = await project("unavailable");
    app.startTask(a.id, "Visible");
    app.startTask(b.id, "Archived");
    app.startTask(c.id, "Missing");
    app.archiveProject(b.id);
    await rename(c.rootPath, join(root, "moved-away"));
    const partial = await (await request("/api/tasks")).json();
    expect(partial).toMatchObject({ total: 1, partial: true });
    expect(partial.warnings).toEqual([expect.objectContaining({ projectId: c.id })]);
    const archived = await (await request(`/api/tasks?projectId=${b.id}&includeArchived=true`)).json();
    expect(archived.items[0]).toMatchObject({ projectId: b.id, projectArchived: true });
  });
});
