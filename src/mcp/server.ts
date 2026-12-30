#!/usr/bin/env node
import { eventIdSchema } from '../memory/event-receipts.js';
import { indexWithRevisionCheck } from '../indexing/revision-check.js';
import { measureCall, trackContextFiles } from "../monitor/capture.js";
import { markStage, recordOpenedProject } from '../monitor/trace.js';
import { sessionWindow } from '../context/session-window.js';
import { WindowWatch, readRecovery } from '../context/window-watch.js';
import { compactContext, intents } from '../context/compact-context.js';
import { FileReuse } from '../context/file-reuse.js';
import { summarizeVerification } from '../tasks/task-verification.js';
import { withTaskActivity } from '../tasks/task-activity.js';
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import * as z from "zod/v4";
import { pathToFileURL } from "node:url";
import { ProjectContextApp, stopAllProjectWatches } from "../core/app.js";
import { executorHealth, signalExecutor } from '../runtime/health.js';
import { loadGlobalConfig } from "../config/paths.js";
import { ProjectContextError, errorMessage } from "../shared/errors.js";
import { memoryStatusSchema, memoryTypeSchema } from "../memory/memory-service.js";
import { candidateReviewSchema } from "../memory/candidate-service.js";
import { PACKAGE_VERSION } from "../shared/version.js";
import { userMemoryScopeSchema, userMemorySourceKindSchema } from "../memory/user-memory-service.js";
import { DEFAULT_WATCH_DEBOUNCE_MS } from "../indexing/watch-service.js";
import { DEFAULT_CONTEXT_BUDGET_TOKENS, estimateTokens } from "../context/context-service.js";
import { partialFiles, partialHits, partialWarning, retrievalReady } from '../context/retrieval-readiness.js';
import { briefCleanupResult, maintenancePolicySchema, retentionDaysSchema } from "../maintenance/storage-maintenance.js";
import { withBriefProtection } from "../indexing/content-protection.js";
import { taskQuerySchema } from "../tasks/task-query.js";
import {discoverProjects,discoverSchema} from '../projects/project-discover.js';
import { claimTaskInstructionSchema, resolveTaskInstructionSchema, dispatchTaskSchema } from "../tasks/task-dispatch.js";
import {planShape,reconcilePlan,readPlan} from '../tasks/task-plan.js';
import { deliveriesSchema, expectedDeliveriesSchema } from '../tasks/delivery-evidence.js';
import { taskWorkflowShape } from '../tasks/task-workflow.js';
import { SYNC_TABLES } from "../storage/sync/event-store.js";
import { searchWithEmbeddings, semanticCodeHits } from "../search/embeddings.js";
import { lspDefinition } from "../lsp/bridge.js";
import { memoryGraphInputShape, memoryGraphNodeIdSchema } from "../memory/graph-input.js";
import { knowledgeDocumentSchema } from "../memory/knowledge-schema.js";
import { isOutdatedProcessError, reportStoppedServers } from "../shared/process-freshness.js";

const checkpointSchema = {
  ...taskWorkflowShape,
  summary: z.string().optional(),
  completed: z.array(z.string()).optional(),
  next: z.array(z.string()).optional(),
  changedFiles: z.array(z.string()).optional(),
  expectedDeliveries: expectedDeliveriesSchema.optional().describe('Register native delivery requirements before work. Only add requirements during a turn.'),
  deliveries: deliveriesSchema.optional().describe('Native deliveries. Use project-relative paths and full Git HEAD. Attach launchCommand or push when required, with passing verification records.'),
  verification: z.array(z.object({
    command: z.string(),
    status: z.string(),
    summary: z.string().optional(),
  })).optional(),
  blockers: z.array(z.string()).optional(),
  risks: z.array(z.string()).optional(),
};
const outputSchema = { result: z.unknown() };

const MAX_TEXT_CONTENT_CHARS = 2_000;

const developmentTools = new Set([
  "storage_status", "project_open", "project_list", "project_health", "project_doctor", "project_index",
  "project_context", "project_find_files", "project_search", "project_definition",
  "memory_remember", "memory_list", "memory_candidates", "memory_candidate_accept", "memory_candidate_reject",
  "task_start", "task_checkpoint", "task_query", "task_history", "task_instruction", "task_reopen", "task_complete", "task_cancel",
]);

const dailyTools = new Set([...developmentTools].filter(name => ![
  'project_list','project_health','project_index','project_definition','memory_list','task_instruction','task_reopen',
].includes(name)));

