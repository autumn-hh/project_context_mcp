import { loadGlobalConfig } from "../config/paths.js";
import { monitorEnabled } from "../monitor/capture.js";
import { detailSession } from '../monitor/details.js';
import { readCalls } from "../monitor/store.js";
import { monitorReport } from "../monitor/report.js";
import { codexUsage } from "../monitor/usage.js";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import * as z from "zod/v4";
import { ProjectContextApp } from "../core/app.js";
import { ProjectContextError, errorMessage } from "../shared/errors.js";
import { memoryTypeSchema } from "../memory/memory-service.js";
import { candidateReviewSchema } from "../memory/candidate-service.js";
import { userMemoryScopeSchema } from "../memory/user-memory-service.js";
import { UI_CSS, UI_HTML, UI_JS } from "./assets.js";
import { WORKSPACE_THEME_CSS } from "./workspace-theme.js";
import { GRAPH_RELATION_TYPES } from "../code-intelligence/graph-service.js";
import { memoryGraphInputSchema, memoryGraphNodeIdSchema } from "../memory/graph-input.js";
import { knowledgeDocumentSchema } from "../memory/knowledge-schema.js";
import { DEFAULT_WATCH_DEBOUNCE_MS } from "../indexing/watch-service.js";
import { MigrationJobs } from "./migration-jobs.js";
import { IndexPreviewJobs } from "./index-preview-jobs.js";
import { taskQuerySchema } from "../tasks/task-query.js";
import { dispatchTaskSchema, localExecutionSchema, localSessionIdSchema } from "../tasks/task-dispatch.js";
import { listLocalExecutionSessions, localExecutionConnectionStatus, readLocalExecutionSessionPreview, readLocalExecutionSessionStatus, validateLocalExecutionSession } from "../tasks/local-codex.js";
import { taskSessionUrlSchema } from "../tasks/task-session-link.js";
import { workbenchSessionUrl } from "../tasks/workbench-session.js";
import { notifySessionExecutor, startSessionExecutor } from "../tasks/session-executor.js";
import { taskWorkflowSchema } from '../tasks/task-workflow.js';
import { SYNC_TABLES } from "../storage/sync/event-store.js";
import { TeamService } from "../team/team-service.js";
import { TeamKnowledgeService } from "../team/knowledge-service.js";
import { KNOWLEDGE_ACTIONS, knowledgeAction } from "../team/knowledge-actions.js";
import { connectionIdentity, connectionStatusFromDisk, loadConnectionConfig, saveConnectionConfig } from "../config/connection.js";
import {
  remoteTeamAccept,
  remoteTeamAudit,
  remoteTeamCandidates,
  remoteTeamConflicts,
  remoteTeamContext,
  remoteTeamKnowledge,
  remoteTeamGraph,
  remoteTeamListShares,
  remoteTeamResolve,
} from "../team/remote-client.js";

const MAX_BODY_BYTES = 64 * 1024;
const webInstructionSchema = dispatchTaskSchema.pick({ text: true, requestId: true }).strict();
const bindingRevision = z.number().int().nonnegative();
const sessionBindingSchema = z.union([
  z.object({ sessionUrl: taskSessionUrlSchema.nullable(), expectedRevision: bindingRevision }).strict(),
  z.object({ localExecution: localExecutionSchema, expectedRevision: bindingRevision }).strict(),
]);
const webDispatchSchema = dispatchTaskSchema.omit({ taskId: true });
const retentionDaysSchema = z.number().int().min(1).max(3650);
const cleanupInputSchema = z.object({
  dryRun: z.boolean().default(true),
  retentionDays: retentionDaysSchema.default(30),
  vacuum: z.boolean().default(true),
  confirmProjectId: z.string().min(1).optional(),
}).strict();
const maintenanceInputSchema = z.object({
  enabled: z.boolean(), retentionDays: retentionDaysSchema,
  intervalHours: z.number().int().min(1).max(8760).default(24),
}).strict();
const searchRankingInputSchema = z.object({
  businessChunk: z.number().min(0).max(2), businessSymbol: z.number().min(0).max(2),
  memory: z.number().min(0).max(2), lowRelevanceChunk: z.number().min(0).max(2),
  lowRelevanceSymbol: z.number().min(0).max(2),
}).strict();
const SESSION_COOKIE = "project_context_ui";
const require = createRequire(import.meta.url);
const CYTOSCAPE_PATH = require.resolve("cytoscape/dist/cytoscape.min.js");
let cytoscapeSource: Promise<string> | undefined;
const ruleInputSchema = z.object({
  type: memoryTypeSchema,
  title: z.string().trim().min(1).max(160),
  content: z.string().trim().min(1).max(8_000),
  reason: z.string().trim().max(3_000).optional(),
  scopeLevel: userMemoryScopeSchema,
  projectId: z.string().trim().min(1).optional(),
  scopeRef: z.string().trim().min(1).max(500).optional(),
}).strict();
const contextInputSchema = z.object({
  projectId: z.string().trim().min(1),
  task: z.string().trim().min(1).max(4_000),
  budgetTokens: z.number().int().min(500).max(100_000),
}).strict();
const graphRelationSchema = z.enum(GRAPH_RELATION_TYPES);
const graphNodeIdSchema = z.string().trim().min(1).max(800);
const projectIgnoreInputSchema = z.object({
  content: z.string().max(60_000).refine((value) => !value.includes("\0"), "Ignore rules cannot contain NUL bytes."),
}).strict();
const projectUpdateInputSchema = z.object({
  name: z.string().trim().min(1).max(160),
  rootPath: z.string().trim().min(1).max(2_000).refine((value) => !value.includes("\0"), "Project root cannot contain NUL bytes."),
}).strict();

export interface UiServerHandle {
  url: string;
  launchUrl: string;
  port: number;
  close: () => Promise<void>;
}

