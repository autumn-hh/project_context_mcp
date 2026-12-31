import {beginEvidence,evidence,recordCommands,registerPaths} from '../tasks/native-evidence.js';
import type {ExpectedDeliveries} from '../tasks/delivery-evidence.js';
import { executorHealth } from '../runtime/health.js';
import { executionState, nativeProgress, previousEvidence } from '../tasks/native-progress.js';
import { summarizeVerification } from '../tasks/task-verification.js';
import { createHash } from "node:crypto";
import { indexMigrationPreview } from "../maintenance/index-migration-preview.js";
import { checkMigrationSpace, migrationFailureMessage, type MigrationMode, type MigrationSpaceCheck } from "../maintenance/migration-space.js";
import type { SqliteDatabase } from "../storage/database.js";
import { openDatabase } from "../storage/database.js";
import { exportKnowledgePack, inspectKnowledgePack, restoreKnowledgePack } from "../storage/remote-pack/pack.js";
import { importPackRules, type ImportRuleOptions } from "../storage/remote-pack/rules.js";
import { configureProjectSync, transferSync } from "../storage/sync/sync-service.js";
import { syncStatus, syncConflicts, resolveSyncConflict, type SYNC_TABLES } from "../storage/sync/event-store.js";
import { applyRuleProjection } from "../storage/sync/rule-bridge.js";
import { backupRemote, remoteBackupHistory, restoreRemote } from "../storage/remote/backup-service.js";
import { saveRemoteTarget, loadRemoteTarget, listRemoteTargets, type RemoteTarget } from "../storage/remote/s3.js";
import { loadGlobalConfig } from "../config/paths.js";
import { normalizeTaskSummaryTitles, previewTaskSummaryTitles } from "../memory/title-normalization.js";
import { ProjectService, type ProjectRecord } from "../projects/project-service.js";
import { indexProject, type IndexedWrite, type IndexOptions, type IndexResult } from "../indexing/indexer.js";
import { briefContentProtection, readContentProtection, withBriefProtection } from "../indexing/content-protection.js";
import { waitForOtherIndexer, withIndexLease } from "../indexing/index-lease.js";
import { markStage } from "../monitor/trace.js";
import { briefIndexRun } from "../indexing/run-log.js";
import { isOutdatedProcessError, outdatedProcessError, processFreshness } from "../shared/process-freshness.js";
import { PROJECT_SCHEMA_VERSION } from "../storage/schema.js";
import { lookupEvent, rememberEvent } from '../memory/event-receipts.js';
import { findFiles } from "../search/file-search.js";
import { searchProject, type SearchHit } from "../search/search-service.js";
import { readSearchRanking, readSearchRankingSync, writeSearchRanking, type SearchRankingSettings } from "../search/search-ranking.js";
import {
  listMemories,
  getMemory,
  remember,
  updateMemoryStatus,
  detectMemoryDrift,
  type MemoryRecord,
  memoryStatusSchema,
  memoryTypeSchema,
} from "../memory/memory-service.js";
import {
  acceptCandidate,
  generateFileCandidates,
  generateVersionControlCandidates,
  generateTaskCandidates,
  listCandidates,
  rejectCandidate,
  type IndexedSourceChange,
  type MemoryCandidate,
  type CandidateReview,
} from "../memory/candidate-service.js";
import type { GitSnapshot } from "../git/git-service.js";
import {
  briefVcsState,
  captureVersionControlState,
  type VersionControlSnapshot,
} from "../vcs/vcs-service.js";
import { backupProjectDatabase, doctorProject, exportProject } from "../maintenance/maintenance-service.js";
import {
  cleanupDatabase, cleanupHistory, recentIndexRuns, listIndexRuns, indexLogQuerySchema, databaseUsage, maintenanceSettings, setMaintenancePolicy, runAutomaticMaintenance, storageSummary,
  briefHistory, briefRun, type CleanupOptions, maintenancePolicySchema,
} from "../maintenance/storage-maintenance.js";
import {
  checkpointTask,
  cancelTask,
  completeTask,
  awaitingNativeReview,
  completionIssues,
  reopenTask,
  listTasks,
  getTask,
  taskDetail,
  startTask,
  listTaskHistory,
  type TaskCheckpointPatch,
  type TaskRecord,
} from "../tasks/task-service.js";
import { queryWorkspaceTasks, queryWorkspaceTaskSummaries, type TaskQueryInput } from "../tasks/task-query.js";
import {
  claimTaskInstruction, dispatchTask, findDispatchedTask, listTaskInstructions, resolveTaskInstruction, setTaskSessionUrl, taskSessionUrl,
  setTaskLocalExecution, taskLocalExecution, type ExecutionSession, type LocalExecution,
} from "../tasks/task-dispatch.js";
import {
  localSessionProvisionBind, localSessionProvisionList, localSessionProvisionRelease,
  localSessionProvisionReserve, localSessionProvisionRetryEmpty, sessionExecutorMayHaveJobs,
  sessionRunnerAck, sessionRunnerDiscover, sessionRunnerFinish, sessionRunnerReserve,
} from "../tasks/session-runner.js";
import {
  buildProjectContext,
  DEFAULT_CONTEXT_BUDGET_TOKENS,
  type ProjectContext,
} from "../context/context-service.js";
import type { z } from "zod/v4";
import { ProjectContextError } from "../shared/errors.js";
import { memoryGraph, memoryGraphNode, type MemoryGraphOptions } from "../memory/graph-service.js";
import { proposeMemoryKnowledge, reviewMemoryKnowledge, listMemoryKnowledge, type MemoryKnowledgeRecord } from "../memory/knowledge-service.js";
import type { KnowledgeDocument } from "../memory/knowledge-schema.js";
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, extname, join } from "node:path";
import { authorizeOutputPath } from "../security/path-policy.js";
import { randomUUID } from "node:crypto";
import ignore from "ignore";
import { defaultIgnorePatterns } from "../indexing/file-policy.js";
import {
  UserMemoryService,
  type UserMemoryRecord,
  userMemoryScopeSchema,
  userMemorySourceKindSchema,
} from "../memory/user-memory-service.js";
import {
  DEFAULT_WATCH_DEBOUNCE_MS,
  ProjectWatchService,
  type ProjectWatchStatus,
} from "../indexing/watch-service.js";
import {
  backupEncrypted,
  decryptBackupToTemporary,
  readPassphraseEnvironment,
  encryptPortableFile,
} from "../maintenance/encrypted-backup-service.js";
import {
  graphNeighbors,
  graphNodeDetails,
  graphOverview,
  graphSearch,
  type GraphOptions,
} from "../code-intelligence/graph-service.js";
import { symbolCoverage } from "../code-intelligence/symbol-coverage.js";

type IndexReport = IndexResult & {
  symbols: number;
  relations: number;
  staleMemories: string[];
  generatedCandidates: MemoryCandidate[];
  git: Omit<GitSnapshot, "diff">;
  vcs: Omit<VersionControlSnapshot, "diff">;
};

function isPipelineTask(db: SqliteDatabase, taskId: string) {
  return !!db.prepare("SELECT 1 FROM task_events WHERE task_id=? AND kind='created' AND source='mcp:pipeline'").get(taskId);
}

function activeTurn(db: SqliteDatabase, taskId: string) {
  return !!db.prepare("SELECT 1 FROM task_session_deliveries d JOIN task_instructions i ON i.id=d.instruction_id WHERE i.task_id=? AND d.state IN ('reserved','unknown','started')").get(taskId);
}

function coveredSince(db: SqliteDatabase, time: string, requireContent: boolean): boolean {
  // A later failed writer may have replaced only part of the index.
  return Boolean(db.prepare(
    "SELECT 1 FROM index_runs WHERE id = (SELECT value FROM metadata WHERE key=?) " +
    "AND status='completed' AND errors_json='[]' AND started_at > ? " +
    "AND NOT EXISTS (SELECT 1 FROM index_runs newer WHERE newer.started_at >= index_runs.started_at " +
    "AND (newer.status <> 'completed' OR newer.errors_json <> '[]'))",
  ).get(requireContent ? "last_verified_index" : "last_full_index", time));
}

// One bounded receipt per project. Never store the raw watcher paths here.
function watchBatchKey(options: IndexOptions): string | undefined {
  if (options.trigger !== 'paths' || options.verifyContent || !options.changedPaths?.length) return;
  const paths = [...new Set(options.changedPaths)].sort();
  return createHash('sha256').update(JSON.stringify(paths)).digest('hex');
}

function coveredBatch(db: SqliteDatabase, since: string, key: string): boolean {
  // A different, failed or interrupted writer invalidates the previous receipt.
  return Boolean(db.prepare(
    "SELECT 1 FROM index_runs WHERE rowid=(SELECT max(rowid) FROM index_runs) " +
    "AND status='completed' AND errors_json='[]' AND started_at > ? " +
    "AND id || ':' || ? = (SELECT value FROM metadata WHERE key='last_watch_batch')",
  ).get(since, key));
}

export class ProjectContextApp {
  readonly projects: ProjectService;

  readonly userMemoryService: UserMemoryService;

  readonly allowedOutputRoots: string[];

  private constructor(config: Awaited<ReturnType<typeof loadGlobalConfig>>) {
    this.storageRoot = config.storageRoot;
    this.allowedOutputRoots = config.allowedOutputRoots;
    this.projects = new ProjectService(config.storageRoot, config.allowedProjectRoots, config.allowedOutputRoots);
    this.userMemoryService = new UserMemoryService(config.storageRoot);
  }

  readonly storageRoot: string;

  static async create(options: { initializeProjects?: boolean } = {}): Promise<ProjectContextApp> {
    const app = new ProjectContextApp(await loadGlobalConfig());
    try {
      if (options.initializeProjects !== false) await app.projects.migrateLegacyDatabases();
      return app;
    } catch (error) {
      app.close();
      throw error;
    }
  }