export function createMcpServer({ legacyTools = false, development = false, daily = false }: { legacyTools?: boolean; development?: boolean; daily?: boolean } = {}): McpServer {
  if ([legacyTools,development,daily].filter(Boolean).length > 1) throw new Error('Choose one of --daily-tools, --development-tools or --legacy-tools.');
  const allowedTools = daily ? dailyTools : development ? developmentTools : undefined;
  const recent = new Map<string, number>();
  const fileReuse = new FileReuse();
  const pendingFinds = new Map<string, Promise<ReturnType<ProjectContextApp["findFiles"]>>>();
  let writesInProgress = 0;
  const server = new McpServer({ name: "project-context-mcp", version: PACKAGE_VERSION }, {
    instructions: "Start with storage_status and project_open mode=auto once per repository connection. Reuse the project ID. " +
      "For non-trivial work resume the existing task or call task_start before the first project_context. Pass taskId on each retrieval. Simple questions need no task. " +
      "Use project_context format=compact without a fixed budget. Follow next and check warnings. Never slice serialized JSON. " +
      "Read ranked files first. Batch independent reads at line and relevant alsoLines, merging nearby ranges. Reuse unchanged excerpts. Use project_find_files for missing paths and project_search for targeted excerpts. Avoid repeating a complete query without changes. Verify Git state before releases. " +
      "Use task_query to resume existing work. Review memory candidates individually before accepting.",
  });
  const retrievalTask = z.string().regex(/^task_[a-f0-9]{32}$/).optional()
    .describe('Include from the first retrieval for task feedback. Optional, local metrics only. Does not change search results.');
  const windows = new WindowWatch();
  const register: McpServer["registerTool"] = (name, config, handler) => {
    const measured = (...args: unknown[]) => {
      let input = args[0];
      const metadata = isRecord(args[1]) ? args[1]._meta : undefined;
      if (server.server.getClientVersion()?.name === 'codex-mcp-client' && isRecord(metadata)
          && isRecord(input) && !input.taskId && typeof input.projectId === 'string'
          && ['project_context','project_search','project_search_enhanced','project_find_files'].includes(name)) {
        const taskId = windows.taskFor(metadata.threadId,input.projectId);
        if (taskId) input = {...input,taskId};
      }
      return measureCall(name, input, async () => {
        if (config.annotations?.readOnlyHint) return Reflect.apply(handler, undefined, args);
        // A write may change the index independently of the file watcher.
        pendingFinds.clear();
        writesInProgress++;
        try {
          const response = await Reflect.apply(handler, undefined, args);
          if(name==='task_instruction'&&!response.isError&&isRecord(input)&&typeof input.projectId==='string'&&
              ['route','dispatch','append','resume','cancel','pause'].includes(String(input.action))){
            const id=input.projectId;
            await loadGlobalConfig().then(c=>signalExecutor(c.storageRoot,id)).catch(()=>{});
          }
          if (server.server.getClientVersion()?.name === 'codex-mcp-client' &&
              /^task_(start|checkpoint|reopen|complete|cancel)$/.test(name) && !response.isError &&
              isRecord(args[0]) && typeof args[0].projectId === 'string') {
            const projectId = args[0].projectId;
            const task = response.structuredContent?.result;
            const meta = isRecord(args[1]) ? args[1]._meta : undefined;
            if (isRecord(task) && typeof task.id === 'string' && isRecord(task.checkpoint)) {
              if (task.status !== 'in_progress' || !['executing','acceptance'].includes(String(task.checkpoint.stage))) {
                windows.unbind(projectId,task.id);
              } else if (isRecord(meta)) {
                try {
                  windows.bind(meta.threadId,projectId,task.id,(await loadGlobalConfig()).storageRoot,
                    typeof task.updatedAt === 'string' ? task.updatedAt : undefined);
                } catch { /* An optional watch cannot invalidate a committed task write. */ }
              }
            }
          }
          return response;
        }
        finally { writesInProgress--; }
      });
    };
    const tool = server.registerTool(name, config, measured as typeof handler);
    if (allowedTools && !allowedTools.has(name)) tool.remove();
    return tool;
  };
  register("project_search_enhanced", {
    description:"Hybrid search of active memories and optionally indexed code with a configured embedding plugin. Code requires a local plugin. Remote memory plugins may receive the query. Falls back to lexical search.",outputSchema,
    inputSchema:{projectId:z.string(),taskId:retrievalTask,query:z.string().max(8000),limit:z.number().int().min(1).max(100).default(20)},
    annotations: { readOnlyHint: true, idempotentHint: true },
  },({projectId,query,limit})=>withApp(async app=>{
    if (await retrievalReady(app,projectId) === undefined) {
      return {hits:await partialHits(app,projectId,query,limit),mode:'live',warning:partialWarning};
    }
    const result = await searchWithEmbeddings(app,projectId,query,limit);
    markStage('search');
    return result;
  }));
  register("project_definition", {
    description:"Use a CLI-configured trusted local LSP server to find definitions within indexed project files. Coordinates are zero-based UTF-16.",outputSchema,
    inputSchema:{projectId:z.string(),path:z.string().min(1).max(2000),line:z.number().int().min(0),character:z.number().int().min(0)},
  },({projectId,path,line,character})=>withApp(async app=>{
    if (await retrievalReady(app,projectId) === undefined) throw new Error('Indexing. Retry definition lookup after indexing.');
    return lspDefinition(app,projectId,path,line,character);
  }));

  register('project_build_info', {
    description: 'Report the running package version and supported integration capabilities without opening a project.',
    inputSchema: {}, outputSchema,
    annotations: { readOnlyHint: true, idempotentHint: true },
  }, async () => response({
    name: 'project-context-mcp', version: PACKAGE_VERSION,
    executor: await loadGlobalConfig().then(c=>executorHealth(c.storageRoot),()=>({state:'unconfigured'})),
    capabilities: { codeOnlySearch: true, modelView: true, verifyContent: true, expectedRevision: true,
      memoryLookup: true, idempotentMemoryWrite: true },
  }));

  register("storage_status", {
    description: "Check whether persistent Project Context storage has been configured.",
    outputSchema,
    annotations: { readOnlyHint: true, idempotentHint: true },
  }, async () => {
    try {
      const config = await loadGlobalConfig();
      return response({ configured: true, storageRoot: config.storageRoot });
    } catch (error) {
      if (error instanceof ProjectContextError && error.code === "STORAGE_NOT_CONFIGURED") {
        return response({ configured: false, suggestedCommand: "project-context init" });
      }
      return errorResponse(error);
    }
  });

  register("project_open", {
    description: "Open an existing root or use create with name and stable requestId for a new project under the configured parent. Default auto indexes in the background even on first open. Partial live results have limited coverage. Use fresh to wait for synchronization or verify to check file contents. fast needs a clean baseline for background refresh.",
    outputSchema,
    inputSchema: { root:z.string().min(1).optional(), mode:z.enum(['fresh','auto','fast','verify','create']).default('auto'),
      name:z.string().min(1).max(80).optional(), requestId:z.string().min(1).max(128).optional(), initializeGit:z.boolean().optional() },
    annotations: { idempotentHint: true },
  }, ({ root, mode, name, requestId, initializeGit }, extra) => withApp(async (app) => {
    if(mode==='create' ? root!==undefined || !name || !requestId : !root || name!==undefined || requestId!==undefined || initializeGit!==undefined)
      throw new ProjectContextError('INVALID_PROJECT_OPTIONS','Use root for open, or name and requestId for create');
    const project = mode==='create' ? await app.projects.create(name!,requestId!,initializeGit) : await app.openProject(root!);
    recordOpenedProject(project.id);
    markStage('open');
    try {
      const preparation = await app.prepareProject(project.id, mode==='create'?'auto':mode, {
        signal: extra.signal,
        ...((extra._meta?.progressToken !== undefined) ? {
          onProgress: (progress) => extra.sendNotification({
            method: "notifications/progress",
            params: {
              progressToken: extra._meta!.progressToken!,
              progress: progress.visited,
              message: `${progress.phase}: ${progress.path ?? `${progress.indexed} files indexed`}`,
            },
          }),
        } : {}),
      });
      markStage('ready');
      return { ...project, ...preparation, ...inboxHint(app, project.id) };
    } catch (error) {
      // An outdated process keeps serving reads from the existing index; only indexing pauses.
      if (!isOutdatedProcessError(error)) throw error;
      return { ...project, managedIndex: null, watch: null, warnings: [errorMessage(error)] };
    }
  }));

  register("project_list", {
    description: "List projects already registered in persistent storage.",
    outputSchema,
    inputSchema: { includeArchived: z.boolean().default(false) },
    annotations: { readOnlyHint: true, idempotentHint: true },
  }, ({ includeArchived }) => withApp((app) => app.projects.list(includeArchived)));

  register('project_discover', {
    description:'Rank active projects by request terms in project metadata, tasks, active memories, reviewed aliases and symbols. Returns matching terms and IDs only. Check partial before concluding no match.',
    inputSchema:discoverSchema.shape,outputSchema,annotations:{readOnlyHint:true,idempotentHint:true},
  },input=>withApp(app=>discoverProjects(app.projects.list(false),id=>app.projects.projectDatabase(id,{readonly:true}),input)));

  register("project_update", {
    description: "Update mutable project metadata without changing its root path.",
    outputSchema,
    inputSchema: { projectId: z.string().min(1), name: z.string().min(1) },
    annotations: { idempotentHint: true },
  }, ({ projectId, name }) => withApp((app) => app.updateProject(projectId, name)));

  register("project_archive", {
    description: "Set project archival status while retaining project data. Omit archived to archive; pass false to restore to the active list.",
    outputSchema,
    inputSchema: { projectId: z.string().min(1), archived: z.boolean().default(true) },
    annotations: { idempotentHint: true },
  }, ({ projectId, archived }) => withApp((app) => archived ? app.archiveProject(projectId) : app.unarchiveProject(projectId)));

  if (legacyTools) register("project_unarchive", {
    description: "Return an archived project to the default active project list.",
    outputSchema,
    inputSchema: { projectId: z.string().min(1) },
    annotations: { idempotentHint: true },
  }, ({ projectId }) => withApp((app) => app.unarchiveProject(projectId)));

  register("project_relocate", {
    description: "Update a registered project to an authorized existing root without moving project files.",
    outputSchema,
    inputSchema: { projectId: z.string().min(1), newRoot: z.string().min(1) },
    annotations: { idempotentHint: true, openWorldHint: true },
  }, ({ projectId, newRoot }) => withApp((app) => app.relocateProject(projectId, newRoot)));

  register("project_delete", {
    description: "Preview or permanently purge an archived project with exact-ID confirmation and safety checks.",
    outputSchema,
    inputSchema: {
      projectId: z.string().min(1),
      confirmProjectId: z.string().min(1),
      purge: z.boolean().default(false),
      backupDestination: z.string().optional(),
    },
    annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true },
  }, ({ projectId, confirmProjectId, purge, backupDestination }) => withApp((app) => app.deleteProject(projectId, {
    confirmProjectId,
    purge,
    ...(backupDestination ? { backupDestination } : {}),
  })));

  register("project_restore", {
    description: "Restore a validated project backup into a new root or replace an explicitly confirmed archived project.",
    outputSchema,
    inputSchema: {
      source: z.string().min(1),
      root: z.string().optional(),
      name: z.string().optional(),
      projectId: z.string().optional(),
      confirmProjectId: z.string().optional(),
    },
    annotations: { idempotentHint: false, openWorldHint: true },
  }, (args) => withApp((app) => app.restoreProject({
    source: args.source,
    ...(args.root ? { root: args.root } : {}),
    ...(args.name ? { name: args.name } : {}),
    ...(args.projectId ? { projectId: args.projectId } : {}),
    ...(args.confirmProjectId ? { confirmProjectId: args.confirmProjectId } : {}),
  })));

  register("project_restore_encrypted", {
    description: "Decrypt and restore an authenticated project backup using a passphrase from a named environment variable.",
    outputSchema,
    inputSchema: {
      source: z.string().min(1),
      passphraseEnv: z.string().min(1),
      root: z.string().optional(),
      name: z.string().optional(),
      projectId: z.string().optional(),
      confirmProjectId: z.string().optional(),
    },
    annotations: { idempotentHint: false, openWorldHint: true },
  }, (args) => withApp((app) => app.encryptedRestore({
    source: args.source,
    passphraseEnv: args.passphraseEnv,
    ...(args.root ? { root: args.root } : {}),
    ...(args.name ? { name: args.name } : {}),
    ...(args.projectId ? { projectId: args.projectId } : {}),
    ...(args.confirmProjectId ? { confirmProjectId: args.confirmProjectId } : {}),
  })));

  const watchShape = {
    projectId: z.string().min(1), debounceMs: z.number().int().min(100).max(60_000), initialIndex: z.boolean(),
  };
  register("project_watch", {
    description: "Manage this process's index watchers. list takes no projectId; stop takes projectId; start takes projectId and optional debounceMs and initialIndex.",
    outputSchema, inputSchema: { action: z.enum(["start", "stop", "list"]), projectId: watchShape.projectId.optional(),
      debounceMs: watchShape.debounceMs.optional(), initialIndex: watchShape.initialIndex.optional() },
  }, ({ action, projectId, debounceMs, initialIndex }) => withApp(app => {
    if (action !== "start" && (debounceMs !== undefined || initialIndex !== undefined)) {
      throw new ProjectContextError("INVALID_WATCH_OPTIONS", "debounceMs and initialIndex apply only to start.");
    }
    if (action === "list") {
      if (projectId !== undefined) throw new ProjectContextError("INVALID_WATCH_OPTIONS", "list returns all process watchers; omit projectId.");
      return app.watchList();
    }
    if (!projectId) throw new ProjectContextError("INVALID_WATCH_OPTIONS", "start and stop require projectId.");
    return action === "start" ? app.watchStart(projectId, debounceMs ?? DEFAULT_WATCH_DEBOUNCE_MS, initialIndex ?? true) : app.watchStop(projectId);
  }));

  if (legacyTools) register("project_watch_start", {
    description: "Start a debounced process-lifetime watcher that incrementally indexes changes without accepting candidates.",
    outputSchema,
    inputSchema: {
      projectId: z.string().min(1),
      debounceMs: z.number().int().min(100).max(60_000).default(DEFAULT_WATCH_DEBOUNCE_MS),
      initialIndex: z.boolean().default(true),
    },
    annotations: { idempotentHint: true },
  }, ({ projectId, debounceMs, initialIndex }) => withApp((app) => (
    app.watchStart(projectId, debounceMs, initialIndex)
  )));

  if (legacyTools) register("project_watch_stop", {
    description: "Stop a process-lifetime project watcher.",
    outputSchema,
    inputSchema: { projectId: z.string().min(1) },
    annotations: { idempotentHint: false },
  }, ({ projectId }) => withApp((app) => app.watchStop(projectId)));

  if (legacyTools) register("project_watch_list", {
    description: "List process-lifetime project watchers and their latest index status.",
    outputSchema,
    annotations: { readOnlyHint: true, idempotentHint: true },
  }, () => withApp((app) => app.watchList()));

  register("project_index", {
    description: "Index allowed files. expectedRevision checks a clean Git worktree before and after a content scan, without attesting Git blobs.",
    outputSchema,
    inputSchema: { projectId: z.string().min(1), verifyContent: z.boolean().optional(),
      expectedRevision: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i).optional() },
    annotations: { idempotentHint: true },
  }, ({ projectId, expectedRevision, verifyContent }, extra) => withApp((app) => indexWithRevisionCheck(app, projectId, expectedRevision, {
    ...(verifyContent ? {verifyContent} : {}),
    signal: extra.signal,
    ...((extra._meta?.progressToken !== undefined) ? {
      onProgress: (progress) => extra.sendNotification({
        method: "notifications/progress",
        params: {
          progressToken: extra._meta!.progressToken!,
          progress: progress.visited,
          message: `${progress.phase}: ${progress.path ?? `${progress.indexed} files indexed`}`,
        },
      }),
    } : {}),
  })));

  register("project_find_files", {
    description: "Locate files by task, symbol, path or HTTP method and path. Returns ranked files, field mappings, static API traces and line evidence. Ask about impact for direct dependents. Use project_search for excerpts.",
    outputSchema,
    inputSchema: {
      projectId: z.string().min(1),
      taskId: retrievalTask,
      query: z.string().trim().min(1).max(2048),
      limit: z.number().int().min(1).max(100).default(15),
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  }, ({ projectId, query, limit }) => withApp(async (app) => {
    const watch = await retrievalReady(app,projectId);
    if (watch === undefined) {
      const files = await partialFiles(app,projectId,query,limit);
      return { partial:true, warnings:[partialWarning], files:files.map(file => ({...file,
        ranges:[{startLine:file.line,endLine:file.line}]})) };
    }
    const find = async () => {
      const semantic = await semanticCodeHits(app, projectId, query);
      markStage('semantic');
      const files = app.findFiles(projectId, query, limit, semantic);
      markStage('search');
      return files;
    };
    if (writesInProgress || !watch || watch.lastError || watch.pending || watch.indexing) return find();
    // Every caller flushes pending changes first. Share only overlapping reads of the same generation.
    const key = JSON.stringify([app.storageRoot, projectId, query, limit, watch.rootPath,
      watch.startedAt, watch.lastEventAt, watch.lastIndexAt]);
    const pending = pendingFinds.get(key);
    if (pending) {
      const shared = await pending;
      markStage('search');
      return shared;
    }
    const run = find();
    pendingFinds.set(key, run);
    try { return await run; }
    finally { if (pendingFinds.get(key) === run) pendingFinds.delete(key); }
  }));

  register("project_search", {
    description: "Find excerpts, symbols and active memories. codeOnly excludes memory retrieval. view=model implies codeOnly and returns source locations without text.",
    outputSchema,
    inputSchema: {
      codeOnly: z.boolean().optional(),
      view: z.enum(['full', 'model']).optional(),
      taskId: retrievalTask,
      projectId: z.string().min(1),
      query: z.string().min(1),
      limit: z.number().int().min(1).max(100).default(20),
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  }, ({ projectId, query, limit, codeOnly, view }) => withApp(async (app) => {
    const partial = await retrievalReady(app,projectId) === undefined;
    const hits = partial ? await partialHits(app,projectId,query,limit)
      : app.search(projectId, query, limit, codeOnly || view === 'model');
    markStage('search');
    const result = view === 'model' ? hits.flatMap(hit => {
      if ((hit.kind !== 'chunk' && hit.kind !== 'symbol') || !hit.source || !hit.startLine) return [];
      return [{ projectId, kind: hit.kind, source: hit.source, startLine: hit.startLine,
        related: 'related' in hit && hit.related === true,
        ...('matchType' in hit && hit.matchType === 'approximate' && { matchType: 'approximate' }),
        ...(partial && { status: 'partial' }) }];
    }) : hits;
    return partial ? new PartialSearch(result) : result;
  }));

  register("project_context", {
    description: "Start with format=compact and omit budgetTokens for adaptive limits. Use files[].excerpt as indexed code first, batch missing ranges at returned lines, check warnings, budget.omitted and shortened. Follow next only when needed. Relation also pairs [target,line] share source, caller and type. relatedProjectIds and explicit intent select compact. Default full preserves the original schema.",
    outputSchema,
    inputSchema: {
      projectId: z.string().min(1),
      task: z.string().min(1),
      taskId: retrievalTask,
      format: z.enum(['compact','full']).optional(),
      reuse: z.string().min(1).max(64).optional().describe('Compact only. For repeated queries send start, then reuse.id only if previous ranking retained. reuse.order uses 1-based positions: positive previous, negative current files. Missing order replaces all.'),
      relatedProjectIds: z.array(z.string().min(1)).max(3).default([]),
      intent: z.enum(intents).default('auto'),
      budgetTokens: z.number().int().min(500).max(100_000).optional().describe('Omit for adaptive compact budgets or 3000 in full mode. Set an explicit token cap to override.'),
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  }, ({ projectId, task, taskId, reuse, budgetTokens, format, relatedProjectIds, intent }, extra) => withApp(async (app) => {
    if (format === 'compact' || relatedProjectIds.length || intent !== 'auto') {
      if (format === 'full') throw new Error('Related projects and explicit intent require compact format.');
      const meta = extra._meta;
      const codex = server.server.getClientVersion()?.name === 'codex-mcp-client';
      const usage = budgetTokens === undefined && (codex || meta?.['project-context/sessionWindow'] !== undefined)
        ? await sessionWindow(meta) : undefined;
      const bookmark = codex && budgetTokens === undefined && (intent === 'resume' || intent === 'auto')
        ? await readRecovery(app.storageRoot,projectId,meta?.threadId) : undefined;
      markStage('session');
      const versions = reuse ? new Map<object,string>() : undefined;
      const result = await compactContext(app, [projectId,...relatedProjectIds], task, budgetTokens, intent, recent, usage, bookmark?.taskId, versions,
        process.env.PROJECT_CONTEXT_MULTI_GOAL === '1' ? 'C' : 'A');
      if (!reuse || !versions) return result;
      const binding = [extra.sessionId,meta?.threadId,taskId ?? (codex ? windows.taskFor(meta?.threadId,projectId) : undefined),task];
      return trackContextFiles(fileReuse.encode(result,versions,reuse,binding),result.files,result.budget.usedTokens);
    }
    if (reuse) throw new Error('File reuse requires compact format.');
    if (await retrievalReady(app,projectId) === undefined) {
      const {id,name,rootPath,remoteUrl} = app.projects.get(projectId);
      const relevant = await partialHits(app,projectId,task,12);
      const budget = {requestedTokens:budgetTokens ?? DEFAULT_CONTEXT_BUDGET_TOKENS,usedTokens:0,truncated:false};
      const result = {project:{id,name,rootPath,remoteUrl}, task, constraints:[], decisions:[], lessons:[],
        userMemories:[], activeTasks:[], relevant, codeRelations:[], warnings:[partialWarning], budget};
      const size = () => estimateTokens(JSON.stringify(result));
      while (relevant.length && size()+5 > budget.requestedTokens) {
        relevant.pop();
        budget.truncated = true;
      }
      while (budget.usedTokens !== size()) budget.usedTokens = size();
      if (budget.usedTokens > budget.requestedTokens) throw new Error('Shorten the task or increase budgetTokens.');
      return result;
    }
    const semantic = await semanticCodeHits(app, projectId, task);
    markStage('semantic');
    const context = app.context(projectId, task, budgetTokens, semantic);
    markStage('pack');
    return context;
  }));

  register("memory_graph", {
    description: "Explore local knowledge with sparse possible topic links and explicit supersession. Possible links show shared terms and excerpts, never dependency or agreement. Use view=evidence for sources/tasks/scopes; history and task summaries are opt-in.",
    outputSchema,
    inputSchema: { projectId: z.string().min(1), ...memoryGraphInputShape },
    annotations: { readOnlyHint: true, idempotentHint: true },
  }, ({ projectId, ...options }) => withApp(async (app) => {
    await app.watchFlush(projectId);
    return app.memoryGraph(projectId, options);
  }));

  register("memory_graph_node", {
    description: "Read a local memory graph node and its stored source evidence. Does not read arbitrary files or accept candidates.",
    outputSchema,
    inputSchema: {
      projectId: z.string().min(1), nodeId: memoryGraphNodeIdSchema,
      includeInactive: z.boolean().default(false),
      includeSummaries: z.boolean().default(false),
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  }, ({ projectId, nodeId, includeInactive, includeSummaries }) => withApp(async (app) => {
    await app.watchFlush(projectId);
    return app.memoryGraphNode(projectId, nodeId, { includeInactive, includeSummaries });
  }));

  register("memory_lookup", {
    description: "Look up a local memory event receipt by provider and ID, including the current memory status. Only keyed writes are covered.",
    outputSchema,
    inputSchema: { projectId: z.string().min(1), sourceKind: z.string().min(1), externalEventId: eventIdSchema },
    annotations: { readOnlyHint: true, idempotentHint: true },
  }, ({ projectId, sourceKind, externalEventId }) => withApp(app => app.lookupMemoryEvent(projectId, sourceKind, externalEventId)));

  register("memory_remember", {
    description: "Persist sourced memory. Optional knowledge declares entities, aliases and exact-quote relationships as pending proposals; it never auto-accepts relationships.",
    outputSchema,
    inputSchema: {
      projectId: z.string().min(1),
      type: memoryTypeSchema,
      title: z.string().min(1),
      content: z.string().min(1),
      reason: z.string().optional(),
      status: memoryStatusSchema.default("active"),
      confidence: z.number().min(0).max(1).optional(),
      scope: z.array(z.string()).default([]),
      sourceKind: z.string().min(1),
      sourceRef: z.string().optional(),
      externalEventId: eventIdSchema.optional().describe('Retry the same payload with the same project, sourceKind and event ID to reuse its memory.'),
      supersedesId: z.string().optional(),
      knowledge: knowledgeDocumentSchema.optional(),
    },
    annotations: { idempotentHint: false },
  }, (args) => withApp((app) => app.remember(args.projectId, {
    type: args.type,
    title: args.title,
    content: args.content,
    status: args.status,
    scope: args.scope,
    sourceKind: args.sourceKind,
    ...(args.reason ? { reason: args.reason } : {}),
    ...(args.confidence !== undefined ? { confidence: args.confidence } : {}),
    ...(args.sourceRef ? { sourceRef: args.sourceRef } : {}),
    ...(args.externalEventId ? { externalEventId: args.externalEventId } : {}),
    ...(args.supersedesId ? { supersedesId: args.supersedesId } : {}),
    ...(args.knowledge ? { knowledge: args.knowledge } : {}),
  })));

  register("memory_knowledge", {
    description: "List, propose or explicitly review local entity/alias/relationship annotations. Proposals need continuous memory quotations and remain pending until accept. Read original evidence and check negation, conditions and aliases before accepting; no automatic acceptance. Use expectedVersion for review and expectedMemoryHash for stale-write protection.",
    outputSchema,
    inputSchema: {
      projectId: z.string().min(1), action: z.enum(["list", "propose", "accept", "reject"]).default("list"),
      memoryId: z.string().min(1).max(200).optional(), id: z.string().regex(/^mknow_[a-f0-9]{64}$/u).optional(),
      document: knowledgeDocumentSchema.optional(), expectedMemoryHash: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
      expectedVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
      status: z.enum(["all", "pending", "accepted", "rejected", "superseded", "stale"]).default("all"),
      query: z.string().max(200).optional(), limit: z.number().int().min(1).max(100).default(20),
      offset: z.number().int().min(0).max(1_000_000).default(0),
    },
    annotations: { destructiveHint: true, idempotentHint: false },
  }, (args) => withApp(async (app) => {
    await app.watchFlush(args.projectId);
    if (args.action === "list") return app.memoryKnowledge(args.projectId, args);
    if (args.action === "propose") {
      if (!args.memoryId || !args.document) throw new ProjectContextError("INVALID_MEMORY_KNOWLEDGE", "Propose requires memoryId and document.");
      return app.proposeKnowledge(args.projectId, args.memoryId, args.document, args.expectedMemoryHash);
    }
    if (!args.id || args.expectedVersion === undefined) throw new ProjectContextError("INVALID_MEMORY_KNOWLEDGE", "Review requires id and expectedVersion.");
    return app.reviewKnowledge(args.projectId, { id: args.id, action: args.action, expectedVersion: args.expectedVersion });
  }));

  register("user_memory_remember", {
    description: "Persist a reviewed user-level memory with explicit cross-project scope.",
    outputSchema,
    inputSchema: {
      type: memoryTypeSchema,
      title: z.string().min(1),
      content: z.string().min(1),
      reason: z.string().optional(),
      confidence: z.number().min(0).max(1).optional(),
      scopeLevel: userMemoryScopeSchema.default("user"),
      projectId: z.string().optional(),
      scopeRef: z.string().optional(),
      sourceKind: userMemorySourceKindSchema,
      supersedesId: z.string().optional(),
    },
    annotations: { idempotentHint: false },
  }, (args) => withApp((app) => app.rememberUser({
    type: args.type,
    title: args.title,
    content: args.content,
    scopeLevel: args.scopeLevel,
    sourceKind: args.sourceKind,
    ...(args.reason ? { reason: args.reason } : {}),
    ...(args.confidence !== undefined ? { confidence: args.confidence } : {}),
    ...(args.projectId ? { projectId: args.projectId } : {}),
    ...(args.scopeRef ? { scopeRef: args.scopeRef } : {}),
    ...(args.supersedesId ? { supersedesId: args.supersedesId } : {}),
  })));

  register("user_memory_list", {
    description: "List user-level memories by lifecycle status.",
    outputSchema,
    inputSchema: {
      status: memoryStatusSchema.default("active"),
      limit: z.number().int().min(1).max(200).default(50),
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  }, ({ status, limit }) => withApp((app) => app.userMemories(status, limit)));

  register("user_memory_update_status", {
    description: "Move a user-level memory to another lifecycle status.",
    outputSchema,
    inputSchema: { memoryId: z.string().min(1), status: memoryStatusSchema },
    annotations: { destructiveHint: true, idempotentHint: true },
  }, ({ memoryId, status }) => withApp((app) => app.setUserMemoryStatus(memoryId, status)));

  register("memory_list", {
    description: "List project memories by lifecycle status.",
    outputSchema,
    inputSchema: {
      projectId: z.string().min(1),
      status: memoryStatusSchema.default("active"),
      limit: z.number().int().min(1).max(200).default(50),
      offset: z.number().int().nonnegative().default(0),
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  }, ({ projectId, status, limit, offset }) => withApp((app) => app.memories(projectId, status, limit, offset)));

  register("memory_update_status", {
    description: "Move a memory to another lifecycle status such as stale, conflicted, rejected, or deleted.",
    outputSchema,
    inputSchema: {
      projectId: z.string().min(1),
      memoryId: z.string().min(1),
      status: memoryStatusSchema,
    },
    annotations: { destructiveHint: true, idempotentHint: true },
  }, ({ projectId, memoryId, status }) => withApp((app) => app.setMemoryStatus(projectId, memoryId, status)));

  register("memory_candidates", {
    description: "List sourced memory candidates that require explicit review before becoming long-term memory.",
    outputSchema,
    inputSchema: {
      projectId: z.string().min(1),
      status: z.enum(["pending", "accepted", "rejected", "superseded"]).default("pending"),
      limit: z.number().int().min(1).max(200).default(50),
      offset: z.number().int().nonnegative().default(0),
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  }, ({ projectId, status, limit, offset }) => withApp((app) => app.candidates(projectId, status, limit, offset)));

  register("memory_candidate_accept", {
    description: "Accept a reviewed candidate as sourced active memory. Optionally provide a stable type, title, and conclusion in review; the original candidate remains in the audit record.",
    outputSchema,
    inputSchema: { projectId: z.string().min(1), candidateId: z.string().min(1), review: candidateReviewSchema.optional(), knowledge: knowledgeDocumentSchema.optional() },
    annotations: { idempotentHint: false },
  }, ({ projectId, candidateId, review, knowledge }) => withApp((app) => app.acceptCandidate(projectId, candidateId, review, knowledge)));

  register("memory_candidate_reject", {
    description: "Reject a reviewed memory candidate without deleting its audit record.",
    outputSchema,
    inputSchema: { projectId: z.string().min(1), candidateId: z.string().min(1) },
    annotations: { destructiveHint: true, idempotentHint: true },
  }, ({ projectId, candidateId }) => withApp((app) => app.rejectCandidate(projectId, candidateId)));

  register("task_start", {
    description: "Start a persistent task with an acceptance goal. Defaults to executing; use backlog for unscheduled work. Waiting/paused require waitingReason; pause only on explicit user instruction.",
    outputSchema,
    inputSchema: { projectId: z.string().min(1), goal: z.string().min(1),
      requestId:z.string().min(1).max(128).regex(/^[a-zA-Z0-9_.:/-]+$/).optional().describe('Stable per-project start key. Retry with the same goal and workflow to retrieve current state.'),
      ...taskWorkflowShape },
    annotations: { idempotentHint: false },
  }, ({ projectId, goal, requestId, ...workflow }) => withApp((app) => app.startTask(projectId, goal, { source: "mcp", ...workflow, ...(requestId && {requestId}) })));

  register("task_checkpoint", {
    description: "Patch a task checkpoint atomically: omitted fields are preserved; supplied arrays replace the whole field and [] clears it. Record stage, next actions and acceptance evidence. Reuse requestId only for an identical retry. Closed tasks require task_reopen before changing required work or verification.",
    outputSchema,
    inputSchema: { projectId: z.string().min(1), taskId: z.string().min(1), expectedRevision:z.number().int().min(0).optional(), requestId: z.string().min(1).max(128).regex(/^[a-zA-Z0-9_.:/-]+$/).optional(), ...checkpointSchema },
    annotations: { idempotentHint: true },
  }, ({ projectId, taskId, requestId, expectedRevision, verification, ...checkpoint }) => withApp((app) => ({ ...app.checkpoint(
    projectId,
    taskId,
    { ...checkpoint, ...(verification !== undefined ? {verification:verification.map(item => ({command:item.command,status:item.status,...(item.summary !== undefined ? {summary:item.summary} : {})}))} : {}) },
    { source: "mcp", ...(expectedRevision!==undefined?{expectedRevision}:{}), ...(requestId ? { requestId } : {}) },
  ), ...inboxHint(app, projectId, taskId),
    ...(verification && summarizeVerification(verification.map(({command,status})=>({command,status}))).unresolved && app.taskDetail(projectId,taskId).progress && {
      verificationAdvice:'请在本轮核对同环境基线。新增失败修复后重跑同一命令，最多两轮。无法确认的失败保留待核实及证据，勿重复派发。',
    }),
  })));

  register('task_plan',{
    description:'Register or reconcile a cross-project DAG. Use action=status for read-only progress. Native plans advance in the local executor. nativeExecution=true dispatches ready nodes to local Codex (4000 characters per goal). One node per active project. after contains upstream project IDs.',
    outputSchema,inputSchema:{...planShape,action:z.enum(["register","status"]).optional()},
  },({action,...input})=>withApp(app=>action==="status"?readPlan(app,input,!!input.nativeExecution):reconcilePlan(app,input)));

  register("task_instruction", {
    description: "Use route with optional taskId for atomic append or linked follow-up. Use pause, resume or cancel with taskId and stable requestId for native tasks. Dispatch text with a stable requestId to a new local Codex task. Use status with taskId for progress or append with taskId, text and requestId. Bound sessions handle delivery. Unbound workers claim and resolve with workerId.",
    outputSchema, inputSchema: {
      action: z.enum(["route", "pause", "resume", "cancel", "dispatch", "status", "append", "list", "claim", "resolve"]), projectId: z.string().min(1), ...claimTaskInstructionSchema.partial().shape,
      text:dispatchTaskSchema.shape.text.optional(),requestId:dispatchTaskSchema.shape.requestId.optional(),
      expectedDeliveries: dispatchTaskSchema.shape.expectedDeliveries,
      expectedRevision: dispatchTaskSchema.shape.expectedRevision.describe("For append, reject changes since this task revision."),
      result: resolveTaskInstructionSchema.shape.result.optional(),
    },
  }, ({ action, projectId, ...input }) => withApp(app => action === 'route'
    ? app.routePipeline(projectId,dispatchTaskSchema.pick({taskId:true,text:true,requestId:true,expectedDeliveries:true}).parse(input))
    : action === 'pause' || action === 'resume' || action === 'cancel'
    ? app.controlPipeline(projectId,dispatchTaskSchema.shape.taskId.unwrap().parse(input.taskId),action,dispatchTaskSchema.shape.requestId.parse(input.requestId))
    : action === 'dispatch'
    ? app.dispatchTask(projectId, { ...dispatchTaskSchema.pick({text:true,requestId:true,expectedDeliveries:true}).parse(input), localExecution:{mode:'new'} }, 'mcp:pipeline')
    : action === 'status'
    ? app.taskDetail(projectId,claimTaskInstructionSchema.pick({taskId:true}).required().parse(input).taskId)
    : action === 'list'
    ? app.listTaskInstructions(projectId,claimTaskInstructionSchema.pick({taskId:true}).required().parse(input).taskId)
    : action === 'append'
    ? app.dispatchTask(projectId,dispatchTaskSchema.pick({taskId:true,text:true,requestId:true,expectedDeliveries:true,expectedRevision:true}).required({taskId:true}).parse(input))
    : action === "claim"
    ? app.claimTaskInstruction(projectId, claimTaskInstructionSchema.parse(input))
    : app.resolveTaskInstruction(projectId, resolveTaskInstructionSchema.parse(input))));

  if (legacyTools) register("task_instruction_claim", {
    description: "Claim a Web pipeline instruction from the project queue, or supply taskId for follow-ups on your current task. Keep the same unique workerId on retries. A null result means no eligible instruction. Instructions addressed to a CodeTerminal session are delivered by its runner.",
    inputSchema: { projectId: z.string().min(1), ...claimTaskInstructionSchema.shape }, outputSchema,
  }, ({ projectId, ...input }) => withApp(app => app.claimTaskInstruction(projectId, input)));

  if (legacyTools) register("task_instruction_resolve", {
    description: "Record the actual result or evidence for your claimed pipeline instruction. Retry with the same workerId and identical result. The task keeps its own acceptance workflow.",
    inputSchema: { projectId: z.string().min(1), ...resolveTaskInstructionSchema.shape }, outputSchema,
  }, ({ projectId, ...input }) => withApp(app => app.resolveTaskInstruction(projectId, input)));

  register("task_list", {
    description: "List tasks and activity including delivery and idle hints. A launch receipt does not establish liveness.",
    outputSchema,
    inputSchema: {
      projectId: z.string().min(1),
      status: z.enum(["in_progress", "completed", "cancelled"]).default("in_progress"),
      limit: z.number().int().min(1).max(100).default(20),
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  }, ({ projectId, status, limit }) => withApp((app) => withTaskActivity(app, app.tasks(projectId, status, limit), projectId)));

  register("task_query", {
    description: "Page through tasks with activity, delivery, session and idle hints. Stage filters only unfinished tasks; missing legacy stages match untriaged. Returns project provenance and partial-read warnings; archived projects are excluded by default.",
    outputSchema,
    inputSchema: taskQuerySchema.shape,
    annotations: { readOnlyHint: true, idempotentHint: true },
  }, (input) => withApp((app) => {
    const page = app.queryTasks(input);
    return { ...page, executor:executorHealth(app.storageRoot), items: withTaskActivity(app, page.items) };
  }));

  register("task_history", {
    description: "Read task snapshots newest first with pagination. The newest event sequence is expectedRevision for reopen/complete/cancel. Legacy migration snapshots do not reconstruct earlier history.",
    outputSchema,
    inputSchema: {
      projectId: z.string().min(1), taskId: z.string().min(1),
      limit: z.number().int().min(1).max(100).default(20),
      offset: z.number().int().min(0).max(100_000).default(0),
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
  }, ({ projectId, taskId, limit, offset }) => withApp((app) => app.taskHistory(projectId, taskId, { limit, offset })));

  register("task_complete", {
    description: "Flush pending index changes, then complete only with a final conclusion, no next actions/blockers, passed acceptance criteria with evidence and passing latest results for each verification command. Supply expectedRevision to reject stale writes; otherwise keep the task unfinished.",
    outputSchema,
    inputSchema: { projectId: z.string().min(1), taskId: z.string().min(1), expectedRevision:z.number().int().min(0).optional(),
      confirmReview:z.boolean().optional().describe('Only on explicit user acceptance of the latest native handoff. Requires expectedRevision from task_instruction status. All other completion checks still apply.') },
    annotations: { idempotentHint: true },
  }, ({ projectId, taskId, expectedRevision, confirmReview }) => withApp(async (app) => {
    try { await app.watchFlush(projectId); } finally { markStage('flush'); }
    try { return await app.completeTask(projectId, taskId, undefined, { source: confirmReview ? 'mcp:review' : 'mcp',
      ...(confirmReview && {confirmReview}), ...(expectedRevision !== undefined ? {expectedRevision} : {}) }); }
    finally { markStage('finish'); }
  }));

  register('task_reopen', {
    description: 'Reopen a closed task into acceptance with a reason and a pending criterion, preserving original completion history. Read the newest task_history sequence as expectedRevision; reuse requestId and the identical payload for retries.',
    outputSchema, inputSchema: { projectId:z.string().min(1), taskId:z.string().min(1), reason:z.string().trim().min(1).max(2000),
      requestId:z.string().min(1).max(128).regex(/^[a-zA-Z0-9_.:/-]+$/), expectedRevision:z.number().int().min(0) },
    annotations: { idempotentHint:true },
  }, ({projectId,taskId,reason,requestId,expectedRevision}) => withApp(app => app.reopenTask(projectId,taskId,reason,{source:'mcp',requestId,expectedRevision})));

  register("task_cancel", {
    description: "Flush managed project changes, then cancel an in-progress task while retaining its checkpoint.",
    outputSchema,
    inputSchema: { projectId: z.string().min(1), taskId: z.string().min(1), expectedRevision:z.number().int().min(0).optional() },
    annotations: { destructiveHint: true, idempotentHint: true },
  }, ({ projectId, taskId, expectedRevision }) => withApp(async (app) => {
    try { await app.watchFlush(projectId); } finally { markStage('flush'); }
    try { return await app.cancelTask(projectId, taskId, { source: "mcp", ...(expectedRevision !== undefined ? {expectedRevision} : {}) }); }
    finally { markStage('finish'); }
  }));

  register("project_health", {
    description: "Report source, chunk, symbol-coverage, memory, task, and latest index-run health for a project.",
    outputSchema,
    inputSchema: { projectId: z.string().min(1) },
    annotations: { readOnlyHint: true, idempotentHint: true },
  }, ({ projectId }) => withApp((app) => app.healthOverview(projectId)));

  register("project_doctor", {
    description: "Check database integrity, derived search indexes, source presence, stale memory, and pending candidates.",
    outputSchema,
    inputSchema: { projectId: z.string().min(1), repair: z.boolean().default(false) },
    annotations: { idempotentHint: true },
  }, ({ projectId, repair }) => withApp(async (app) => withBriefProtection(await app.doctor(projectId, repair))));

  register("project_storage", {
    description: "Inspect project database, WAL, free-page space, row counts, and automatic maintenance settings. Recent cleanups and index runs are short summaries; saved process logs and error text are in the Web workbench.",
    outputSchema,
    inputSchema: { projectId: z.string() },
    annotations: { readOnlyHint: true, idempotentHint: true },
  }, ({ projectId }) => withApp((app) => app.storageOverview(projectId)));

  register("project_cleanup", {
    description: "Preview by default; explicitly confirm to prune old index logs and compact SQLite. Preserves all memories, tasks, candidates and current indexes. The first compaction rewrites the file and may take time on large databases; afterwards free pages are reclaimed in short steps. Listed runs are short summaries without process logs or error text.",
    outputSchema,
    inputSchema: {
      projectId: z.string(), dryRun: z.boolean().default(true),
      retentionDays: retentionDaysSchema.default(30), vacuum: z.boolean().default(true),
      confirmProjectId: z.string().optional(),
    },
    annotations: { destructiveHint: true },
  }, ({ projectId, confirmProjectId, ...options }) => withApp((app) => briefCleanupResult(app.cleanupProject(projectId, {
    ...options, ...(confirmProjectId ? { confirmProjectId } : {}),
  }))));

  register("project_maintenance_configure", {
    description: "Enable or disable per-project automatic database cleanup after indexing. Enabled by default; preserves memories, tasks, candidates and current indexes.",
    outputSchema,
    inputSchema: { projectId: z.string(), ...maintenancePolicySchema.shape },
    annotations: { idempotentHint: true },
  }, ({ projectId, ...policy }) => withApp((app) => app.setMaintenanceSettings(projectId, policy)));

  register("project_backup", {
    description: "Create a consistent online SQLite backup at a new absolute destination path.",
    outputSchema,
    inputSchema: { projectId: z.string().min(1), destination: z.string().min(1) },
    annotations: { idempotentHint: false, openWorldHint: true },
  }, ({ projectId, destination }) => withApp((app) => app.backup(projectId, destination)));

  register("project_backup_encrypted", {
    description: "Create an AES-256-GCM project backup using a passphrase from a named environment variable.",
    outputSchema,
    inputSchema: {
      projectId: z.string().min(1),
      destination: z.string().min(1),
      passphraseEnv: z.string().min(1),
    },
    annotations: { idempotentHint: false, openWorldHint: true },
  }, ({ projectId, destination, passphraseEnv }) => withApp((app) => (
    app.encryptedBackup(projectId, destination, passphraseEnv)
  )));

  register("project_export", {
    description: "Export project memories, candidates, tasks, symbols, relations, and a manifest as JSONL files.",
    outputSchema,
    inputSchema: { projectId: z.string().min(1), outputDirectory: z.string().min(1) },
    annotations: { idempotentHint: false, openWorldHint: true },
  }, ({ projectId, outputDirectory }) => withApp((app) => app.export(projectId, outputDirectory)));

  registerResources(server);
  register("sync_status", {
    description: "Inspect local sync identity, pending events, rule outbox and unresolved conflicts.", outputSchema,
    inputSchema: { projectId: z.string().min(1) }, annotations: { readOnlyHint: true, idempotentHint: true },
  }, ({ projectId }) => withApp(app => app.syncStatus(projectId)));
  register("sync_transfer", {
    description: "Push pending encrypted events to the configured sync space or pull and replay remote events. Choose a direction explicitly.",
    outputSchema, inputSchema: { projectId: z.string().min(1), direction: z.enum(["push", "pull"]) },
    annotations: { openWorldHint: true, idempotentHint: true },
  }, ({ projectId, direction }) => withApp(app => direction === "push" ? app.syncPush(projectId) : app.syncPull(projectId)));
  if (legacyTools) register("sync_push", {
    description: "Encrypt and push pending events to the configured sync space; local edits remain queued on failure.", outputSchema,
    inputSchema: { projectId: z.string().min(1) }, annotations: { openWorldHint: true, idempotentHint: true },
  }, ({ projectId }) => withApp(app => app.syncPush(projectId)));
  if (legacyTools) register("sync_pull", {
    description: "Authenticate and replay remote events into the configured project, preserving concurrent conflicts.", outputSchema,
    inputSchema: { projectId: z.string().min(1) }, annotations: { openWorldHint: true, idempotentHint: true },
  }, ({ projectId }) => withApp(app => app.syncPull(projectId)));
  register("sync_conflicts", {
    description: "List unresolved local sync conflicts with all competing event versions.", outputSchema,
    inputSchema: { projectId: z.string().min(1) }, annotations: { readOnlyHint: true, idempotentHint: true },
  }, ({ projectId }) => withApp(app => app.syncConflicts(projectId)));
  register("sync_resolve", {
    description: "Resolve a sync conflict by explicitly choosing an event; records a new event descending from all current versions.", outputSchema,
    inputSchema: { projectId: z.string().min(1), table: z.enum(SYNC_TABLES), entity: z.string().min(1), chosenEventId: z.string().min(1) },
    annotations: { readOnlyHint: false, idempotentHint: false },
  }, ({ projectId, table, entity, chosenEventId }) => withApp(app => app.resolveSyncConflict(projectId, table, entity, chosenEventId)));
  register("project_backup_remote", {
    description: "Encrypt and upload a knowledge snapshot to an explicitly configured S3 target. Code indexes excluded; selected user rules only.",
    outputSchema, inputSchema: { projectId: z.string().min(1), remoteName: z.string().min(1),
      userMemoryIds: z.array(z.string().min(1)).max(1000).optional(), includeSourceExcerpts: z.boolean().default(false) },
    annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: true },
  }, ({ projectId, remoteName, userMemoryIds, includeSourceExcerpts }) => withApp(app => app.backupRemote(projectId, remoteName, {
    includeSourceExcerpts, ...(userMemoryIds ? { userMemoryIds } : {}),
  })));
  register("project_restore_remote", {
    description: "Download, authenticate and stage a remote knowledge snapshot in a new allowed directory. Does not replace registered projects or apply personal rules.",
    outputSchema, inputSchema: { remoteName: z.string().min(1), key: z.string().min(1), directory: z.string().min(1) },
    annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: true },
  }, ({ remoteName, key, directory }) => withApp(app => app.restoreRemote(remoteName, key, directory)));
  registerPrompts(server);
  server.server.onclose = () => { windows.close(); stopAllProjectWatches(); };
  return server;
}

function registerResources(server: McpServer): void {
  server.registerResource(
    "project-registry",
    "project-context://projects",
    { title: "Project Context projects", description: "Registered local projects", mimeType: "application/json" },
    (uri) => resourceValue(uri, (app) => app.projects.list()),
  );
  server.registerResource(
    "project-health",
    new ResourceTemplate("project-context://projects/{projectId}/health", { list: undefined }),
    { title: "Project health", description: "Project index and memory health", mimeType: "application/json" },
    (uri, variables) => resourceValue(uri, (app) => app.healthOverview(variable(variables, "projectId"))),
  );
  server.registerResource(
    "project-memory",
    new ResourceTemplate("project-context://projects/{projectId}/memories/{memoryId}", { list: undefined }),
    { title: "Project memory", description: "A sourced long-term project memory", mimeType: "application/json" },
    (uri, variables) => resourceValue(uri, (app) => app.memory(
      variable(variables, "projectId"), variable(variables, "memoryId"),
    )),
  );
  server.registerResource(
    "project-task",
    new ResourceTemplate("project-context://projects/{projectId}/tasks/{taskId}", { list: undefined }),
    { title: "Project task", description: "A cross-session task and checkpoint", mimeType: "application/json" },
    (uri, variables) => resourceValue(uri, (app) => app.task(
      variable(variables, "projectId"), variable(variables, "taskId"),
    )),
  );
  server.registerResource(
    "project-source",
    new ResourceTemplate("project-context://projects/{projectId}/sources/{sourceId}", { list: undefined }),
    { title: "Indexed project source", description: "Indexed source metadata and chunks", mimeType: "application/json" },
    (uri, variables) => resourceValue(uri, (app) => app.source(
      variable(variables, "projectId"), variable(variables, "sourceId"),
    )),
  );
}

function registerPrompts(server: McpServer): void {
  server.registerPrompt("resume-project-task", {
    title: "Resume a project task",
    description: "Load task-focused project context and active checkpoints.",
    argsSchema: { projectId: z.string().min(1), task: z.string().min(1) },
  }, async ({ projectId, task }) => ({
    description: `Resume work on ${task}`,
    messages: [{ role: "user", content: { type: "text", text: JSON.stringify(
      await withAppValue((app) => app.context(projectId, task, DEFAULT_CONTEXT_BUDGET_TOKENS)), null, 2,
    ) } }],
  }));
  server.registerPrompt("review-memory-candidates", {
    title: "Review memory candidates",
    description: "Load pending sourced candidates for explicit acceptance or rejection.",
    argsSchema: { projectId: z.string().min(1) },
  }, async ({ projectId }) => ({
    messages: [{ role: "user", content: { type: "text", text: JSON.stringify(
      await withAppValue((app) => app.candidates(projectId)), null, 2,
    ) } }],
  }));
}

function inboxHint(app: ProjectContextApp, projectId: string, taskId?: string) {
  const pending = app.pendingTaskInstructionCount(projectId, taskId);
  return pending ? { instructionInbox: { pending, claimTool: "task_instruction", action: "claim",
    note: "Session-bound work is delivered separately. Claim project queue work with your stable workerId." } } : {};
}

// Preserve the search array contract, even when the live scan has no hits.
class PartialSearch {
  constructor(readonly hits: readonly unknown[]) {}
}

async function withApp(callback: (app: ProjectContextApp) => unknown | Promise<unknown>) {
  let app: ProjectContextApp | undefined;
  try {
    app = await ProjectContextApp.create();
    markStage('app');
    const value = await callback(app);
    const started = performance.now();
    try {
      if (value instanceof PartialSearch) {
        const result = response(value.hits);
        result.content.unshift({type:'text',text:partialWarning});
        return {...result, structuredContent:{result:value.hits,partial:true,warnings:[partialWarning]}};
      }
      return response(value);
    } finally { markStage('serialize', started); }
  } catch (error) {
    return errorResponse(error);
  } finally {
    app?.close();
  }
}

function contextPreview(value: unknown) {
  if (!isRecord(value) || !isRecord(value.budget) || !Array.isArray(value.warnings)) return;
  const files = Array.isArray(value.files) ? value.files : Array.isArray(value.relevant)
    ? value.relevant.filter(h => h.kind !== 'memory').map(h => ({path:h.source,line:h.startLine})) : [];
  const order = isRecord(value.reuse) && Array.isArray(value.reuse.order) ? value.reuse.order : undefined;
  const { usedTokens, requestedTokens, truncated, shortened } = value.budget;
  const summary = {
    usedTokens, requestedTokens, elapsedMs: isRecord(value.metrics) ? value.metrics.elapsedMs : undefined,
    fileCount: order?.length ?? files.length, reused: order?.filter(rank => rank > 0).length,
    warnings: value.warningCount ?? value.warnings.length, truncated, shortened,
    files: [] as { path: string; line?: number }[], structuredContentAvailable: true,
    next: order ? 'Read structuredContent.result and reconstruct files using reuse.order.'
      : value.next ?? 'Read structuredContent.result',
  };
  // Never duplicate excerpts in the text channel, even when they fit.
  if (JSON.stringify(summary).length > 500) summary.next = 'Read structuredContent.result';
  for (const file of files.slice(0,4)) {
    if (!isRecord(file) || typeof file.path !== 'string') continue;
    summary.files.push({ path: file.path, ...(typeof file.line === 'number' ? { line: file.line } : {}) });
    if (JSON.stringify(summary).length > 500) summary.files.pop();
  }
  return JSON.stringify(summary);
}

function response(value: unknown) {
  const serialized = JSON.stringify(value, null, 2) ?? String(value);
  const text = isRecord(value) && value.next === 'task_checkpoint' && isRecord(value.budget) && value.budget.session
    ? 'See structuredContent.result. Save progress.' : serialized.length <= MAX_TEXT_CONTENT_CHARS
    ? serialized
    : contextPreview(value) ?? JSON.stringify({
      notice: "Large result omitted from text content to avoid duplicating structured data in the client context.",
      structuredContentAvailable: true,
      sizeChars: serialized.length,
      fields: isRecord(value) ? Object.keys(value) : [],
    }, null, 2);
  return {
    structuredContent: { result: value },
    content: [{ type: "text" as const, text }],
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function withAppValue<T>(callback: (app: ProjectContextApp) => T | Promise<T>): Promise<T> {
  const app = await ProjectContextApp.create();
  try {
    return await callback(app);
  } finally {
    app.close();
  }
}

async function resourceValue(
  uri: URL,
  callback: (app: ProjectContextApp) => unknown | Promise<unknown>,
) {
  const value = await withAppValue(callback);
  return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(value, null, 2) }] };
}

function variable(variables: Record<string, string | string[]>, name: string): string {
  const value = variables[name];
  if (typeof value !== "string" || !value) throw new ProjectContextError("INVALID_RESOURCE_URI", `Missing ${name}.`);
  return value;
}

function errorResponse(error: unknown) {
  const body = error instanceof ProjectContextError
    ? { code: error.code, message: error.message, details: error.details ?? null }
    : { code: "INTERNAL_ERROR", message: errorMessage(error), details: null };
  return { isError: true, content: [{ type: "text" as const, text: JSON.stringify(body, null, 2) }] };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const server = createMcpServer({ legacyTools: args.includes("--legacy-tools"), development: args.includes("--development-tools"), daily: args.includes('--daily-tools') });
  await server.connect(new StdioServerTransport());
  console.error("Project Context MCP server running on stdio");
  void reportStoppedServers();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error(errorMessage(error));
    process.exitCode = 1;
  });
}