export async function startUiServer(options: {
  port?: number;
  openBrowser?: boolean;
  monitor?: boolean;
} = {}): Promise<UiServerHandle> {
  const sessionToken = randomBytes(32).toString("base64url");
  const migrationJobs = new MigrationJobs();
  const indexPreviews = new IndexPreviewJobs();
  let expectedOrigin = "";
  const server = createServer((request, response) => {
    void routeRequest(request, response, sessionToken, expectedOrigin, migrationJobs, indexPreviews);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new ProjectContextError("UI_START_FAILED", "Unable to determine the local UI port.");
  }
  expectedOrigin = `http://127.0.0.1:${address.port}`;
  const stopSessionExecutor = startSessionExecutor();
  const launchUrl = `${expectedOrigin}/${options.monitor ? "?view=monitor" : ""}#token=${encodeURIComponent(sessionToken)}`;
  if (options.openBrowser !== false) openBrowser(launchUrl);
  return {
    url: expectedOrigin,
    launchUrl,
    port: address.port,
    close: async () => { await stopSessionExecutor(); await indexPreviews.close(); await migrationJobs.wait(); return new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    }); },
  };
}

async function routeRequest(
  request: IncomingMessage,
  response: ServerResponse,
  sessionToken: string,
  expectedOrigin: string,
  migrationJobs: MigrationJobs,
  indexPreviews: IndexPreviewJobs,
): Promise<void> {
  setSecurityHeaders(response);
  try {
    if (!validHost(request, expectedOrigin)) {
      sendJson(response, 403, { code: "INVALID_HOST", message: "Request host is not authorized." });
      return;
    }
    const url = new URL(request.url ?? "/", expectedOrigin);
    if (request.method === "GET" && url.pathname === "/") return sendAsset(response, "text/html; charset=utf-8", UI_HTML);
    if (request.method === "GET" && url.pathname === "/styles.css") return sendAsset(response, "text/css; charset=utf-8", UI_CSS + "\n" + WORKSPACE_THEME_CSS);
    if (request.method === "GET" && url.pathname === "/vendor/cytoscape.js") {
      cytoscapeSource ??= readFile(CYTOSCAPE_PATH, "utf8");
      return sendAsset(response, "text/javascript; charset=utf-8", await cytoscapeSource);
    }
    if (request.method === "GET" && url.pathname === "/app.js") return sendAsset(response, "text/javascript; charset=utf-8", UI_JS);
    if (request.method === "GET" && url.pathname === "/favicon.ico") { response.writeHead(204); response.end(); return; }

    const workbenchMatch = request.method === "GET" && url.pathname.match(/^\/api\/projects\/([^/]+)\/tasks\/([^/]+)\/workbench-session$/);
    // A normal link cannot set the API header. Allow same-origin document navigation for this read-only route only.
    const workbenchNavigation = workbenchMatch && request.headers["sec-fetch-site"] === "same-origin" &&
      request.headers["sec-fetch-mode"] === "navigate" && request.headers["sec-fetch-dest"] === "document" &&
      (!request.headers.origin || request.headers.origin === expectedOrigin);
    if (!workbenchNavigation && !validApiOrigin(request, expectedOrigin)) {
      sendJson(response, 403, { code: "INVALID_ORIGIN", message: "Request origin is not authorized." });
      return;
    }
    // Browsers share cookies across ports. Isolate concurrent local workbenches.
    const cookieName = SESSION_COOKIE + "_" + new URL(expectedOrigin).port;
    if (request.method === "POST" && url.pathname === "/api/session") {
      const body = await readJsonBody(request);
      const token = typeof body.token === "string" ? body.token : "";
      if (!safeEqual(token, sessionToken)) {
        sendJson(response, 401, { code: "INVALID_SESSION", message: "The UI launch session is invalid or expired." });
        return;
      }
      response.setHeader("Set-Cookie", `${cookieName}=${sessionToken}; HttpOnly; SameSite=Strict; Path=/`);
      sendJson(response, 200, { established: true });
      return;
    }
    if (!authenticated(request, sessionToken, cookieName)) {
      sendJson(response, 401, { code: "AUTHENTICATION_REQUIRED", message: "Open the UI using the current launch address." });
      return;
    }

    if (request.method === 'POST' && url.pathname === '/api/monitor/details') {
      const input = z.object({ projectId: z.string().regex(/^prj_[a-f0-9]{32}$/),
        enabled: z.boolean().optional(), id: z.uuid().optional() }).strict().parse(await readJsonBody(request));
      const {storageRoot} = await loadGlobalConfig();
      sendJson(response, 200, detailSession(storageRoot,input.projectId,input.enabled,input.id));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/monitor/usage") {
      const hours = Number(z.enum(["1", "24", "168"]).parse(url.searchParams.get("hours") ?? "24"));
      const id = url.searchParams.get("projectId");
      let root: string | undefined;
      if (id) {
        const app = await ProjectContextApp.create({ initializeProjects: false });
        try { root = app.projects.get(id).rootPath; } finally { app.close(); }
      }
      sendJson(response, 200, await codexUsage(hours, root));
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/monitor") {
      const hours = Number(z.enum(["1", "24", "168"]).parse(url.searchParams.get("hours") ?? "24"));
      const projectId = url.searchParams.get("projectId") || undefined;
      const { storageRoot } = await loadGlobalConfig();
      const now = Date.now();
      const calls = readCalls(storageRoot, now - hours * 3_600_000 - 300_000, projectId);
      sendJson(response, 200, monitorReport(calls, hours, now, monitorEnabled()));
      return;
    }

    if (workbenchMatch) {
      const app = await ProjectContextApp.create({ initializeProjects: false });
      try {
        const projectId = decodeSegment(workbenchMatch[1]!);
        const task = app.taskDetail(projectId, decodeSegment(workbenchMatch[2]!));
        if (!task.localExecution?.sessionId) throw new ProjectContextError("LOCAL_SESSION_NOT_FOUND", "此任务还没有绑定本机会话，请返回流水线查看执行环境。");
        const url = await workbenchSessionUrl(app.projects.get(projectId).rootPath, task.localExecution.sessionId);
        response.writeHead(302, { Location: url.href, "Cache-Control": "no-store" });
        response.end();
      } catch (error) {
        response.writeHead(error instanceof ProjectContextError ? projectErrorStatus(error.code) : 500,
          { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
        response.end(error instanceof ProjectContextError ? error.message : "暂时无法打开 Workbench，请返回流水线重试。");
      } finally { app.close(); }
      return;
    }

    const jobsMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/migration-jobs(?:\/([^/]+))?$/);
    if (request.method === "GET" && url.pathname === "/api/connection") {
      sendJson(response, 200, await connectionStatusFromDisk());
      return;
    }
    if (request.method === "PUT" && url.pathname === "/api/connection") {
      const input = z.object({
        mode: z.enum(["local", "remote-team"]),
        remoteTeamUrl: z.string().url().optional(),
        tokenEnv: z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/).optional(),
      }).strict().parse(await readJsonBody(request));
      sendJson(response, 200, await saveConnectionConfig({
        mode: input.mode,
        ...(input.remoteTeamUrl ? { remoteTeamUrl: input.remoteTeamUrl } : {}),
        ...(input.tokenEnv ? { tokenEnv: input.tokenEnv } : {}),
      }));
      return;
    }

    const teamMatch = url.pathname.match(/^\/api\/team(?:\/([^/]+)\/([a-z-]+))?$/);
    if (teamMatch && (request.method === "GET" || request.method === "POST")) {
      const input = request.method === "POST" ? await readJsonBody(request) : undefined;
      const connection = await loadConnectionConfig();
      const expectedConnection = url.searchParams.get("connectionId");
      if ((request.method === "POST" || expectedConnection) && expectedConnection !== connectionIdentity(connection)) {
        sendJson(response, 409, { code: "TEAM_CONNECTION_CHANGED", message: "Team connection changed. Refresh the shared project before continuing." });
        return;
      }
      const actionName = teamMatch[2] ?? "";
      const knowledge = KNOWLEDGE_ACTIONS.some(action => action === actionName) ? knowledgeAction(actionName, request.method!, decodeSegment(teamMatch[1] ?? ""),
        request.method === "GET" ? Object.fromEntries([...url.searchParams].filter(([key]) => key !== "connectionId")) : input) : undefined;
      if (connection.mode === "remote-team") {
        try {
          if (knowledge) { sendJson(response, 200, await remoteTeamKnowledge(knowledge, connection)); return; }
          if (!teamMatch[1] && request.method === "GET") { sendJson(response, 200, await remoteTeamListShares(connection)); return; }
          const shareId = decodeSegment(teamMatch[1] ?? ""); const action = teamMatch[2];
          if (request.method === "GET" && action === "context") { sendJson(response, 200, await remoteTeamContext(shareId, connection)); return; }
          if (request.method === "GET" && action === "candidates") { sendJson(response, 200, await remoteTeamCandidates(shareId, connection)); return; }
          if (request.method === "GET" && action === "conflicts") { sendJson(response, 200, await remoteTeamConflicts(shareId, connection)); return; }
          if (request.method === "GET" && action === "audit") { sendJson(response, 200, await remoteTeamAudit(shareId, 0, connection)); return; }
          if (request.method === "GET" && action === "graph") { sendJson(response, 200, await remoteTeamGraph(shareId, connection)); return; }
          if (request.method === "POST" && action === "accept") {
            const args = z.object({ candidateId: z.string().min(1) }).strict().parse(input);
            sendJson(response, 200, await remoteTeamAccept(shareId, args.candidateId, connection)); return;
          }
          if (request.method === "POST" && action === "resolve") {
            const args = z.object({ entity: z.string().min(1), eventId: z.string().min(1) }).strict().parse(input);
            sendJson(response, 200, await remoteTeamResolve(shareId, args.entity, args.eventId, connection)); return;
          }
          throw new ProjectContextError("TEAM_INVALID_ACTION", "Unsupported team action.");
        } catch (error) {
          const code = error instanceof ProjectContextError ? error.code : "TEAM_OPERATION_FAILED";
          const status = projectErrorStatus(code);
          sendJson(response, status, { code, message: error instanceof ProjectContextError ? error.message : "Team operation failed." });
          return;
        }
      }
      await withApp(response, async app => {
        const credential = process.env.PROJECT_CONTEXT_TEAM_UI_TOKEN;
        if (!credential) throw new ProjectContextError("TEAM_UI_NOT_CONFIGURED", "Set PROJECT_CONTEXT_TEAM_UI_TOKEN in the local service environment to use the team review view.");
        const team = new TeamService(app);
        try {
          const principal = team.authenticate(credential);
          if (knowledge) return knowledge.run(team, principal);
          if (!teamMatch[1] && request.method === "GET") return team.listShares(principal);
          const shareId = decodeSegment(teamMatch[1] ?? ""); const action = teamMatch[2];
          if (request.method === "GET" && action === "context") return new TeamKnowledgeService(team).context(principal, shareId, "");
          if (request.method === "GET" && action === "candidates") return team.candidates(principal, shareId);
          if (request.method === "GET" && action === "conflicts") return team.conflicts(principal, shareId);
          if (request.method === "GET" && action === "audit") return team.auditLog(principal, shareId);
          if (request.method === "GET" && action === "graph") return team.codeGraph(principal, shareId);
          if (request.method === "POST" && action === "accept") {
            const args = z.object({ candidateId: z.string().min(1) }).strict().parse(input); return team.accept(principal, shareId, args.candidateId);
          }
          if (request.method === "POST" && action === "resolve") {
            const args = z.object({ entity: z.string().min(1), eventId: z.string().min(1) }).strict().parse(input); return await team.resolve(principal, shareId, args.entity, args.eventId);
          }
          throw new ProjectContextError("TEAM_INVALID_ACTION", "Unsupported team action.");
        } finally { team.close(); }
      }); return;
    }
    if (request.method === "GET" && url.pathname === "/api/remote-targets") {
      await withApp(response, app => app.remoteTargets());
      return;
    }
    const syncMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/sync(?:\/(push|pull|conflicts|resolve))?$/);
    if (syncMatch) {
      const projectId = decodeSegment(syncMatch[1]!); const action = syncMatch[2];
      if (request.method === "GET" && !action) { await withApp(response, app => app.syncStatus(projectId)); return; }
      if (request.method === "GET" && action === "conflicts") { await withApp(response, app => app.syncConflicts(projectId)); return; }
      if (request.method === "POST" && (action === "push" || action === "pull")) {
        z.object({}).strict().parse(await readJsonBody(request));
        await withApp(response, app => action === "push" ? app.syncPush(projectId) : app.syncPull(projectId)); return;
      }
      if (request.method === "POST" && action === "resolve") {
        const input = z.object({ table: z.enum(SYNC_TABLES), entity: z.string().min(1), chosenEventId: z.string().min(1) }).strict().parse(await readJsonBody(request));
        await withApp(response, app => app.resolveSyncConflict(projectId, input.table, input.entity, input.chosenEventId)); return;
      }
    }
    const remoteMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/remote-backups$/);
    if (remoteMatch && request.method === "GET") {
      await withApp(response, app => app.remoteBackupHistory(decodeSegment(remoteMatch[1]!)));
      return;
    }
    if (remoteMatch && request.method === "POST") {
      const projectId = decodeSegment(remoteMatch[1]!);
      const input = z.object({ remoteName: z.string().min(1).max(64), confirmProjectId: z.string() }).strict().parse(await readJsonBody(request));
      if (input.confirmProjectId !== projectId) throw new ProjectContextError("REMOTE_CONFIRMATION_REQUIRED", "Confirm the selected project before uploading knowledge.");
      await withApp(response, app => app.backupRemote(projectId, input.remoteName));
      return;
    }
    if (url.pathname === "/api/remote-restore" && request.method === "POST") {
      const input = z.object({ remoteName: z.string().min(1).max(64), key: z.string().min(1).max(512),
        directory: z.string().min(1).max(4000) }).strict().parse(await readJsonBody(request));
      await withApp(response, app => app.restoreRemote(input.remoteName, input.key, input.directory));
      return;
    }
    if (jobsMatch && (request.method === "GET" || request.method === "POST")) {
      const projectId = decodeSegment(jobsMatch[1]!);
      const app = await ProjectContextApp.create();
      try {
        const project = app.projects.get(projectId);
        if (request.method === "GET") {
          const requestId = jobsMatch[2] ? z.uuid().parse(decodeSegment(jobsMatch[2])) : undefined;
          const job = migrationJobs.get(project.rootPath, requestId);
          return sendJson(response, requestId && !job ? 404 : 200, job ?? (requestId ? { code: "NOT_FOUND", message: "Migration request was not found." } : null));
        }
        if (jobsMatch[2]) throw new ProjectContextError("INVALID_INPUT", "Start migrations at the collection endpoint.");
        const input = z.object({ confirmProjectId: z.string(), kind: z.enum(["upgrade", "compact"]), requestId: z.uuid(), excludeDirectories: z.array(z.string().min(1).max(2000)).default([]) }).strict().parse(await readJsonBody(request));
        if (input.confirmProjectId !== projectId) throw new ProjectContextError("CLEANUP_CONFIRMATION_REQUIRED", "Confirm the selected project before migration.");
        if (!migrationJobs.get(project.rootPath, input.requestId)) app.assertProjectMigrationIdle(projectId);
        const prepared = migrationJobs.prepare(project.rootPath, { ...input, projectId });
        // Finish the short HTTP acknowledgement before any long work starts.
        response.once("finish", prepared.start);
        response.once("close", prepared.start);
        return sendJson(response, 202, prepared.job);
      } finally { app.close(); }
    }

    const mutationMatch = url.pathname.match(/^\/api\/projects\/([^/]+)(?:\/(index|watch|cleanup|ignore|optimize-index|compact-index|maintenance|unregister-missing))?$/);
    if (mutationMatch && !["GET", "HEAD"].includes(request.method ?? "")) {
      const app = await ProjectContextApp.create();
      try { migrationJobs.assertIdle(app.projects.get(decodeSegment(mutationMatch[1]!)).rootPath); }
      finally { app.close(); }
    }

    if (request.method === "GET" && url.pathname === "/api/bootstrap") {
      const lightweight = url.searchParams.get("view") === "tasks";
      await withApp(response, async (app) => {
        if (!lightweight) await app.reconcileMovedProjects();
        return {
          projects: app.projects.list(true),
          ...(lightweight ? {} : { memories: app.allUserMemories() }),
        };
      }, !lightweight);
      return;
    }
    const projectMatch = url.pathname.match(/^\/api\/projects\/([^/]+)$/);
    if (request.method === "PUT" && projectMatch) {
      const projectId = decodeSegment(projectMatch[1]!);
      const input = projectUpdateInputSchema.parse(await readJsonBody(request));
      await withApp(response, async (app) => {
        const current = app.projects.get(projectId);
        if (current.rootPath !== input.rootPath) await app.relocateProject(projectId, input.rootPath);
        return app.updateProject(projectId, input.name);
      });
      return;
    }
    const unregisterMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/unregister-missing$/);
    if (request.method === "POST" && unregisterMatch) {
      const projectId = decodeSegment(unregisterMatch[1]!);
      const input = z.object({ confirmProjectId: z.string().min(1) }).strict().parse(await readJsonBody(request));
      await withApp(response, (app) => app.unregisterMissingProject(projectId, input.confirmProjectId));
      return;
    }
    const portraitMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/portrait$/);
    if (request.method === "GET" && portraitMatch) {
      const projectId = decodeURIComponent(portraitMatch[1]!);
      await withApp(response, (app) => app.portrait(projectId));
      return;
    }
    const indexLogsMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/index-logs$/);
    if (request.method === "GET" && indexLogsMatch) {
      const projectId = decodeSegment(indexLogsMatch[1]!);
      const options = {
        limit: z.coerce.number().int().min(1).max(100).parse(url.searchParams.get("limit") ?? "20"),
        offset: z.coerce.number().int().min(0).max(1_000_000).parse(url.searchParams.get("offset") ?? "0"),
        status: z.enum(["all", "completed", "failed", "running"]).parse(url.searchParams.get("status") ?? "all"),
      };
      await withApp(response, (app) => app.indexLogs(projectId, options));
      return;
    }
    const storageMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/(storage|cleanup|maintenance)$/);
    if (storageMatch) {
      const projectId = decodeSegment(storageMatch[1]!);
      const action = storageMatch[2]!;
      if (request.method === "GET" && action === "storage") {
        await withApp(response, (app) => app.storageUsage(projectId));
        return;
      }
      if (request.method === "POST" && action === "cleanup") {
        const input = cleanupInputSchema.parse(await readJsonBody(request));
        if (!input.dryRun && input.confirmProjectId !== projectId) {
          throw new ProjectContextError("CLEANUP_CONFIRMATION_REQUIRED", "Confirm the selected project before executing cleanup.");
        }
        await withApp(response, (app) => app.cleanupProject(projectId, input));
        return;
      }
      if (request.method === "GET" && action === "maintenance") {
        await withApp(response, (app) => app.maintenanceSettings(projectId));
        return;
      }
      if (request.method === "PUT" && action === "maintenance") {
        const input = maintenanceInputSchema.parse(await readJsonBody(request));
        await withApp(response, (app) => app.setMaintenanceSettings(projectId, input));
        return;
      }
    }
    const rankingMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/search-ranking$/);
    if (rankingMatch) {
      const projectId = decodeSegment(rankingMatch[1]!);
      if (request.method === "GET") {
        await withApp(response, (app) => app.searchRanking(projectId));
        return;
      }
      if (request.method === "PUT") {
        const input = searchRankingInputSchema.parse(await readJsonBody(request));
        await withApp(response, (app) => app.setSearchRanking(projectId, input));
        return;
      }
    }
    const projectIgnoreMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/ignore$/);
    if (projectIgnoreMatch) {
      const projectId = decodeSegment(projectIgnoreMatch[1]!);
      if (request.method === "GET") {
        await withApp(response, (app) => app.readProjectIgnore(projectId));
        return;
      }
      if (request.method === "PUT") {
        const input = projectIgnoreInputSchema.parse(await readJsonBody(request));
        await withApp(response, (app) => app.writeProjectIgnore(projectId, input.content));
        return;
      }
    }
    const projectIgnorePreviewMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/ignore\/preview$/);
    if (request.method === "POST" && projectIgnorePreviewMatch) {
      const projectId = decodeSegment(projectIgnorePreviewMatch[1]!);
      const input = projectIgnoreInputSchema.parse(await readJsonBody(request));
      await withApp(response, (app) => app.previewProjectIgnore(projectId, input.content));
      return;
    }
    const projectActionMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/(index|watch)$/);
    if (projectActionMatch) {
      const projectId = decodeSegment(projectActionMatch[1]!);
      const action = projectActionMatch[2]!;
      if (request.method === "POST" && action === "index") {
        await withApp(response, (app) => app.index(projectId));
        return;
      }
      if (request.method === "POST" && action === "watch") {
        const input = z.object({ debounceMs: z.number().int().min(100).max(60_000).default(DEFAULT_WATCH_DEBOUNCE_MS) })
          .strict().parse(await readJsonBody(request));
        await withApp(response, (app) => app.watchStart(projectId, input.debounceMs, false));
        return;
      }
      if (request.method === "DELETE" && action === "watch") {
        await withApp(response, (app) => app.watchStop(projectId));
        return;
      }
    }
    const optimizeIndexMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/optimize-index$/);
    const migrationSpaceMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/migration-space$/);
    const migrationConnectionsMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/migration-connections$/);
    if (request.method === "GET" && migrationConnectionsMatch) {
      const projectId = decodeSegment(migrationConnectionsMatch[1]!);
      await withApp(response, (app) => app.projects.connectionOccupancy(projectId), false);
      return;
    }
    if (request.method === "GET" && migrationSpaceMatch) {
      const projectId = decodeSegment(migrationSpaceMatch[1]!);
      const mode = z.enum(["upgrade", "compact"]).parse(url.searchParams.get("mode") ?? "upgrade");
      await withApp(response, (app) => app.migrationSpaceCheck(projectId, mode));
      return;
    }
    const compactIndexMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/compact-index$/);
    if (request.method === "POST" && compactIndexMatch) {
      const projectId = decodeSegment(compactIndexMatch[1]!);
      const input = z.object({ confirmProjectId: z.string().min(1) }).strict().parse(await readJsonBody(request));
      if (input.confirmProjectId !== projectId) throw new ProjectContextError("CLEANUP_CONFIRMATION_REQUIRED", "Confirm the selected project before compaction.");
      await withApp(response, (app) => app.compactProjectIndex(projectId));
      return;
    }
    if (request.method === "GET" && optimizeIndexMatch) {
      const projectId = decodeSegment(optimizeIndexMatch[1]!);
      sendJson(response, 200, await indexPreviews.run(projectId));
      return;
    }
    if (request.method === "POST" && optimizeIndexMatch) {
      const projectId = decodeSegment(optimizeIndexMatch[1]!);
      const input = z.object({ confirmProjectId: z.string().min(1), excludeDirectories: z.array(z.string().min(1).max(2000)).default([]) }).strict().parse(await readJsonBody(request));
      if (input.confirmProjectId !== projectId) throw new ProjectContextError("CLEANUP_CONFIRMATION_REQUIRED", "Confirm the selected project before migration.");
      await withApp(response, (app) => app.optimizeProjectIndex(projectId, input.excludeDirectories));
      return;
    }
    const projectMemoryMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/memories\/([^/]+)\/status$/);
    if (request.method === "PATCH" && projectMemoryMatch) {
      const projectId = decodeSegment(projectMemoryMatch[1]!);
      const memoryId = decodeSegment(projectMemoryMatch[2]!);
      const input = z.object({ status: z.literal("deleted") }).strict().parse(await readJsonBody(request));
      await withApp(response, (app) => {
        const current = app.memory(projectId, memoryId);
        if (current.status !== "stale" && current.status !== "conflicted") {
          throw new ProjectContextError("PROJECT_MEMORY_DELETE_BLOCKED", "Only stale or conflicted memories can be deleted here.");
        }
        return app.setMemoryStatus(projectId, memoryId, input.status);
      });
      return;
    }
    const candidateActionMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/candidates\/([^/]+)\/(accept|reject)$/);
    if (request.method === "POST" && candidateActionMatch) {
      const projectId = decodeSegment(candidateActionMatch[1]!);
      const candidateId = decodeSegment(candidateActionMatch[2]!);
      const action = candidateActionMatch[3]!;
      const review = action === "accept" ? candidateReviewSchema.parse(await readJsonBody(request)) : undefined;
      await withApp(response, (app) => action === "accept"
        ? app.acceptCandidate(projectId, candidateId, review)
        : app.rejectCandidate(projectId, candidateId));
      return;
    }
    const sessionsMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/local-sessions$/);
    if (request.method === "GET" && sessionsMatch) {
      const projectId = decodeSegment(sessionsMatch[1]!);
      const connectionOnly = url.searchParams.get("view") === "connection";
      await withApp(response, app => {
        const root = activeExecutionRoot(app, projectId);
        return connectionOnly ? localExecutionConnectionStatus() : listLocalExecutionSessions(root);
      }, false);
      return;
    }
    const previewMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/local-sessions\/([^/]+)\/(preview|status)$/);
    if (request.method === "GET" && previewMatch) {
      const projectId = decodeSegment(previewMatch[1]!);
      const sessionId = localSessionIdSchema.parse(decodeSegment(previewMatch[2]!));
      if (previewMatch[3] === "status") {
        await withApp(response, app => readLocalExecutionSessionStatus(app.projects.get(projectId).rootPath, sessionId), false);
        return;
      }
      const cursor = z.string().min(1).max(2048).optional().parse(url.searchParams.get("cursor") ?? undefined);
      await withApp(response, app => readLocalExecutionSessionPreview(
        app.projects.get(projectId).rootPath, sessionId, cursor,
      ), false);
      return;
    }
    const dispatchMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/tasks\/(?:dispatch|([^/]+)\/(instructions|session))$/);
    if (request.method === "POST" && dispatchMatch) {
      const projectId = decodeSegment(dispatchMatch[1]!);
      const taskId = dispatchMatch[2] ? decodeSegment(dispatchMatch[2]) : undefined;
      const body = await readJsonBody(request);
      if (dispatchMatch[3] === "session" && taskId) {
        const input = sessionBindingSchema.parse(body);
        await withApp(response, async app => {
          if ("sessionUrl" in input) return app.setTaskSessionUrl(projectId, taskId, input.sessionUrl, input.expectedRevision);
          const root = activeExecutionRoot(app, projectId);
          const current = app.taskDetail(projectId, taskId).localExecution;
          if (current?.mode === input.localExecution.mode &&
            (input.localExecution.mode === "new" || current.sessionId === input.localExecution.sessionId)) {
            return { localExecution: current };
          }
          if (input.localExecution.mode === "existing") await validateLocalExecutionSession(root, input.localExecution.sessionId);
          return app.setTaskLocalExecution(projectId, taskId, input.localExecution, input.expectedRevision);
        }, false);
      } else if (taskId) {
        const input = webInstructionSchema.parse(body);
        await withApp(response, app => app.dispatchTask(projectId, { ...input, taskId }), false);
      } else {
        const input = webDispatchSchema.parse(body);
        await withApp(response, async app => {
          if (input.localExecution?.mode === "existing") {
            const root = activeExecutionRoot(app, projectId);
            const receipt = app.findDispatchedTask(projectId, input);
            if (receipt) return receipt;
            await validateLocalExecutionSession(root, input.localExecution.sessionId);
          }
          return app.dispatchTask(projectId, input);
        }, false);
      }
      notifySessionExecutor(projectId);
      return;
    }
    if (request.method === "GET" && url.pathname === "/api/tasks") {
      const input = taskQuerySchema.parse({
        projectId: url.searchParams.get("projectId") ?? undefined,
        status: url.searchParams.get("status") ?? undefined,
        stage: url.searchParams.get('stage') || undefined,
        q: url.searchParams.get("q") ?? undefined,
        sort: url.searchParams.get("sort") ?? undefined,
        limit: url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : undefined,
        offset: url.searchParams.has("offset") ? Number(url.searchParams.get("offset")) : undefined,
        includeArchived: z.enum(["true", "false"]).parse(url.searchParams.get("includeArchived") ?? "false") === "true",
      });
      const summary = url.searchParams.get("view") === "summary";
      await withApp(response, (app) => summary ? app.queryTaskSummaries(input) : app.queryTasks(input), false);
      return;
    }
    const taskReadMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/tasks\/([^/]+)(\/history)?$/);
    if (request.method === "GET" && taskReadMatch) {
      const projectId = decodeSegment(taskReadMatch[1]!);
      const taskId = decodeSegment(taskReadMatch[2]!);
      const options = {
        limit: z.coerce.number().int().min(1).max(100).parse(url.searchParams.get("limit") ?? "20"),
        offset: z.coerce.number().int().min(0).max(100_000).parse(url.searchParams.get("offset") ?? "0"),
      };
      await withApp(response, (app) => taskReadMatch[3] ? app.taskHistory(projectId, taskId, options) : app.taskDetail(projectId, taskId), false);
      return;
    }
    const taskActionMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/tasks\/([^/]+)\/(complete|cancel|reopen|workflow)$/);
    if (request.method === "POST" && taskActionMatch) {
      const projectId = decodeSegment(taskActionMatch[1]!);
      const taskId = decodeSegment(taskActionMatch[2]!);
      const action = taskActionMatch[3]!;
      if (action === 'workflow') {
        const input = taskWorkflowSchema.extend({ expectedUpdatedAt:z.string().min(1), expectedRevision:z.number().int().min(0), next:z.array(z.string().trim().min(1).max(4000)).max(100).optional(), blockers:z.array(z.string().trim().min(1).max(4000)).max(100).optional() }).parse(await readJsonBody(request));
        await withApp(response, app => {
          const task=app.task(projectId,taskId);
          if(task.updatedAt!==input.expectedUpdatedAt) throw new ProjectContextError('TASK_UPDATE_CONFLICT','任务已更新，请刷新后再保存。');
          const {expectedUpdatedAt:_,expectedRevision,...workflow}=input;
          return app.checkpoint(projectId,taskId,workflow,{source:'web',expectedUpdatedAt:input.expectedUpdatedAt,expectedRevision});
        });
        return;
      }
      if (action === 'reopen') {
        const input=z.object({reason:z.string().trim().min(1).max(2000),requestId:z.string().min(1).max(128).regex(/^[a-zA-Z0-9_.:/-]+$/),expectedRevision:z.number().int().min(0)}).strict().parse(await readJsonBody(request));
        await withApp(response,app=>app.reopenTask(projectId,taskId,input.reason,{source:'web',requestId:input.requestId,expectedRevision:input.expectedRevision}));
        return;
      }
      const input=z.object({expectedRevision:z.number().int().min(0).optional()}).strict().parse(await readJsonBody(request, true));
      const options={source:'web',...(input.expectedRevision !== undefined ? {expectedRevision:input.expectedRevision} : {})};
      await withApp(response, (app) => action === "complete"
        ? app.completeTask(projectId, taskId, undefined, options)
        : app.cancelTask(projectId, taskId, options));
      return;
    }
    const knowledgeMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/memory-knowledge(?:\/([^/]+)\/review)?$/);
    if (knowledgeMatch) {
      const projectId = decodeSegment(knowledgeMatch[1]!);
      if (request.method === "GET" && !knowledgeMatch[2]) {
        const input = z.object({
          status: z.enum(["all", "pending", "accepted", "rejected", "superseded", "stale"]),
          query: z.string().max(200), memoryId: z.string().min(1).max(200).optional(),
          limit: z.coerce.number().int().min(1).max(100), offset: z.coerce.number().int().min(0).max(1_000_000),
        }).parse({ status: url.searchParams.get("status") ?? "all", query: url.searchParams.get("query") ?? "",
          memoryId: url.searchParams.get("memoryId") ?? undefined,
          limit: url.searchParams.get("limit") ?? "20", offset: url.searchParams.get("offset") ?? "0" });
        await withApp(response, (app) => app.memoryKnowledge(projectId, input));
        return;
      }
      if (request.method === "POST") {
        if (knowledgeMatch[2]) {
          const input = z.object({ action: z.enum(["accept", "reject"]), expectedVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) }).strict().parse(await readJsonBody(request));
          await withApp(response, (app) => app.reviewKnowledge(projectId, { id: decodeSegment(knowledgeMatch[2]!), ...input }));
        } else {
          const input = z.object({ memoryId: z.string().min(1).max(200), document: knowledgeDocumentSchema,
            expectedMemoryHash: z.string().regex(/^[a-f0-9]{64}$/u).optional() }).strict().parse(await readJsonBody(request));
          await withApp(response, (app) => app.proposeKnowledge(projectId, input.memoryId, input.document, input.expectedMemoryHash));
        }
        return;
      }
    }
    const memoryGraphMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/memory-graph(?:\/nodes\/([^/]+))?$/);
    if (request.method === "GET" && memoryGraphMatch) {
      const projectId = decodeSegment(memoryGraphMatch[1]!);
      const includeInactive = z.enum(["true", "false"]).parse(url.searchParams.get("includeInactive") ?? "false") === "true";
      const includeSummaries = z.enum(["true", "false"]).parse(url.searchParams.get("includeSummaries") ?? "false") === "true";
      if (memoryGraphMatch[2]) {
        const nodeId = memoryGraphNodeIdSchema.parse(decodeSegment(memoryGraphMatch[2]));
        await withApp(response, (app) => app.memoryGraphNode(projectId, nodeId, { includeInactive, includeSummaries }));
      } else {
        const relations = url.searchParams.getAll("relation");
        const input = memoryGraphInputSchema.parse({
          view: url.searchParams.get("view") ?? "knowledge",
          includeSummaries,
          ...(url.searchParams.has("query") ? { query: url.searchParams.get("query") } : {}),
          ...(url.searchParams.has("node") ? { nodeId: url.searchParams.get("node") } : {}),
          depth: Number(url.searchParams.get("depth") ?? "1"),
          limit: Number(url.searchParams.get("limit") ?? "24"),
          includeInactive,
          ...(relations.length ? { relationTypes: relations.length === 1 && relations[0] === "none" ? [] : relations } : {}),
        });
        await withApp(response, (app) => app.memoryGraph(projectId, input));
      }
      return;
    }
    const graphMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/graph$/);
    if (request.method === "GET" && graphMatch) {
      const projectId = decodeSegment(graphMatch[1]!);
      const input = graphOptions(url, 80, 120);
      await withApp(response, (app) => app.graphOverview(projectId, input));
      return;
    }
    const graphNeighborsMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/graph\/neighbors$/);
    if (request.method === "GET" && graphNeighborsMatch) {
      const projectId = decodeSegment(graphNeighborsMatch[1]!);
      const nodeId = graphNodeIdSchema.parse(url.searchParams.get("node") ?? "");
      const input = {
        ...graphOptions(url, 100, 150),
        depth: z.coerce.number().int().min(1).max(2).parse(url.searchParams.get("depth") ?? "1"),
      };
      await withApp(response, (app) => app.graphNeighbors(projectId, nodeId, input));
      return;
    }
    const graphSearchMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/graph\/search$/);
    if (request.method === "GET" && graphSearchMatch) {
      const projectId = decodeSegment(graphSearchMatch[1]!);
      const query = z.string().trim().min(1).max(120).parse(url.searchParams.get("q") ?? "");
      const limit = z.coerce.number().int().min(1).max(30).parse(url.searchParams.get("limit") ?? "20");
      await withApp(response, (app) => app.graphSearch(projectId, query, limit));
      return;
    }
    const graphNodeMatch = url.pathname.match(/^\/api\/projects\/([^/]+)\/graph\/nodes\/([^/]+)$/);
    if (request.method === "GET" && graphNodeMatch) {
      const projectId = decodeSegment(graphNodeMatch[1]!);
      const nodeId = graphNodeIdSchema.parse(decodeSegment(graphNodeMatch[2]!));
      await withApp(response, (app) => app.graphNode(projectId, nodeId));
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/memories") {
      const input = ruleInputSchema.parse(await readJsonBody(request));
      await withApp(response, (app) => app.rememberUser(ruleMemoryInput(input)));
      return;
    }
    const updateMatch = url.pathname.match(/^\/api\/memories\/([^/]+)$/);
    if (request.method === "PUT" && updateMatch) {
      const memoryId = decodeURIComponent(updateMatch[1]!);
      const input = ruleInputSchema.parse(await readJsonBody(request));
      await withApp(response, (app) => {
        const current = app.userMemory(memoryId);
        if (current.status !== "active") {
          throw new ProjectContextError("USER_MEMORY_NOT_ACTIVE", "Only active rules can be versioned. Reactivate it first.");
        }
        return app.rememberUser(ruleMemoryInput(input, memoryId));
      });
      return;
    }
    const statusMatch = url.pathname.match(/^\/api\/memories\/([^/]+)\/status$/);
    if (request.method === "PATCH" && statusMatch) {
      const memoryId = decodeURIComponent(statusMatch[1]!);
      const input = z.object({ status: z.enum(["active", "deleted"]) }).strict().parse(await readJsonBody(request));
      await withApp(response, (app) => {
        const current = app.userMemory(memoryId);
        if (input.status === "active" && current.status !== "deleted") {
          throw new ProjectContextError("USER_MEMORY_REACTIVATION_BLOCKED", "Only a deleted rule can be reactivated.");
        }
        if (input.status === "deleted" && current.status !== "active") {
          throw new ProjectContextError("USER_MEMORY_DELETE_BLOCKED", "Only an active rule can be deleted.");
        }
        return app.setUserMemoryStatus(memoryId, input.status);
      });
      return;
    }
    if (request.method === "POST" && url.pathname === "/api/context-preview") {
      const input = contextInputSchema.parse(await readJsonBody(request));
      await withApp(response, (app) => app.context(input.projectId, input.task, input.budgetTokens));
      return;
    }
    sendJson(response, 404, { code: "NOT_FOUND", message: "Unknown local UI endpoint." });
  } catch (error) {
    const status = error instanceof z.ZodError ? 400
      : error instanceof ProjectContextError ? projectErrorStatus(error.code)
      : 500;
    sendJson(response, status, errorBody(error));
  }
}