  async openProject(root: string): Promise<ProjectRecord> {
    return this.projects.open(root);
  }

  updateProject(projectId: string, name: string): ProjectRecord {
    return this.projects.update(projectId, { name });
  }

  archiveProject(projectId: string): ProjectRecord {
    return this.projects.archive(projectId);
  }

  unarchiveProject(projectId: string): ProjectRecord {
    return this.projects.unarchive(projectId);
  }

  async relocateProject(projectId: string, newRoot: string): Promise<ProjectRecord> {
    const activeWatch = projectWatches.list().find((watch) => watch.projectId === projectId);
    const project = await this.projects.relocate(projectId, newRoot);
    if (activeWatch) {
      projectWatches.stop(projectId);
      projectWatches.start(projectId, project.rootPath, activeWatch.debounceMs, false);
    }
    return project;
  }

  async reconcileMovedProjects(): Promise<ProjectRecord[]> {
    const activeWatches = new Map(projectWatches.list().map((watch) => [watch.projectId, watch]));
    const relocated = await this.projects.reconcileMovedProjects();
    for (const project of relocated) {
      const activeWatch = activeWatches.get(project.id);
      if (!activeWatch) continue;
      projectWatches.stop(project.id);
      projectWatches.start(project.id, project.rootPath, activeWatch.debounceMs, false);
    }
    return relocated;
  }

  async deleteProject(projectId: string, options: {
    confirmProjectId: string;
    purge?: boolean;
    backupDestination?: string;
  }): Promise<Record<string, unknown>> {
    if (options.purge && projectWatches.list().some((watch) => watch.projectId === projectId)) {
      throw new ProjectContextError("PROJECT_WATCH_ACTIVE", "Stop the project watcher before permanent deletion.");
    }
    return this.projects.delete(projectId, options);
  }

  unregisterMissingProject(projectId: string, confirmProjectId: string) {
    this.assertProjectMigrationIdle(projectId);
    const watch = projectWatches.list().find((item) => item.projectId === projectId);
    if (watch?.indexing) {
      throw new ProjectContextError("INDEX_ALREADY_RUNNING", "请等待当前索引完成后再移除项目登记。");
    }
    // Validate first so failed confirmation never interrupts a healthy watcher.
    this.projects.assertMissingRegistration(projectId, confirmProjectId);
    if (watch) projectWatches.stop(projectId);
    return this.projects.unregisterMissing(projectId, confirmProjectId);
  }

  async restoreProject(input: {
    source: string;
    root?: string;
    name?: string;
    projectId?: string;
    confirmProjectId?: string;
  }): Promise<Record<string, unknown>> {
    return this.projects.restore(input);
  }

  watchStart(projectId: string, debounceMs = DEFAULT_WATCH_DEBOUNCE_MS, initialIndex = true): ProjectWatchStatus {
    const project = this.projects.get(projectId);
    const watch = projectWatches.start(projectId, project.rootPath, debounceMs, initialIndex);
    disabledWatches.delete(projectId);
    return watch;
  }

  watchStop(projectId: string): ProjectWatchStatus {
    const watch = projectWatches.stop(projectId);
    disabledWatches.add(projectId);
    return watch;
  }

  watchList(): ProjectWatchStatus[] {
    return projectWatches.list();
  }

  watchFlush(projectId: string): Promise<ProjectWatchStatus | null> {
    return projectWatches.flushPending(projectId);
  }

  /** An ID survives a server restart, its watcher does not. Recover on the first managed read. */
  async ensureProjectReady(projectId: string, background = false): Promise<ProjectWatchStatus | null> {
    if (disabledWatches.has(projectId) || processFreshness.codeChanged()) return null;
    const project = this.projects.get(projectId);
    if (project.archivedAt) return null;
    const watch = projectWatches.status(projectId);
    const pending = preparations.get(projectId);
    if (pending) await pending.run;
    else if (!watch || watch.rootPath !== project.rootPath || watch.lastError?.code === "WATCH_ERROR"
        || (watch.lastError && !watch.pending && !watch.indexing)) {
      try { await this.prepareProject(projectId, background ? "auto" : "fresh"); }
      catch (error) {
        if (isOutdatedProcessError(error)) return null;
        throw error;
      }
    }
    return this.watchFlush(projectId);
  }

  /** Only MCP owns process-lifetime watches. Short-lived CLI reads keep their previous behavior. */
  async prepareProject(projectId: string, mode: "auto" | "fast" | "fresh" | "verify" = "fresh", options: IndexOptions = {}) {
    if (processFreshness.codeChanged()) throw outdatedProcessError();
    if (options.signal?.aborted) throw new ProjectContextError("INDEX_CANCELLED", "Project indexing was cancelled.");
    const previous = projectWatches.status(projectId);
    const pending = preparations.get(projectId);
    const lastClean = () => this.withDb(projectId, (db) => db.prepare(
      "SELECT completed_at FROM (SELECT * FROM index_runs ORDER BY started_at DESC LIMIT 1) WHERE status='completed' AND errors_json='[]'",
    ).pluck().get() as string | undefined);
    const watch = this.watchStart(projectId, DEFAULT_WATCH_DEBOUNCE_MS, false);
    if (mode === "auto" && !pending && !watch.pending && !watch.indexing && !watch.lastError
        && watch.lastIndexAt && Date.now() - Date.parse(watch.lastIndexAt) < 86_400_000) {
      const indexedAt = lastClean();
      if (indexedAt) return { managedIndex: null, watch, freshness: "tracked", indexedAt };
    }
    const baseline = mode === "fast" ? lastClean() : mode === "auto"
      ? this.withDb(projectId, db => db.prepare(
        "SELECT completed_at FROM index_runs WHERE status='completed' AND errors_json='[]' ORDER BY started_at DESC LIMIT 1",
      ).pluck().get() as string | undefined) : undefined;
    if (baseline || mode === "auto") {
      // The watcher owns the controller and database beyond the opening request.
      const progress = this.withDb(projectId, db => db.prepare(
        "SELECT id AS runId, started_at AS startedAt, scanned, indexed, skipped FROM index_runs " +
        "WHERE status='running' AND id=(SELECT json_extract(value,'$.runId') FROM metadata " +
        "WHERE key='index_lease' AND json_valid(value) AND json_extract(value,'$.expiresAt')>?)",
      ).get(new Date().toISOString()));
      return {
        ...(progress ? {progress} : {}),
        managedIndex: null, watch: pending || watch.pending || watch.indexing ? watch : projectWatches.refreshSoon(projectId),
        freshness: baseline ? "refreshing" : "indexing", indexedAt: baseline ?? null,
        warnings: ["Background indexing in progress. Searches may return partial live results."],
      };
    }
    const verifyContent = mode === "verify";
    let managedIndex: Awaited<ReturnType<ProjectContextApp["index"]>>;
    if (pending && (!verifyContent || pending.verifyContent)) {
      managedIndex = await pending.run;
    } else {
      const run = projectWatches.refresh(projectId, (signal) => this.index(projectId, {
        ...options, trigger: mode, verifyContent, signal: options.signal ? AbortSignal.any([options.signal, signal]) : signal,
      }));
      preparations.set(projectId, { run, verifyContent });
      try { managedIndex = await run; }
      catch (error) {
        if (!previous && projectWatches.list().some((item) => item.projectId === projectId)) projectWatches.stop(projectId);
        throw error;
      } finally {
        if (preparations.get(projectId)?.run === run) preparations.delete(projectId);
      }
    }
    const current = await this.watchFlush(projectId);
    return {
      managedIndex, watch: current,
      freshness: managedIndex.errors.length ? "partial" : current?.lastError ? "degraded" : "fresh",
      indexedAt: current?.lastIndexAt,
    };
  }

  rememberUser(input: {
    type: z.infer<typeof memoryTypeSchema>;
    title: string;
    content: string;
    reason?: string;
    confidence?: number;
    scopeLevel?: z.infer<typeof userMemoryScopeSchema>;
    projectId?: string;
    scopeRef?: string;
    sourceKind: z.infer<typeof userMemorySourceKindSchema>;
    supersedesId?: string;
  }): UserMemoryRecord {
    if (input.projectId) this.projects.get(input.projectId);
    return this.userMemoryService.remember(input);
  }

  userMemories(status = "active", limit = 50): UserMemoryRecord[] {
    return this.userMemoryService.list(status, limit);
  }

  allUserMemories(limit = 500): UserMemoryRecord[] {
    return this.userMemoryService.listAll(limit);
  }

  userMemory(memoryId: string): UserMemoryRecord {
    return this.userMemoryService.get(memoryId);
  }

  setUserMemoryStatus(
    memoryId: string,
    status: z.infer<typeof memoryStatusSchema>,
  ): UserMemoryRecord {
    return this.userMemoryService.updateStatus(memoryId, status);
  }

  async index(projectId: string, options: IndexOptions, watchSince: string): Promise<IndexReport | null>;
  async index(projectId: string, options?: IndexOptions): Promise<IndexReport>;
  async index(projectId: string, options: IndexOptions = {}, watchSince?: string) {
    if (activeMigrations.has(projectId)) {
      throw new ProjectContextError("INDEX_MIGRATION_RUNNING", "Wait for the active index migration to finish.");
    }
    return this.indexInternal(projectId, options, watchSince);
  }