function activeExecutionRoot(app: ProjectContextApp, projectId: string) {
  const project = app.projects.get(projectId);
  if (project.archivedAt) throw new ProjectContextError("PROJECT_ARCHIVED", "请先恢复项目，再选择执行环境。");
  return project.rootPath;
}

async function withApp(
  response: ServerResponse,
  callback: (app: ProjectContextApp) => unknown | Promise<unknown>,
  initializeProjects = true,
): Promise<void> {
  const app = await ProjectContextApp.create({ initializeProjects });
  try {
    sendJson(response, 200, await callback(app));
  } finally {
    app.close();
  }
}

function validHost(request: IncomingMessage, expectedOrigin: string): boolean {
  return request.headers.host === new URL(expectedOrigin).host;
}

function validApiOrigin(request: IncomingMessage, expectedOrigin: string): boolean {
  const origin = request.headers.origin;
  const originAllowed = request.method === "GET" ? (!origin || origin === expectedOrigin) : origin === expectedOrigin;
  return originAllowed && request.headers["x-project-context-ui"] === "1";
}

function authenticated(request: IncomingMessage, sessionToken: string, cookieName: string): boolean {
  const cookies = Object.fromEntries((request.headers.cookie ?? "").split(";").flatMap((part) => {
    const index = part.indexOf("=");
    return index < 0 ? [] : [[part.slice(0, index).trim(), part.slice(index + 1).trim()]];
  }));
  return safeEqual(cookies[cookieName] ?? "", sessionToken);
}

async function readJsonBody(request: IncomingMessage, allowEmpty = false): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw new ProjectContextError("REQUEST_TOO_LARGE", "Request body exceeds 64 KiB.");
    chunks.push(buffer);
  }
  try {
    if (allowEmpty && size === 0) return {};
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    return parsed as Record<string, unknown>;
  } catch {
    throw new ProjectContextError("INVALID_JSON", "Request body must be a JSON object.");
  }
}

function sendAsset(response: ServerResponse, contentType: string, content: string): void {
  response.setHeader("Content-Type", contentType);
  response.setHeader("Cache-Control", "no-store");
  response.writeHead(200);
  response.end(content);
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  if (response.headersSent) return;
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.setHeader("Cache-Control", "no-store");
  response.writeHead(status);
  response.end(JSON.stringify(value));
}

function setSecurityHeaders(response: ServerResponse): void {
  response.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
  response.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("X-Frame-Options", "DENY");
}

function safeEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

function graphOptions(url: URL, defaultLimit: number, maximumLimit: number) {
  const relationTypes = url.searchParams.getAll("relation").map((value) => graphRelationSchema.parse(value));
  return {
    limit: z.coerce.number().int().min(10).max(maximumLimit).parse(url.searchParams.get("limit") ?? String(defaultLimit)),
    ...(relationTypes.length ? { relationTypes } : {}),
  };
}

function decodeSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new ProjectContextError("INVALID_INPUT", "URL path contains invalid encoding.");
  }
}

function projectErrorStatus(code: string): number {
  if (code === "TEAM_UNAUTHENTICATED" || code === "TEAM_UI_NOT_CONFIGURED") return 401;
  if (code === "TEAM_FORBIDDEN" || code === "TEAM_SCOPE_FORBIDDEN") return 403;
  if (code === "TEAM_VERSION_CONFLICT" || code === "TASK_REQUEST_CONFLICT" || code === "TEAM_CONNECTION_CHANGED"
    || code === "KNOWLEDGE_VERSION_CONFLICT" || code === "KNOWLEDGE_STALE" || code === "KNOWLEDGE_REVIEW_STATE") return 409;
  if (code === "LOCAL_CODEX_OFFLINE" || code === "WORKBENCH_UNAVAILABLE" || code === "INDEX_PREVIEW_BUSY" || code === "INDEX_PREVIEW_CLOSED") return 503;
  if (code.startsWith("INDEX_PREVIEW_")) return 500;
  if (code.includes("NOT_FOUND")) return 404;
  if (code.includes("NOT_AUTHORIZED") || code.includes("NOT_ALLOWED")) return 403;
  if (code === "REQUEST_TOO_LARGE") return 413;
  return 400;
}

function errorBody(error: unknown): Record<string, unknown> {
  if (error instanceof z.ZodError) {
    return { code: "INVALID_INPUT", message: "Request fields are invalid.", details: error.issues };
  }
  if (error instanceof ProjectContextError) {
    return { code: error.code, message: error.message, details: error.details ?? null };
  }
  return { code: "INTERNAL_ERROR", message: errorMessage(error) };
}

function openBrowser(url: string): void {
  const command = process.platform === "win32" ? "rundll32"
    : process.platform === "darwin" ? "open"
    : "xdg-open";
  const args = process.platform === "win32" ? ["url.dll,FileProtocolHandler", url] : [url];
  const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
  child.unref();
}

function ruleMemoryInput(input: z.infer<typeof ruleInputSchema>, supersedesId?: string) {
  return {
    type: input.type,
    title: input.title,
    content: input.content,
    scopeLevel: input.scopeLevel,
    sourceKind: "user" as const,
    ...(input.reason ? { reason: input.reason } : {}),
    ...(input.projectId ? { projectId: input.projectId } : {}),
    ...(input.scopeRef ? { scopeRef: input.scopeRef } : {}),
    ...(supersedesId ? { supersedesId } : {}),
  };
}