  private async indexInternal(projectId: string): Promise<IndexReport>;
  private async indexInternal(projectId: string, options: IndexOptions, watchSince?: string): Promise<IndexReport | null>;
  private async indexInternal(projectId: string, options: IndexOptions = {}, watchSince?: string) {
    const project = this.projects.get(projectId);
    if (processFreshness.codeChanged()) throw outdatedProcessError();
    if (activeIndexes.has(projectId)) {
      throw new ProjectContextError("INDEX_ALREADY_RUNNING", `An index run is already active for project: ${projectId}`);
    }
    activeIndexes.add(projectId);
    try {
      return await this.withDbAsync(projectId, (db) => {
        const schema = db.pragma("user_version", { simple: true }) as number;
        if (schema > PROJECT_SCHEMA_VERSION) {
          throw outdatedProcessError(`The project database uses schema ${schema}, newer than this process supports (${PROJECT_SCHEMA_VERSION}).`);
        }
        return withIndexLease(db, options.signal, async (runId) => {
          // Check after acquiring the lease. Two windows can both observe an idle
          // database before one of them wins the lease and completes the scan.
          const requireContent = !!options.changedPaths || !!options.verifyContent ||
            ["overflow", "unknown-event", "baseline", "ignore-change"].includes(options.trigger ?? "");
          if (watchSince && coveredSince(db, watchSince, requireContent)) return null;
          const batch = watchBatchKey(options);
          if (watchSince && batch && coveredBatch(db, watchSince, batch)) return null;
          const result = await this.runIndex(db, project, projectId, options, runId);
          if (batch && result.metrics?.changedPaths && !result.errors.length) {
            db.prepare("INSERT OR REPLACE INTO metadata (key, value) VALUES ('last_watch_batch', ?)")
              .run(runId + ':' + batch);
          }
          return result;
        });
      });
    } finally {
      activeIndexes.delete(projectId);
    }
  }

  private async runIndex(db: SqliteDatabase, project: ProjectRecord, projectId: string, options: IndexOptions, runId: string): Promise<IndexReport> {
    const writes: IndexedWrite[] = [];
    const result = await indexProject(db, project, { ...options, runId }, writes);
    const vcsStart = performance.now();
    const vcs = await captureVersionControlState(db, project.rootPath);
    markStage('vcs', vcsStart);
    const vcsCandidates = generateVersionControlCandidates(db, vcs);
    const vcsChangedPaths = new Set(vcs.changes.map((change) => change.path));
    const fileCandidates = generateFileCandidates(
      db,
      indexedSourceChanges(db, writes.filter((change) => !vcsChangedPaths.has(change.path))),
    );
    const generatedCandidates = [...vcsCandidates, ...fileCandidates];
    const staleMemories = detectMemoryDrift(db);
    const { diff: _diff, ...safeVcs } = vcs;
    const safeGit: Omit<GitSnapshot, "diff"> = {
      available: vcs.kind === "git",
      head: vcs.kind === "git" ? vcs.revision : null,
      branch: vcs.kind === "git" ? vcs.branch : null,
      changes: vcs.kind === "git" ? vcs.changes : [],
      diffHash: vcs.kind === "git" ? vcs.diffHash : null,
      capturedAt: vcs.capturedAt,
    };
    // Maintenance failure must not turn an otherwise successful index into a failure.
    try { if (!activeMigrations.has(projectId)) runAutomaticMaintenance(db); }
    catch (error) { console.error("Automatic database maintenance:", error instanceof Error ? error.message : String(error)); }
    return {
      ...result,
      symbols: scalar(db, "SELECT COUNT(*) FROM symbols"),
      relations: scalar(db, "SELECT COUNT(*) FROM relations"),
      staleMemories,
      generatedCandidates,
      git: safeGit,
      vcs: safeVcs,
    };
  }

  /**
   * Only a full reconciliation can cover another watcher's unrelated paths.
   * Watchers in several processes see the same file events; this lets all but one of them skip.
   */
  async indexedSince(projectId: string, time: string, signal?: AbortSignal, requireContent = false): Promise<boolean> {
    return this.withDbAsync(projectId, async (db) => {
      await waitForOtherIndexer(db, signal);
      return coveredSince(db, time, requireContent);
    });
  }

  async readProjectIgnore(projectId: string): Promise<{ content: string }> {
    const project = this.projects.get(projectId);
    try {
      return { content: await readFile(join(project.rootPath, ".project-context-ignore"), "utf8") };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { content: "" };
      throw error;
    }
  }

  async previewProjectIgnore(projectId: string, content: string): Promise<{
    matchedCount: number;
    totalIndexed: number;
    samplePaths: string[];
  }> {
    validateProjectIgnore(content);
    const project = this.projects.get(projectId);
    const matcher = ignore().add(defaultIgnorePatterns(project.rootPath));
    try {
      matcher.add(await readFile(join(project.rootPath, ".gitignore"), "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    try {
      matcher.add(content.replace(/\r\n?/g, "\n"));
    } catch (error) {
      throw new ProjectContextError(
        "INVALID_PROJECT_IGNORE",
        `Project ignore rules are invalid: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return this.withDb(projectId, (db) => {
      const paths = (db.prepare("SELECT path FROM sources ORDER BY path").all() as Array<{ path: string }>)
        .map((row) => row.path);
      const matched = paths.filter((path) => matcher.ignores(path));
      return { matchedCount: matched.length, totalIndexed: paths.length, samplePaths: matched.slice(0, 8) };
    });
  }

  async writeProjectIgnore(projectId: string, content: string): Promise<{
    content: string;
    index: Awaited<ReturnType<ProjectContextApp["index"]>>;
  }> {
    validateProjectIgnore(content);
    if (activeMigrations.has(projectId)) {
      throw new ProjectContextError("INDEX_MIGRATION_RUNNING", "Wait for the active index migration before changing ignore rules.");
    }
    const project = this.projects.get(projectId);
    const normalized = content.replace(/\r\n?/g, "\n");
    const path = join(project.rootPath, ".project-context-ignore");
    const temporaryPath = join(project.rootPath, `.project-context-ignore.${randomUUID()}.tmp`);
    try {
      await writeFile(temporaryPath, normalized, { encoding: "utf8", flag: "wx" });
      await rename(temporaryPath, path);
    } catch (error) {
      await rm(temporaryPath, { force: true }).catch(() => undefined);
      throw error;
    }
    return { content: normalized, index: await this.index(projectId) };
  }

  async searchRanking(projectId: string): Promise<SearchRankingSettings> {
    return readSearchRanking(this.projects.get(projectId).rootPath);
  }

  async setSearchRanking(projectId: string, settings: unknown): Promise<SearchRankingSettings> {
    return writeSearchRanking(this.projects.get(projectId).rootPath, settings);
  }

  findFiles(projectId: string, query: string, limit = 15, semantic: SearchHit[] = []) {
    const project = this.projects.get(projectId);
    return this.withDb(projectId, db => findFiles(db, query, limit, readSearchRankingSync(project.rootPath), semantic));
  }

  search(projectId: string, query: string, limit = 20, codeOnly = false): SearchHit[] {
    const project = this.projects.get(projectId);
    return this.withDb(projectId, (db) => searchProject(db, query, limit, readSearchRankingSync(project.rootPath), { codeOnly }));
  }

  remember(projectId: string, input: {
    type: z.infer<typeof memoryTypeSchema>;
    title: string;
    content: string;
    reason?: string;
    status?: z.infer<typeof memoryStatusSchema>;
    confidence?: number;
    scope?: string[];
    sourceKind: string;
    sourceRef?: string;
    supersedesId?: string;
    externalEventId?: string;
    knowledge?: KnowledgeDocument;
  }): MemoryRecord & { knowledgeProposal?: MemoryKnowledgeRecord } {
    return this.withDb(projectId, (db) => rememberEvent(db, input, () => {
      const memory = remember(db, input);
      return input.knowledge ? { ...memory, knowledgeProposal: proposeMemoryKnowledge(db, memory.id, input.knowledge) } : memory;
    }));
  }

  lookupMemoryEvent(projectId: string, sourceKind: string, externalEventId: string) {
    return this.withDb(projectId, db => db.transaction(() => lookupEvent(db, sourceKind, externalEventId))());
  }

  memoryKnowledge(projectId: string, options: Parameters<typeof listMemoryKnowledge>[1] = {}) {
    return this.withDb(projectId, (db) => listMemoryKnowledge(db, options));
  }

  proposeKnowledge(projectId: string, memoryId: string, document: unknown, expectedMemoryHash?: string) {
    return this.withDb(projectId, (db) => proposeMemoryKnowledge(db, memoryId, document, expectedMemoryHash));
  }

  reviewKnowledge(projectId: string, input: Parameters<typeof reviewMemoryKnowledge>[1]) {
    return this.withDb(projectId, (db) => reviewMemoryKnowledge(db, input));
  }

  memories(projectId: string, status = "active", limit = 50, offset = 0): MemoryRecord[] {
    return this.withDb(projectId, (db) => listMemories(db, status, limit, 'include', offset));
  }

  memory(projectId: string, memoryId: string): MemoryRecord {
    return this.withDb(projectId, (db) => getMemory(db, memoryId));
  }

  setMemoryStatus(
    projectId: string,
    memoryId: string,
    status: z.infer<typeof memoryStatusSchema>,
  ): MemoryRecord {
    return this.withDb(projectId, (db) => updateMemoryStatus(db, memoryId, status));
  }

  candidates(projectId: string, status = "pending", limit = 50, offset = 0): MemoryCandidate[] {
    return this.withDb(projectId, (db) => listCandidates(db, status, limit, 'include', offset));
  }

  previewTaskSummaryTitles(projectId: string): ReturnType<typeof previewTaskSummaryTitles> {
    return this.withDb(projectId, (db) => previewTaskSummaryTitles(db));
  }

  normalizeTaskSummaryTitles(
    projectId: string, previewHash: string, options: { signal?: AbortSignal } = {},
  ): ReturnType<typeof normalizeTaskSummaryTitles> {
    return this.withDb(projectId, (db) => normalizeTaskSummaryTitles(db, previewHash, options));
  }

  acceptCandidate(projectId: string, candidateId: string, review: CandidateReview = {}, knowledge?: KnowledgeDocument): MemoryRecord & { knowledgeProposal?: MemoryKnowledgeRecord } {
    return this.withDb(projectId, (db) => db.transaction(() => {
      const memory = acceptCandidate(db, candidateId, review);
      return knowledge ? { ...memory, knowledgeProposal: proposeMemoryKnowledge(db, memory.id, knowledge) } : memory;
    })());
  }

  rejectCandidate(projectId: string, candidateId: string): MemoryCandidate {
    return this.withDb(projectId, (db) => rejectCandidate(db, candidateId));
  }

  startTask(projectId: string, goal: string, options: Parameters<typeof startTask>[2] = {}): TaskRecord {
    return this.withDb(projectId, (db) => startTask(db, goal, {...options,requestScope:projectId}));
  }

  dispatchTask(projectId: string, input: Parameters<typeof dispatchTask>[1], source?: Parameters<typeof dispatchTask>[2]) {
    if (this.projects.get(projectId).archivedAt) {
      throw new ProjectContextError("PROJECT_ARCHIVED", "请先恢复项目，再下发任务或补充指令。");
    }
    return this.withDb(projectId, db => dispatchTask(db, input, source));
  }

  // Serialize retries and routing with runner completion in the same project database.
  routePipeline(projectId: string, input: {expectedDeliveries?: ExpectedDeliveries | undefined, taskId?: string | undefined, requestId: string, text: string}) {
    if (this.projects.get(projectId).archivedAt) throw new ProjectContextError('PROJECT_ARCHIVED', '项目已归档');
    return this.withDb(projectId, db => db.transaction(() => {
      const {taskId, requestId, text} = input;
      const previous = taskId ? getTask(db, taskId) : undefined;
      if (taskId && !isPipelineTask(db, taskId)) throw new ProjectContextError('INVALID_TASK_OPTIONS','只能关联原生执行任务');
      const receipt = db.prepare('SELECT kind FROM task_instructions WHERE request_id=?').pluck().get(requestId);
      const append = !!previous && (receipt ? receipt === 'followup' : previous.status === 'in_progress');
      const args = append ? {taskId: previous!.id, requestId, text} : {
        requestId, localExecution: {mode:'new' as const},
        text: previous ? '上次任务 '+previous.id+'，请先核对其交付记录，按本轮用户要求继续修改。\n'+text : text
      };
      if (args.text.length > 4000) throw new ProjectContextError('INVALID_TASK_OPTIONS','原文超出 MCP 单条限制，未投递');
      if (append && !receipt && !taskLocalExecution(db,previous!.id)) throw new ProjectContextError('TASK_UPDATE_CONFLICT','任务尚未就绪');
      return {...dispatchTask(db,{...args,expectedDeliveries:input.expectedDeliveries},'mcp:pipeline'), append};
    }).immediate());
  }

  pipelineStopRequested(projectId: string, taskId: string) {
    return this.withDb(projectId, db => {
      if (!isPipelineTask(db, taskId)) return false;
      const task = getTask(db, taskId);
      return task.status === 'cancelled' || task.checkpoint.stage === 'paused';
    });
  }

  controlPipeline(projectId: string, taskId: string, action: 'pause'|'resume'|'cancel', requestId: string) {
    if (this.projects.get(projectId).archivedAt) throw new ProjectContextError('PROJECT_ARCHIVED', '项目已归档');
    return this.withDb(projectId, db => db.transaction(() => {
      if (!isPipelineTask(db,taskId)) throw new ProjectContextError('INVALID_TASK_OPTIONS','只允许控制原生任务');
      const task = getTask(db,taskId);
      const key = 'control:'+createHash('sha256').update(requestId).digest('hex');
      const options = {source:'mcp:control',requestId:key};
      const prior = db.prepare('SELECT payload_hash FROM task_checkpoint_requests WHERE task_id=? AND request_id=?').get(taskId,key) as {payload_hash:string}|undefined;
      const active = activeTurn(db,taskId);
      if (action === 'cancel') {
        const hash = createHash('sha256').update('cancel').digest('hex');
        if (prior && prior.payload_hash !== hash) throw new ProjectContextError('TASK_REQUEST_CONFLICT','该请求已用于其他操作');
        if (!prior) {
          cancelTask(db,taskId,{source:options.source});
          db.prepare('INSERT INTO task_checkpoint_requests (task_id,request_id,payload_hash) VALUES (?,?,?)').run(taskId,key,hash);
        }
      } else if (action === 'pause') {
        if (!prior && (task.status !== 'in_progress' || task.checkpoint.stage === 'waiting'))
          throw new ProjectContextError('TASK_TRANSITION_BLOCKED','任务已结束或仍在等待前置条件');
        checkpointTask(db,taskId,{stage:'paused',waitingReason:'用户请求暂停'},options);
      } else {
        if (!prior && (task.status !== 'in_progress' || task.checkpoint.stage !== 'paused' || active))
          throw new ProjectContextError('TASK_TRANSITION_BLOCKED','请等待原生会话确认暂停后恢复');
        checkpointTask(db,taskId,{stage:'executing',waitingReason:''},options);
        if (!prior && !db.prepare("SELECT 1 FROM task_instructions WHERE task_id=? AND status='pending'").get(taskId)) {
          dispatchTask(db,{taskId,requestId:key,text:'请核对上次执行记录和实际工作区，从暂停处继续未完成的任务，避免重复已完成的操作。'},'mcp:pipeline');
        }
      }
      const current = getTask(db,taskId);
      return {taskId,status:current.status,stage:current.checkpoint.stage,stopping:active && (current.status === 'cancelled' || current.checkpoint.stage === 'paused')};
    }).immediate());
  }

  findDispatchedTask(projectId: string, input: Parameters<typeof findDispatchedTask>[1]) {
    return this.withDb(projectId, db => findDispatchedTask(db, input));
  }

  claimTaskInstruction(projectId: string, input: Parameters<typeof claimTaskInstruction>[1], session?: ExecutionSession) {
    return this.withDb(projectId, db => claimTaskInstruction(db, input, session));
  }

  listTaskInstructions(projectId: string, taskId: string) {
    return this.withDb(projectId, db => listTaskInstructions(db, taskId));
  }

  pendingTaskInstructionCount(projectId: string, taskId?: string): number {
    return this.withDb(projectId, db => Number(taskId === undefined
      ? db.prepare("SELECT COUNT(*) FROM task_instructions WHERE status = 'pending'").pluck().get()
      : db.prepare("SELECT COUNT(*) FROM task_instructions WHERE task_id = ? AND status = 'pending'").pluck().get(taskId)));
  }

  resolveTaskInstruction(projectId: string, input: Parameters<typeof resolveTaskInstruction>[1], session?: ExecutionSession) {
    return this.withDb(projectId, db => resolveTaskInstruction(db, input, session));
  }

  setTaskSessionUrl(projectId: string, taskId: string, sessionUrl: string | null, expectedRevision: number) {
    return this.withDb(projectId, db => setTaskSessionUrl(db, taskId, sessionUrl, expectedRevision));
  }

  setTaskLocalExecution(projectId: string, taskId: string, target: LocalExecution | null, expectedRevision: number) {
    return this.withDb(projectId, db => setTaskLocalExecution(db, taskId, target, expectedRevision));
  }

  sessionExecutorMayHaveJobs(projectId: string): boolean {
    const db = this.projects.projectDatabase(projectId, { readonly: true });
    try { return sessionExecutorMayHaveJobs(db); }
    finally { db.close(); }
  }

  localSessionProvisionList(projectId: string) {
    return this.withDb(projectId, db => localSessionProvisionList(db));
  }

  localSessionProvisionReserve(projectId: string, taskId: string, leaseId: string) {
    return this.withDb(projectId, db => localSessionProvisionReserve(db, taskId, leaseId));
  }

  localSessionProvisionBind(projectId: string, taskId: string, leaseId: string, sessionId: string) {
    return this.withDb(projectId, db => localSessionProvisionBind(db, taskId, leaseId, sessionId));
  }

  localSessionProvisionRelease(projectId: string, taskId: string, leaseId: string) {
    this.withDb(projectId, db => localSessionProvisionRelease(db, taskId, leaseId));
  }

  localSessionProvisionRetryEmpty(projectId: string, taskId: string, sessionId: string): boolean {
    return this.withDb(projectId, db => localSessionProvisionRetryEmpty(db, taskId, sessionId));
  }

  sessionRunnerDiscover(projectId: string, codeTerminalProjectId: string) {
    return this.withDb(projectId, db => sessionRunnerDiscover(db, codeTerminalProjectId));
  }

  sessionRunnerReserve(projectId: string, input: Parameters<typeof sessionRunnerReserve>[1]) {
    return this.withDb(projectId, db => db.transaction(() => {
      const receipt = sessionRunnerReserve(db, input);
      if (receipt.granted && isPipelineTask(db, receipt.taskId)) {
        // Invalidate old evidence before turn/start. A delayed ACK must preserve new checkpoints.
        const { checkpoint } = getTask(db, receipt.taskId);
        const resume = db.prepare("SELECT 1 FROM task_instructions WHERE id=? AND request_id LIKE 'control:%'").get(receipt.instructionId);
        const prior=beginEvidence(db,receipt.instructionId,receipt.taskId,!!resume);
        const targets=resume || prior.repair ? checkpoint.expectedDeliveries ?? [] : prior.targets;
        registerPaths(db,receipt.taskId,this.projects.get(projectId).rootPath,targets);
        checkpointTask(db, receipt.taskId, { stage: 'executing', verification: [], deliveries: [], changedFiles:[],
          expectedDeliveries:targets,
          acceptance: (checkpoint.acceptance ?? []).map(({ criterion }) => ({ criterion, status: 'pending' })),
        }, { source: 'mcp:pipeline' });
        receipt.text += '\n\n持久任务 projectId=' + projectId + ' taskId=' + receipt.taskId +
          '。复用此任务，通过 task_checkpoint 记录实际进度。验收通过时提交 stage=acceptance、summary、changedFiles、' +
          '带证据的 acceptance、实际 verification，清空 next 和 blockers。未通过时记录待办和阻塞。' +
          '只按用户要求登记验收条件。执行回归不等于全仓零失败。改动前在同一环境记录相关测试基线和失败用例，保留用户改动。' +
          '在开始、修改、验证和修复节点更新简短 summary 和验收项。对比前后失败用例及原因，新增或受影响的失败在原轮次内修复并复测，最多两轮。' +
          '环境问题先尝试兼容命令。仅对已证明无关且非必需的旧失败，把原始结果、基线证据及排除原因记录在 risks 和 summary，verification 保留必要验证的真实结果。禁止把失败写成通过。' +
          '证据不足时保留产物，提交 stage=acceptance、待核实项和 blockers。用户要求等待验收时将唯一剩余验收条件“等待用户验收”列为 pending，保持验收阶段。' +
          '纯追问只解释原任务，查看 task_instruction status 的 previousEvidence 或 task_history，勿重做、增加验收条件或用历史证据通过新改动。' +
          '在执行前按本轮目标用 expectedDeliveries 登记交付清单，例如 [{"kind":"artifact","path":"dist/app.exe","launch":true},{"kind":"commit","push":{"remote":"origin","branch":"main"}}]。只登记用户实际要求。' +
          'requirement 表示必须交付的类型，请保留该项并在动手前补齐具体 source 或 artifact 路径。当前已登记目标为'+JSON.stringify(targets)+'。'+
          '改动前用 task_checkpoint 的 expectedDeliveries 登记每个源码路径，例如 [{"kind":"source","path":"src/app.ts"}]，追加时保留已有目标。只申报实际变化，已满足时说明证据。verification.command 必须逐条照录本轮实际执行的完整命令。' +
          'changedFiles 填项目相对文件路径。交付本轮生成的产物、删除文件或提交代码时，在 deliveries 列出全部对应凭据，' +
          '例如 [{"kind":"artifact","path":"dist/app.exe"},{"kind":"deleted","path":"old.ts"},{"kind":"commit","revision":"完整 HEAD 哈希"}]。' +
          '需启动验收时产物附 launchCommand 并在 verification 记录包含该路径的实际启动命令与观察结果。要求推送时提交附同一 push，在 verification 记录 git ls-remote --heads origin refs/heads/main（替换实际远端和分支），summary 只填对应输出行。' +
          'MCP 在本轮成功回写后核对验收并关闭任务，无需调用 task_complete 或领取指令。';
      }
      return receipt;
    }).immediate());
  }

  sessionRunnerAck(projectId: string, input: Parameters<typeof sessionRunnerAck>[1]) {
    return this.withDb(projectId, db => sessionRunnerAck(db, input));
  }

  sessionRunnerFinish(projectId: string, input: Parameters<typeof sessionRunnerFinish>[1]) {
    return this.withDb(projectId, db => db.transaction(() => {
      const id = db.prepare("SELECT task_id FROM task_instructions WHERE id=? AND status='claimed'")
        .pluck().get(input.instructionId) as string | undefined;
      const receipt = sessionRunnerFinish(db, input);
      if (id && receipt.state === 'completed' && isPipelineTask(db, id)) {
        recordCommands(db,input.instructionId,input.observedCommands??[]);
        const task = getTask(db, id);
        const { checkpoint } = task;
        if (checkpoint.stage === 'paused' || checkpoint.stage === 'waiting' || checkpoint.blockers.length ||
            db.prepare("SELECT 1 FROM task_instructions WHERE task_id=? AND status IN ('pending','claimed')").get(id)) return receipt;
        // A requested human review is a valid handoff, not a failed turn.
        if (awaitingNativeReview(db,task)) return receipt;
        const reject=(reason:string)=>{
          const proof=evidence(db,input.instructionId);
          const targets=checkpoint.expectedDeliveries??[];
          const instruction=db.prepare('SELECT text FROM task_instructions WHERE id=?').pluck().get(input.instructionId) as string;
          const unsafe=/push|deploy|publish|release|upload|send|delete|推送|发布|部署|上传|发送|删除|投递|上线/i;
          if(!proof.repair && proof.commands.size && targets.length && targets.every(t=>t.kind==='source'||t.kind==='artifact'||t.kind==='requirement') &&
             !checkpoint.deliveries?.some(t=>t.kind!=='artifact') && !unsafe.test(task.goal+' '+instruction) &&
             !input.observedCommands?.some(item=>unsafe.test(item.command))){
            const retry=dispatchTask(db,{taskId:id,requestId:'repair:'+input.instructionId,
              text:'仅修复本地验收问题一次，保留现有改动，重新验证，禁止推送、部署或其他外部操作。'+reason.slice(0,1200)},'mcp:pipeline');
            db.prepare('INSERT INTO native_instruction_evidence(instruction_id,baseline,repair) VALUES (?,?,1)')
              .run(retry.instruction.id,JSON.stringify(proof.baseline));
            checkpointTask(db,id,{stage:'executing',summary:'已安排一次本地整改。'+reason,blockers:[]},{source:'mcp:pipeline'});
          }else checkpointTask(db,id,{stage:'acceptance',blockers:[reason]},{source:'mcp:pipeline'});
        };
        const missing = completionIssues(checkpoint);
        if (!checkpoint.verification.length) missing.push('缺少实际验证记录');
        if (checkpoint.stage !== 'acceptance') missing.push('未提交验收阶段');
        if (missing.length) {
          reject('会话已结束，尚未通过验收。' + missing.join(' '));
        } else {
          try {
            generateTaskCandidates(db, completeTask(db, id, undefined, {
              source: 'mcp:pipeline', projectRoot: this.projects.get(projectId).rootPath,
            }));
          } catch (error) {
            // Commit the terminal receipt even when a declared delivery is missing.
            if (!(error instanceof ProjectContextError) || error.code !== 'TASK_ACCEPTANCE_REQUIRED') throw error;
            reject('交付核验未通过，' + error.message);
          }
        }
      }
      return receipt;
    }).immediate());
  }

  checkpoint(projectId: string, taskId: string, checkpoint: TaskCheckpointPatch, options: Parameters<typeof checkpointTask>[3] = {}): TaskRecord {
    return this.withDb(projectId, db => db.transaction(()=>{
      const task=checkpointTask(db,taskId,checkpoint,options);
      if(checkpoint.expectedDeliveries?.length && isPipelineTask(db,taskId))
        registerPaths(db,taskId,this.projects.get(projectId).rootPath,task.checkpoint.expectedDeliveries??[]);
      return task;
    }).immediate());
  }

  completeTask(projectId: string, taskId: string, checkpoint?: TaskCheckpointPatch, options: Parameters<typeof completeTask>[3] = {}): TaskRecord {
    return this.withDb(projectId, (db) => {
      const task = completeTask(db, taskId, checkpoint, {...options, projectRoot:this.projects.get(projectId).rootPath});
      generateTaskCandidates(db, task);
      return task;
    });
  }

  cancelTask(projectId: string, taskId: string, options: Parameters<typeof cancelTask>[2] = {}): TaskRecord {
    return this.withDb(projectId, (db) => cancelTask(db, taskId, options));
  }

  reopenTask(projectId: string, taskId: string, reason: string, options: Parameters<typeof reopenTask>[3] = {}): TaskRecord {
    return this.withDb(projectId, db => reopenTask(db, taskId, reason, options));
  }

  tasks(projectId: string, status = "in_progress", limit = 20): TaskRecord[] {
    return this.withDb(projectId, (db) => listTasks(db, status, limit));
  }

  task(projectId: string, taskId: string): TaskRecord {
    return this.withDb(projectId, (db) => getTask(db, taskId));
  }

  taskDetail(projectId: string, taskId: string) {
    return this.withDb(projectId, db => this.readTaskDetail(db, taskId));
  }

  readTaskDetail(db: SqliteDatabase, taskId: string, blockedBy: string[] = []) {
    return db.transaction(() => {
      const task = taskDetail(db,taskId);
      const instructions = listTaskInstructions(db,taskId);
      const pipeline = isPipelineTask(db,taskId);
      const previous = pipeline && instructions.length>1 ? previousEvidence(db,taskId) : undefined;
      const {current,unresolved} = summarizeVerification(task.checkpoint.verification);
      const detail = {
        ...task,
        verificationSummary:{total:current.length,unresolved},
        ...(pipeline && activeTurn(db,taskId) &&
          (task.status === 'cancelled' || task.checkpoint.stage === 'paused') && {stopping:true}),
        instructions,
        ...(pipeline && {progress:nativeProgress(this.storageRoot,task,instructions,db)}),
        ...(pipeline && instructions[0]?.deliveryStatus==='completed' && awaitingNativeReview(db,task) && {awaitingUser:true}),
        ...(previous && {previousEvidence:previous}),
        sessionUrl: taskSessionUrl(db, taskId),
        localExecution: taskLocalExecution(db, taskId),
      };
      const executor = executorHealth(this.storageRoot);
      return {...detail, executor, ...(pipeline && {execution:executionState(detail,executor.state,blockedBy)})};
    })();
  }

  queryTasks(input: TaskQueryInput = {}) {
    return queryWorkspaceTasks(this.projects.list(true), (projectId) => this.projects.projectDatabase(projectId), input);
  }

  queryTaskSummaries(input: TaskQueryInput = {}) {
    return queryWorkspaceTaskSummaries(this.projects.list(true), (projectId) => this.projects.projectDatabase(projectId), input);
  }

  taskHistory(projectId: string, taskId: string, options: { limit?: number; offset?: number } = {}) {
    return this.withDb(projectId, (db) => listTaskHistory(db, taskId, options));
  }

  source(projectId: string, sourceId: string): Record<string, unknown> {
    return this.withDb(projectId, (db) => {
      const source = db.prepare("SELECT * FROM sources WHERE id = ?").get(sourceId) as Record<string, unknown> | undefined;
      if (!source) throw new ProjectContextError("SOURCE_NOT_FOUND", `Unknown source: ${sourceId}`);
      const chunks = db.prepare(
        "SELECT id, content, start_line, end_line FROM chunks WHERE source_id = ? ORDER BY start_line",
      ).all(sourceId);
      return { source, chunks };
    });
  }

  context(projectId: string, task: string, budgetTokens = DEFAULT_CONTEXT_BUDGET_TOKENS, semantic: SearchHit[] = []): ProjectContext {
    const project = this.projects.get(projectId);
    const userMemories = this.userMemoryService.applicable(project, task);
    return this.withDb(projectId, (db) => buildProjectContext(db, project, task, budgetTokens, userMemories, semantic));
  }

  /** health with bounded lists (protected files, changes, the last run), small enough for an MCP response. */
  healthOverview(projectId: string): Record<string, unknown> {
    const health = this.health(projectId);
    const vcsState = briefVcsState(health.vcsState as Record<string, string>);
    return {
      ...withBriefProtection(health), vcsState, gitState: vcsState,
      lastIndexRun: briefIndexRun(health.lastIndexRun as Record<string, unknown> | null),
    };
  }

  health(projectId: string): Record<string, unknown> {
    return this.withDb(projectId, (db) => {
      const vcsState = readVersionControlState(db);
      return {
        project: this.projects.get(projectId),
        sources: scalar(db, "SELECT COUNT(*) FROM sources"),
        chunks: scalar(db, "SELECT COUNT(*) FROM chunks"),
        symbols: scalar(db, "SELECT COUNT(*) FROM symbols"),
        relations: scalar(db, "SELECT COUNT(*) FROM relations"),
        codeIntelligence: symbolCoverage(db.prepare("SELECT path FROM sources").pluck().all() as string[]),
        memories: rowsToObject(db, "SELECT status, COUNT(*) AS count FROM memories GROUP BY status"),
        candidates: rowsToObject(db, "SELECT status, COUNT(*) AS count FROM memory_candidates GROUP BY status"),
        tasks: rowsToObject(db, "SELECT status, COUNT(*) AS count FROM tasks GROUP BY status"),
        schemaVersion: db.pragma("user_version", { simple: true }),
        vcsState,
        gitState: vcsState,
        contentProtection: readContentProtection(db),
        lastIndexRun: db.prepare("SELECT * FROM index_runs ORDER BY started_at DESC LIMIT 1").get() ?? null,
      };
    });
  }

  portrait(projectId: string): Record<string, unknown> {
    return this.withDb(projectId, (db) => {
      const vcsState = readVersionControlState(db);
      const vcsCapturedAt = db.prepare("SELECT MAX(captured_at) FROM git_state").pluck().get() ?? null;
      const sources = db.prepare(`
        SELECT path, kind, size_bytes AS sizeBytes, indexed_at AS indexedAt
        FROM sources
        ORDER BY size_bytes DESC, path ASC
      `).all() as Array<{ path: string; kind: string; sizeBytes: number; indexedAt: string }>;
      const fileTypes = new Map<string, { count: number; bytes: number }>();
      for (const source of sources) {
        const extension = extname(source.path).toLowerCase() || "[no extension]";
        const current = fileTypes.get(extension) ?? { count: 0, bytes: 0 };
        current.count += 1;
        current.bytes += source.sizeBytes;
        fileTypes.set(extension, current);
      }
      return {
        project: this.projects.get(projectId),
        health: {
          sources: sources.length,
          chunks: scalar(db, "SELECT COUNT(*) FROM chunks"),
          symbols: scalar(db, "SELECT COUNT(*) FROM symbols"),
          relations: scalar(db, "SELECT COUNT(*) FROM relations"),
          schemaVersion: db.pragma("user_version", { simple: true }),
          // The workbench polls the portrait every 1.5 s and does not show the skipped-file list.
          contentProtection: briefContentProtection(readContentProtection(db)),
          lastIndexRun: db.prepare("SELECT * FROM index_runs ORDER BY started_at DESC LIMIT 1").get() ?? null,
        },
        storage: storageSummary(db),
        statuses: {
          memories: rowsToObject(db, "SELECT status, COUNT(*) AS count FROM memories GROUP BY status"),
          candidates: rowsToObject(db, "SELECT status, COUNT(*) AS count FROM memory_candidates GROUP BY status"),
          tasks: rowsToObject(db, "SELECT status, COUNT(*) AS count FROM tasks GROUP BY status"),
        },
        vcsState,
        vcsCapturedAt,
        gitState: vcsState,
        gitCapturedAt: vcsCapturedAt,
        fileTypes: [...fileTypes.entries()]
          .map(([extension, totals]) => ({ extension, ...totals }))
          .sort((left, right) => right.count - left.count || right.bytes - left.bytes)
          .slice(0, 10),
        primarySources: sources.slice(0, 8),
        recentMemories: listMemories(db, "active", 6, "exclude"),
        taskSummaries: listMemories(db, "active", 6, "only"),
        staleMemories: listMemories(db, "stale", 6),
        activeTasks: listTasks(db, "in_progress", 6),
        completedTasks: listTasks(db, "completed", 4),
        pendingCandidates: listCandidates(db, "pending", 6),
        knowledgeCandidates: listCandidates(db, "pending", 6, "exclude"),
        taskSummaryCandidates: listCandidates(db, "pending", 6, "only"),
        watch: this.watchList().find((item) => item.projectId === projectId) ?? null,
      };
    });
  }

  graphOverview(projectId: string, options: GraphOptions = {}): Record<string, unknown> {
    return this.withDb(projectId, (db) => graphOverview(db, options));
  }

  memoryGraph(projectId: string, options: MemoryGraphOptions = {}) {
    return this.withDb(projectId, (db) => memoryGraph(db, options));
  }

  memoryGraphNode(projectId: string, nodeId: string, options: { includeInactive?: boolean; includeSummaries?: boolean } = {}) {
    return this.withDb(projectId, (db) => memoryGraphNode(db, nodeId, options));
  }

  graphNeighbors(
    projectId: string,
    nodeId: string,
    options: GraphOptions & { depth?: number } = {},
  ): Record<string, unknown> {
    return this.withDb(projectId, (db) => graphNeighbors(db, nodeId, options));
  }

  graphSearch(projectId: string, query: string, limit = 20): Record<string, unknown> {
    return this.withDb(projectId, (db) => graphSearch(db, query, limit));
  }

  graphNode(projectId: string, nodeId: string): Record<string, unknown> {
    return this.withDb(projectId, (db) => graphNodeDetails(db, nodeId));
  }

  async doctor(projectId: string, repair = false) {
    const project = this.projects.get(projectId);
    return this.withDbAsync(projectId, (db) => doctorProject(db, project, repair));
  }

  storageUsage(projectId: string) {
    return this.withDb(projectId, (db) => ({
      ...databaseUsage(db), policy: maintenanceSettings(db),
      cleanupHistory: cleanupHistory(db), recentIndexRuns: recentIndexRuns(db),
    }));
  }

  /** storageUsage without saved logs and details, small enough for an MCP response. */
  storageOverview(projectId: string) {
    return this.withDb(projectId, (db) => ({
      ...databaseUsage(db), policy: maintenanceSettings(db),
      cleanupHistory: briefHistory(cleanupHistory(db)), recentIndexRuns: recentIndexRuns(db).map(briefRun),
    }));
  }

  indexLogs(projectId: string, options: z.input<typeof indexLogQuerySchema> = {}) {
    return this.withDb(projectId, (db) => listIndexRuns(db, options));
  }

  cleanupProject(projectId: string, options: CleanupOptions & { confirmProjectId?: string | undefined } = {}) {
    this.projects.get(projectId);
    if (options.dryRun === false && options.confirmProjectId !== projectId) {
      throw new ProjectContextError("CLEANUP_CONFIRMATION_REQUIRED", "Pass the exact project ID to confirm database cleanup.");
    }
    if (options.dryRun === false && (activeIndexes.has(projectId) || activeMigrations.has(projectId))) {
      throw new ProjectContextError("INDEX_ALREADY_RUNNING", "Wait for the active index run to finish before database cleanup.");
    }
    return this.withDb(projectId, (db) => cleanupDatabase(db, options));
  }

  maintenanceSettings(projectId: string) {
    return this.withDb(projectId, (db) => maintenanceSettings(db));
  }

  setMaintenanceSettings(projectId: string, policy: z.input<typeof maintenancePolicySchema>) {
    return this.withDb(projectId, (db) => setMaintenancePolicy(db, policy));
  }

  async backup(projectId: string, destination: string) {
    return this.withDbAsync(projectId, (db) => backupProjectDatabase(db, destination, this.allowedOutputRoots));
  }

  indexMigrationPreview(projectId: string) {
    return this.withDb(projectId, (db) => indexMigrationPreview(db));
  }

  assertProjectMigrationIdle(projectId: string): void {
    this.projects.get(projectId);
    if (activeIndexes.has(projectId) || activeMigrations.has(projectId)) {
      throw new ProjectContextError("INDEX_ALREADY_RUNNING", "请等待当前索引或升级完成，再启动后台任务。");
    }
  }

  async migrationSpaceCheck(projectId: string, mode: MigrationMode = "upgrade") {
    const usage = this.storageUsage(projectId);
    return checkMigrationSpace({ ...usage, backupDirectory: join(this.allowedOutputRoots[0]!, "backups"), mode });
  }

  async compactProjectIndex(projectId: string) {
    this.projects.get(projectId);
    if (activeIndexes.has(projectId) || activeMigrations.has(projectId)) {
      throw new ProjectContextError("INDEX_ALREADY_RUNNING", "请等待当前索引或升级完成后再回收空间。");
    }
    activeMigrations.add(projectId);
    let phase = "preflight";
    let spaceCheck: MigrationSpaceCheck | undefined;
    try {
      const before = this.storageUsage(projectId);
      spaceCheck = await this.migrationSpaceCheck(projectId, "compact");
      if (!spaceCheck.sufficient) throw new Error("可用磁盘空间不足或无法验证，尚未开始空间回收。请检查空间预检中的路径。");
      phase = "compaction";
      const warnings: string[] = [];
      let vacuumCompleted = false;
      let checkpointBusy = false;
      // Deliberately bypass cleanupDatabase: retry must not back up, reindex or prune logs.
      this.withDb(projectId, db => {
        try {
          const checkpoint = db.pragma("wal_checkpoint(TRUNCATE)") as Array<{ busy: number }>;
          checkpointBusy = checkpoint.some(row => row.busy !== 0);
          if (!checkpointBusy) {
            // As in cleanupDatabase: after this rewrite, later reclamation runs in short steps.
            db.pragma("auto_vacuum = INCREMENTAL");
            db.exec("VACUUM");
            vacuumCompleted = true;
            phase = "checkpoint";
            checkpointBusy = (db.pragma("wal_checkpoint(TRUNCATE)") as Array<{ busy: number }>).some(row => row.busy !== 0);
          }
          if (checkpointBusy) warnings.push("其他数据库连接正在占用 WAL，空间回收尚未完成，请等待其他 MCP 或 Web 进程空闲后重试。");
        } catch (error) { warnings.push(migrationFailureMessage(error)); }
      });
      const after = this.storageUsage(projectId);
      const completed = vacuumCompleted && !checkpointBusy && warnings.length === 0;
      return {
        projectId, status: completed ? "completed" : "partial", warnings, before, after,
        reclaimedBytes: Math.max(0, before.totalBytes - after.totalBytes), byteChange: after.totalBytes - before.totalBytes,
        canRetryCompaction: !completed, phase: completed ? "completed" : phase, spaceCheck,
        vacuumCompleted, checkpointBusy,
      };
    } catch (error) {
      throw new ProjectContextError("INDEX_COMPACTION_FAILED", `空间回收未完成（${migrationPhaseLabel(phase)}）：${migrationFailureMessage(error)}`, {
        phase, spaceCheck, backupDestination: null, backupCompleted: false, ignoreRulesSaved: false, indexCompleted: false, canRetryCompaction: true,
      });
    } finally { activeMigrations.delete(projectId); }
  }

  async optimizeProjectIndex(projectId: string, excludeDirectories: string[] = []): Promise<Record<string, unknown>> {
    const project = this.projects.get(projectId);
    if (activeIndexes.has(projectId) || activeMigrations.has(projectId)) {
      throw new ProjectContextError("INDEX_ALREADY_RUNNING", "Wait for the active index run or migration to finish before migration.");
    }
    activeMigrations.add(projectId);
    let backupDestination: string | undefined;
    let backupCompleted = false;
    let ignoreRulesSaved = false;
    let indexCompleted = false;
    let phase = "validation";
    let spaceCheck: MigrationSpaceCheck | undefined;
    try {
      const selectedDirectories = [...new Set(excludeDirectories)];
      if (selectedDirectories.length) {
        const available = new Set(this.indexMigrationPreview(projectId).directories.map((item) => item.path));
        if (selectedDirectories.some((path) => !available.has(path) || !safeMigrationDirectory(path))) {
          throw new ProjectContextError("INVALID_MIGRATION_EXCLUSION", "Select only directories listed in the current index migration preview.");
        }
      }
      const before = this.storageUsage(projectId);
      phase = "preflight";
      spaceCheck = await this.migrationSpaceCheck(projectId);
      if (!spaceCheck.sufficient) throw new Error("可用磁盘空间不足或无法验证，尚未创建备份或修改忽略规则。请检查空间预检中的路径。");
      const destination = join(this.allowedOutputRoots[0]!, "backups", `${project.id}-pre-index-migration-${Date.now()}-${randomUUID()}.db`);
      backupDestination = destination;
      phase = "backup";
      const backup = await this.backup(projectId, destination);
      backupCompleted = true;
      let retainedBackupBytes = (await stat(destination)).size;
      phase = "ignore_rules";
      if (selectedDirectories.length) {
        const original = (await this.readProjectIgnore(projectId)).content;
        const addedRules = selectedDirectories.map((path) => `/${path}/**`);
        const content = `${original.replace(/\r\n?/g, "\n")}\n\n# Directories excluded by index migration (source files are preserved)\n${addedRules.join("\n")}\n`;
        validateProjectIgnore(content);
        const target = join(project.rootPath, ".project-context-ignore");
        const temporary = join(project.rootPath, `.project-context-ignore.${randomUUID()}.tmp`);
        try {
          await writeFile(temporary, content, { encoding: "utf8", flag: "wx" });
          await rename(temporary, target);
          ignoreRulesSaved = true;
        } finally {
          await rm(temporary, { force: true }).catch(() => undefined);
        }
      }
      phase = "index";
      const index = await this.indexInternal(projectId);
      indexCompleted = index.errors.length === 0;
      phase = "compaction";
      const cleanup = this.withDb(projectId, (db) => cleanupDatabase(db, { dryRun: false, vacuum: true, retentionDays: 30 }));
      // Read again after cleanup closes its connection and persists its final history entry.
      const after = this.storageUsage(projectId);
      const warnings = cleanup.warnings.map(migrationFailureMessage);
      if (index.errors.length) warnings.push(`Index migration encountered ${index.errors.length} file error(s); review index.errors and retry.`);
      if (!cleanup.vacuumCompleted) warnings.push("Database compaction did not complete; retry space reclamation when other connections are idle.");
      if (cleanup.checkpointBusy) warnings.push("WAL truncation is pending because another database connection is active.");
      let completed = index.errors.length === 0 && cleanup.vacuumCompleted && !cleanup.checkpointBusy && warnings.length === 0;
      let integrity: string | null = null;
      let backupStatus: "deleted" | "retained" = "retained";
      let backupDeletedBytes = 0;
      phase = !indexCompleted ? "index" : cleanup.checkpointBusy ? "checkpoint" : "compaction";
      if (completed) {
        phase = "integrity";
        try {
          integrity = this.withDb(projectId, db => String(db.pragma("quick_check", { simple: true })));
          if (integrity !== "ok") {
            completed = false;
            warnings.push(`升级后的数据库完整性检查未通过，保留迁移备份：${integrity}`);
          }
        } catch (error) {
          completed = false;
          warnings.push(`无法完成数据库完整性检查，保留迁移备份：${migrationFailureMessage(error)}`);
        }
      }
      if (completed) {
        phase = "backup_cleanup";
        try {
          // This exact path was created by this invocation. Never scan or prune historical backups.
          const backupBytes = (await stat(destination)).size;
          await rm(destination);
          backupDeletedBytes = backupBytes;
          retainedBackupBytes = 0;
          backupStatus = "deleted";
          phase = "completed";
        } catch (error) {
          completed = false;
          warnings.push(`索引和压缩已完成，但本次迁移备份未能删除，请检查备份路径：${migrationFailureMessage(error)}`);
        }
      }
      return {
        projectId, status: completed ? "completed" : "partial", warnings: [...new Set(warnings)],
        backup, backupDestination, backupStatus, backupDeletedBytes, retainedBackupBytes, integrity, index, cleanup, before, after,
        reclaimedBytes: Math.max(0, before.totalBytes - after.totalBytes),
        byteChange: after.totalBytes - before.totalBytes,
        excludeDirectories: selectedDirectories, ignoreRulesSaved, backupCompleted, indexCompleted, phase, spaceCheck,
        canRetryCompaction: indexCompleted && (!cleanup.vacuumCompleted || cleanup.checkpointBusy),
        notes: [
          "Reclaimed bytes compare the active database, WAL and SHM across the entire migration; retained backups are excluded.",
          backupStatus === "deleted" ? "本次临时迁移备份在完整升级和完整性检查成功后已删除；历史及手工备份不受影响。" : "本次迁移备份保留以便恢复；仅重试空间回收不会自动删除历史备份。",
          ...(ignoreRulesSaved ? ["Selected directory exclusions were saved to .project-context-ignore; source files were preserved."] : []),
        ],
      };
    } catch (error) {
      if (phase === "validation") throw error;
      throw new ProjectContextError("INDEX_MIGRATION_FAILED", `索引升级未完成（${migrationPhaseLabel(phase)}）：${migrationFailureMessage(error)}`, {
        phase, backupDestination: backupDestination ?? null, backupCompleted, ignoreRulesSaved, indexCompleted, spaceCheck,
        canRetryCompaction: indexCompleted,
        recovery: backupCompleted ? "已完成的数据库备份仍保留。索引已成功更新时可仅重试空间回收；否则检查已保存的忽略规则后再升级。" : "备份尚未完成，请保留当前数据库，释放空间后重试。",
      });
    } finally {
      activeMigrations.delete(projectId);
    }
  }

  async encryptedBackup(projectId: string, destination: string, passphraseEnv: string) {
    const passphrase = readPassphraseEnvironment(passphraseEnv);
    return this.withDbAsync(projectId, (db) => backupEncrypted(
      db,
      destination,
      this.allowedOutputRoots,
      passphrase,
    ));
  }

  async encryptedRestore(input: {
    source: string;
    passphraseEnv: string;
    root?: string;
    name?: string;
    projectId?: string;
    confirmProjectId?: string;
  }): Promise<Record<string, unknown>> {
    const passphrase = readPassphraseEnvironment(input.passphraseEnv);
    const decrypted = await decryptBackupToTemporary(input.source, this.allowedOutputRoots, passphrase);
    try {
      return await this.restoreProject({
        source: decrypted.temporary,
        ...(input.root ? { root: input.root } : {}),
        ...(input.name ? { name: input.name } : {}),
        ...(input.projectId ? { projectId: input.projectId } : {}),
        ...(input.confirmProjectId ? { confirmProjectId: input.confirmProjectId } : {}),
      });
    } finally {
      await rm(decrypted.temporary, { force: true });
    }
  }

  async export(projectId: string, outputDirectory: string) {
    const project = this.projects.get(projectId);
    return this.withDbAsync(projectId, (db) => exportProject(db, project, outputDirectory, this.allowedOutputRoots));
  }

  async exportPack(projectId: string, destination: string, options: { userMemoryIds?: string[]; includeSourceExcerpts?: boolean } = {}) {
    await this.watchFlush(projectId);
    const project = this.projects.get(projectId);
    const registry = openDatabase(join(this.storageRoot, "registry.db"));
    try {
      return await this.withDbAsync(projectId, db => exportKnowledgePack({
        db, registry, project, destination, allowedRoots: this.allowedOutputRoots, ...options,
      }));
    } finally { registry.close(); }
  }

  inspectPack(source: string) { return inspectKnowledgePack(source, this.allowedOutputRoots); }

  configureRemote(name: string, target: RemoteTarget) { return saveRemoteTarget(this.storageRoot, name, target); }
  remoteTarget(name: string) { return loadRemoteTarget(this.storageRoot, name); }
  remoteTargets() { return listRemoteTargets(this.storageRoot); }
  configureSync(projectId: string, input: { syncId: string; remoteName: string }) { return configureProjectSync(this, projectId, input); }
  syncStatus(projectId: string) {
    const status = this.withDb(projectId, db => syncStatus(db));
    if (!status.configured) return status;
    const registry = openDatabase(join(this.storageRoot, "registry.db"));
    try {
      const hasOutbox = registry.prepare("SELECT 1 FROM sqlite_master WHERE name='sync_rule_outbox'").get();
      const pendingRules = hasOutbox ? Number(registry.prepare("SELECT COUNT(*) FROM sync_rule_outbox WHERE project_id=?").pluck().get(projectId)) : 0;
      return { ...status, pendingRules, state: status.conflicts ? "conflict" : status.pending || pendingRules ? "pending" : status.state };
    } finally { registry.close(); }
  }
  syncConflicts(projectId: string) { return this.withDb(projectId, db => syncConflicts(db)); }
  syncPush(projectId: string) { return transferSync(this, projectId, "push"); }
  syncPull(projectId: string) { return transferSync(this, projectId, "pull"); }
  resolveSyncConflict(projectId: string, table: typeof SYNC_TABLES[number], entity: string, chosenEventId: string) {
    return this.withDbAsync(projectId, async db => {
      const result = await resolveSyncConflict(db, table, entity, chosenEventId);
      const state = syncStatus(db);
      if (table === "user_memories" && state.configured) {
        const registry = openDatabase(join(this.storageRoot, "registry.db"));
        try { applyRuleProjection(registry, db, projectId, state.syncId); } finally { registry.close(); }
      }
      return result;
    });
  }
  backupRemote(projectId: string, remoteName: string, options: { userMemoryIds?: string[]; includeSourceExcerpts?: boolean } = {}) {
    return backupRemote(this, projectId, remoteName, options);
  }
  restoreRemote(remoteName: string, key: string, directory: string) { return restoreRemote(this, remoteName, key, directory); }
  remoteBackupHistory(projectId: string) {
    this.projects.get(projectId);
    return remoteBackupHistory(this.storageRoot, projectId);
  }

  restorePack(source: string, directory: string) {
    return restoreKnowledgePack(source, directory, this.allowedOutputRoots);
  }

  async importPackRules(projectId: string, source: string, options: ImportRuleOptions = {}) {
    const registry = openDatabase(join(this.storageRoot, "registry.db"));
    try { return await this.withDbAsync(projectId, db => importPackRules(registry, db, projectId, source, this.allowedOutputRoots, options)); }
    finally { registry.close(); }
  }

  async exportEncryptedPack(projectId: string, destination: string, passphraseEnv: string,
    options: { userMemoryIds?: string[]; includeSourceExcerpts?: boolean } = {}) {
    const passphrase = readPassphraseEnvironment(passphraseEnv);
    const target = await authorizeOutputPath(destination, this.allowedOutputRoots);
    await mkdir(dirname(target), { recursive: true });
    const temporary = await mkdtemp(join(dirname(target), ".encrypted-pack-"));
    try {
      const plaintext = join(temporary, "knowledge.pcmp");
      const manifest = await this.exportPack(projectId, plaintext, options);
      const result = await encryptPortableFile(plaintext, target, this.allowedOutputRoots, passphrase);
      return { ...result, manifest, cipher: "aes-256-gcm" as const };
    } finally { await rm(temporary, { recursive: true, force: true }); }
  }

  async restoreEncryptedPack(source: string, directory: string, passphraseEnv: string) {
    const passphrase = readPassphraseEnvironment(passphraseEnv);
    const decrypted = await decryptBackupToTemporary(source, this.allowedOutputRoots, passphrase);
    try { return await this.restorePack(decrypted.temporary, directory); }
    finally { await rm(decrypted.temporary, { force: true }); }
  }

  close(): void {
    this.userMemoryService.close();
    this.projects.close();
  }

  private withDb<T>(projectId: string, callback: (db: SqliteDatabase) => T): T {
    const db = this.projects.projectDatabase(projectId);
    try {
      return callback(db);
    } finally {
      db.close();
    }
  }

  private async withDbAsync<T>(
    projectId: string,
    callback: (db: SqliteDatabase) => Promise<T>,
  ): Promise<T> {
    const db = this.projects.projectDatabase(projectId);
    try {
      return await callback(db);
    } finally {
      db.close();
    }
  }
}

function migrationPhaseLabel(phase: string): string {
  return ({ preflight: "空间检查", backup: "数据库备份", ignore_rules: "保存忽略规则", index: "更新索引", compaction: "压缩数据库", checkpoint: "回收 WAL", integrity: "检查数据库完整性", backup_cleanup: "清理本次迁移备份", completed: "完成" } as Record<string, string>)[phase] ?? phase;
}

function validateProjectIgnore(content: string): void {
  if (Buffer.byteLength(content, "utf8") > 60_000 || content.includes("\0")) {
    throw new ProjectContextError("INVALID_PROJECT_IGNORE", "Project ignore rules are invalid or too large.");
  }
}

function safeMigrationDirectory(path: string): boolean {
  return path.length > 0 && !path.startsWith("/") && !path.endsWith("/") &&
    !/[\\*?!#\[\]\r\n\0]/.test(path) &&
    path.split("/").every((part) => part !== "" && part !== "." && part !== ".." && part === part.trim());
}

const activeMigrations = new Set<string>();
const activeIndexes = new Set<string>();
const disabledWatches = new Set<string>();
const preparations = new Map<string, { run: ReturnType<ProjectContextApp["index"]>; verifyContent: boolean }>();
const projectWatches = new ProjectWatchService(async (projectId, changedAt, signal, changedPaths, trigger) => {
  // An outdated process stops watching altogether; its client restarts it on the new build.
  if (processFreshness.codeChanged()) {
    projectWatches.stopAll();
    return;
  }
  const app = await ProjectContextApp.create();
  try {
    // A metadata-only walk may miss same-size edits with restored timestamps.
    const options = { signal, changedPaths, trigger };
    const result = changedAt ? await app.index(projectId, options, changedAt) : await app.index(projectId, options);
    if (result?.metrics?.changedPaths && result.errors.some(error => error.kind === "file-processing")) {
      throw new ProjectContextError("INDEX_FAILED", "File update failed during watch indexing.");
    }
  } catch (error) {
    if (!isOutdatedProcessError(error)) throw error;
    projectWatches.stopAll();
  } finally {
    app.close();
  }
});

export function stopAllProjectWatches(): void {
  projectWatches.stopAll();
  disabledWatches.clear();
  preparations.clear();
}

function scalar(db: SqliteDatabase, sql: string): number {
  return (db.prepare(sql).pluck().get() as number | undefined) ?? 0;
}

function rowsToObject(db: SqliteDatabase, sql: string): Record<string, number> {
  const rows = db.prepare(sql).all() as Array<{ status: string; count: number }>;
  return Object.fromEntries(rows.map((row) => [row.status, row.count]));
}

function readVersionControlState(db: SqliteDatabase): Record<string, string> {
  const rows = db.prepare("SELECT key, value FROM git_state").all() as Array<{ key: string; value: string }>;
  return Object.fromEntries(rows.map((row) => [row.key, row.value]));
}

function indexedSourceChanges(
  db: SqliteDatabase,
  writes: IndexedWrite[],
): IndexedSourceChange[] {
  if (!writes.length) return [];
  // Candidate generation filters by path first. Read only qualifying documents via chunks_source_id_idx.
  const chunks = db.prepare("SELECT content FROM chunks WHERE source_id = ? ORDER BY start_line").pluck();
  return writes.map(({ sourceId, path, previousHash, currentHash }) => ({
    path, previousHash, currentHash,
    get content() { return (chunks.all(sourceId) as string[]).join("\n"); },
  }));
}
