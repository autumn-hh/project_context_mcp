import { lstat, readFile, readdir, realpath, stat } from "node:fs/promises";
import { isUtf8 } from "node:buffer";
import { join } from "node:path";
import type { Ignore } from "ignore";
import type { SqliteDatabase } from "../storage/database.js";
import type { ProjectRecord } from "../projects/project-service.js";
import { createId, nowIso, sha256 } from "../shared/ids.js";
import {
  CONTENT_RULES_FINGERPRINT,
  redactLikelySecretLines,
  detectKind,
  isCandidateTextFile,
  isGeneratedTextArtifact,
  isLowRelevanceSourcePath,
  isSensitivePath,
  projectIgnoreRules, PROJECT_IGNORE_FILES,
} from "./file-policy.js";
import { analyzeCode, CODE_ANALYSIS_VERSION, type CodeAnalysis } from "../code-intelligence/tree-sitter-analyzer.js";
import { analysisLanguage, ANALYZER_VERSIONS, type AnalysisLanguage } from "../code-intelligence/languages.js";
import { independentDocument, planTargetUpdate, rebuildRelationTargets } from "../code-intelligence/relation-targets.js";
import {
  hasLegacyNgrams, convertLegacyNgrams, deleteItemsNgrams, hasItemNgrams, rebuildNgramIndexIfNeeded, replaceItemNgrams,
} from "../search/ngram-index.js";
import {
  isStorageSpaceFailure, migrationFailureMessage, probeSpace, type SpaceProbe,
} from "../maintenance/migration-space.js";
import { ProjectContextError } from "../shared/errors.js";
import { createRunLogger } from "./run-log.js";
import { INTERRUPTED_RUN_ERRORS } from "./index-lease.js";
import { markStage } from "../monitor/trace.js";
import { readContentProtection, saveContentProtection, safeReportPath, type ContentProtectionReport } from "./content-protection.js";

const MAX_FILE_SIZE = 1_000_000;
const STAT_BATCH_SIZE = 8;
// New background inserts only. Release the writer between batches even on
// large projects, and never keep the transaction open across filesystem I/O.
const INSERT_BATCH_FILES = 48;
const INSERT_BATCH_BYTES = 256 * 1024;
const INSERT_BATCH_MS = 100;
const CHUNK_CHAR_LIMIT = 4_000;
const SOURCE_REMOVAL_BATCH_SIZE = 200;
const DELETE_ID_BATCH_SIZE = 900;
const FTS_REMOVAL_BATCH_SIZE = 500;
// Runs are guarded per process only, so a younger running row may belong to another
// live process. Past this age its process has exited; a late finishRun() still
// overwrites the mark with the real outcome.
const STALE_RUNNING_RUN_MS = 24 * 60 * 60 * 1000;
const ANALYZER_VERSIONS_KEY = "code_analyzer_versions";
const DEFERRED_SOURCES_KEY = "index_deferred_sources";
// Unchanged size and modification time let a run skip reading a file. Every file is still
// re-read when the content rules change or the last full read is older than this interval.
const CONTENT_VERIFICATION_KEY = "content_verification";
const CONTENT_VERIFICATION_INTERVAL_MS = 24 * 60 * 60 * 1000;
const CONTENT_FINGERPRINT = sha256(`${CONTENT_RULES_FINGERPRINT}:${CHUNK_CHAR_LIMIT}`);
// Like Git's racy-entry check: a file modified this close to its last read may have changed
// again within the same timestamp, so it is re-read until a later read settles it.
const RACY_WINDOW_MS = 2_000;
// Schema 11 conversion writes the integer tables before the legacy table is dropped. Measured
// growth is about a quarter of the database, so this stays a conservative estimate with a floor
// that keeps small projects from being blocked by filesystem rounding.
const NGRAM_CONVERSION_SPACE_RATIO = 0.25;
const NGRAM_CONVERSION_SPACE_FLOOR_BYTES = 64 * 1024 * 1024;

export interface IndexMetrics {
  insertBatches?: number;
  trigger?: string;
  fullScanReason?: string;
  changedPaths?: number;
  read: number;
  analyzed: number;
  reused: number;
  invalidPaths: number;
  deferred: number;
  analysisRefreshes: number;
  contentVerification: boolean;
  scanMs: number;
  readMs: number;
  analysisMs: number;
  writeMs: number;
  cleanupMs: number;
  searchMs: number;
  relationsMs: number;
  relationMode?: string;
  relationRows?: number;
  relationResolved?: number;
  totalMs: number;
}

export interface IndexResult {
  runId: string;
  scanned: number;
  indexed: number;
  skipped: number;
  removed: number;
  errors: Array<{ path: string; message: string; kind?: "path-encoding" | "file-processing" | "cancelled" | "index" }>;
  metrics?: IndexMetrics;
  visited: number;
  prunedDirectories: number;
}

export interface IndexProgress {
  phase: "walking" | "indexing" | "finalizing";
  visited: number;
  scanned: number;
  indexed: number;
  skipped: number;
  prunedDirectories: number;
  path?: string;
}

export interface IndexOptions {
  trigger?: string | undefined;
  /** Watcher hints only. Never use them without a clean, compatible baseline. */
  changedPaths?: readonly string[] | undefined;
  verifyContent?: boolean;
  signal?: AbortSignal;
  onProgress?: (progress: IndexProgress) => void | Promise<void>;
  /** Run ID chosen by the caller, e.g. to record it in the index lease. */
  runId?: string;
  /** Overrides free-space probing for the schema 11 n-gram conversion; used by tests. */
  spaceProbe?: (path: string) => Promise<SpaceProbe>;
}

interface SourceRow {
  id: string;
  path: string;
  content_hash: string;
  size_bytes: number;
  modified_ms: number;
  indexed_at: string;
}

// Only exceptions need per-file state. Other files inherit the committed global
// markers. Unknown metadata must never make a previously hidden row look fresh.
function deferredSources(db: SqliteDatabase, rows: SourceRow[]): Set<string> {
  const raw = db.prepare("SELECT value FROM metadata WHERE key = ?").pluck().get(DEFERRED_SOURCES_KEY);
  if (raw === undefined) return new Set();
  try {
    const ids: unknown = JSON.parse(String(raw));
    if (Array.isArray(ids) && ids.every(id => typeof id === "string")) return new Set(ids);
  } catch { /* conservative fallback */ }
  return new Set(rows.map(row => row.id));
}

interface UnreadableEntries {
  fileParents: Set<string>;
  directoryParents: Set<string>;
}

function possiblyHidden(path: string, unknown: UnreadableEntries): boolean {
  const parts = path.split("/");
  parts.pop();
  if (unknown.fileParents.has(parts.join("/"))) return true;
  while (parts.length) {
    parts.pop();
    if (unknown.directoryParents.has(parts.join("/"))) return true;
  }
  return false;
}

function unchangedOnDisk(row: SourceRow, info: { size: number; mtimeMs: number }): boolean {
  return row.size_bytes === info.size && row.modified_ms === info.mtimeMs
    && info.mtimeMs < Date.parse(row.indexed_at) - RACY_WINDOW_MS;
}

export interface NgramConversionDecision {
  convert: boolean;
  requiredBytes: number;
  availableBytes: number | null;
}

/**
 * Decide whether schema 10 search rows can be converted during this run. Returns null when
 * nothing is left to convert. An unreadable volume is not a reason to skip: the conversion
 * commits batch by batch, so a run that still runs out of space only has to be repeated.
 */
export async function planNgramConversion(
  db: SqliteDatabase,
  probe: (path: string) => Promise<SpaceProbe> = probeSpace,
): Promise<NgramConversionDecision | null> {
  if (!hasLegacyNgrams(db)) return null;
  let databaseBytes = 0;
  try { databaseBytes = (await stat(db.name)).size; } catch { /* unknown size: keep the floor */ }
  const requiredBytes = Math.max(NGRAM_CONVERSION_SPACE_FLOOR_BYTES, Math.floor(databaseBytes * NGRAM_CONVERSION_SPACE_RATIO));
  if (!db.name || db.name === ":memory:") return { convert: true, requiredBytes, availableBytes: null };
  try {
    const space = await probe(db.name);
    return { convert: space.availableBytes >= requiredBytes, requiredBytes, availableBytes: space.availableBytes };
  } catch {
    return { convert: true, requiredBytes, availableBytes: null };
  }
}

function mebibytes(bytes: number | null): string {
  return bytes === null ? "未知" : `${Math.ceil(bytes / (1024 * 1024))} MiB`;
}

function sourceNeedsTierRefresh(db: SqliteDatabase, sourceId: string, fullIndex: boolean): boolean {
  if (fullIndex) return false;
  if (db.prepare("SELECT 1 FROM symbols WHERE source_id = ? LIMIT 1").get(sourceId)) return true;
  const chunks = db.prepare("SELECT id FROM chunks WHERE source_id = ?").pluck().all(sourceId) as string[];
  return hasItemNgrams(db, "chunk", chunks);
}

export interface IndexedWrite {
  sourceId: string;
  path: string;
  previousHash: string | null;
  currentHash: string;
}

export async function indexProject(
  db: SqliteDatabase,
  project: ProjectRecord,
  options: IndexOptions = {},
  writes?: IndexedWrite[],
): Promise<IndexResult> {
  const start = performance.now();
  const runId = options.runId ?? createId("idx");
  const startedAt = nowIso();
  const interruptedRuns = markInterruptedRuns(db, startedAt);
  db.prepare("INSERT INTO index_runs (id, started_at, status) VALUES (?, ?, 'running')")
    .run(runId, startedAt);
  const log = createRunLogger(db, runId);
  log.record("开始索引项目，读取忽略规则并扫描文件。");
  if (interruptedRuns > 0) log.record(`已将 ${interruptedRuns} 条超过 24 小时仍未结束的索引记录标记为失败。`, undefined, "warn");

  const metrics: IndexMetrics = {
    trigger: options.trigger ?? (options.changedPaths ? "paths" : "direct"),
    read: 0, analyzed: 0, reused: 0, invalidPaths: 0, deferred: 0, analysisRefreshes: 0, contentVerification: false,
    scanMs: 0, readMs: 0, analysisMs: 0, writeMs: 0, cleanupMs: 0, searchMs: 0, relationsMs: 0, totalMs: 0,
  };
  const analyze = (path: string, content: string) => {
    const before = performance.now();
    metrics.analyzed++;
    try { return analyzeCode(path, content); }
    finally { metrics.analysisMs += performance.now() - before; }
  };
  const result: IndexResult = {
    metrics,
    runId, scanned: 0, indexed: 0, skipped: 0, removed: 0, errors: [], visited: 0, prunedDirectories: 0,
  };
  const contentProtection: ContentProtectionReport = {
    runId, completed: false, checkedAt: startedAt, skipped: [], redacted: [],
  };
  let restoreWriteSettings: (() => void) | undefined;
  try {
    const staleLanguages = staleAnalysisLanguages(db);
    const { matcher, fingerprint } = projectIgnoreRules(project.rootPath);

    const verifyContent = options.verifyContent === true || contentVerificationDue(db, startedAt);
    metrics.contentVerification = verifyContent;
    if (verifyContent) log.record(options.verifyContent
      ? "调用方要求读取全部文件核对内容。"
      : "本次读取全部文件核对内容：内容规则已变化，或距上次全量核对超过 24 小时。");
    // Re-read files whose redactions the protection report lists, so the rebuilt report stays complete.
    const previous = readContentProtection(db);
    const redactedPaths = new Set(previous?.redacted.map((item) => item.path));
    const scanStart = performance.now();
    const hints = new Set(options.changedPaths);
    const reason = verifyContent ? "verify" : interruptedRuns ? "interrupted" : staleLanguages.size ? "analysis-version"
      : !previous?.completed ? "no-baseline" : !hints.size ? metrics.trigger
      : db.prepare("SELECT value FROM metadata WHERE key='index_ignore_rules'").pluck().get() !== fingerprint ? "ignore-rules"
      : db.prepare("SELECT 1 FROM metadata WHERE key=?").get(DEFERRED_SOURCES_KEY) ? "deferred" : undefined;
    const delta = reason ? null : await resolveChanges(db, project.rootPath, matcher, hints, options.signal);
    if (!delta) {
      metrics.fullScanReason = reason ?? "unresolved-path";
      log.record(`全量扫描触发来源 ${metrics.trigger}，原因 ${metrics.fullScanReason}。`);
    }
    if (delta && previous) {
      metrics.changedPaths = hints.size;
      contentProtection.skipped = previous.skipped.filter(item => !hints.has(item.path));
      contentProtection.redacted = previous.redacted.filter(item => !hints.has(item.path));
      log.record(`局部更新：检查 ${hints.size} 条变更路径。`);
    }
    const select = "SELECT id, path, content_hash, size_bytes, modified_ms, indexed_at FROM sources";
    // Missing-row cleanup below must only see the paths this scan owns.
    const existingRows = (delta
      ? db.prepare(select + " WHERE path IN (" + [...hints].map(() => "?").join(",") + ")").all(...hints)
      : db.prepare(select).all()) as SourceRow[];
    const existingByPath = new Map(existingRows.map((row) => [row.path, row]));
    if (!delta && !existingRows.length && !options.onProgress) {
      restoreWriteSettings = tuneInitialWrites(db);
    }
    const removeItems = replacementRemover(db, delta?.length);
    const onlyPath = delta && hints.size === 1 ? [...hints][0] : undefined;
    const independent = onlyPath && (!existingRows.length || !delta?.length)
      && (!existingRows.length || (!db.prepare("SELECT 1 FROM symbols WHERE source_id=?").get(existingRows[0]!.id)
        && !db.prepare("SELECT 1 FROM relations WHERE source_id=?").get(existingRows[0]!.id)))
      ? independentDocument(db,onlyPath) : false;
    const seen = new Set<string>();
    const deferred = deferredSources(db, existingRows);
    const retry = new Set<string>();
    const unknown: UnreadableEntries = { fileParents: new Set(), directoryParents: new Set() };

    // Only batch new files on background scans. Never hold SQLite's writer across
    // filesystem awaits or progress callbacks. Nested file transactions become
    // savepoints, so an invalid source need not discard its neighbours.
    type Insert = Parameters<typeof replaceSource>[1];
    const inserts: Insert[] = [];
    let insertBytes = 0;
    const commitInserts = db.transaction(() => {
      const start = performance.now();
      const outcomes: Array<{ input: Insert; failure?: string }> = [];
      for (const input of inserts) {
        try {
          replaceSource(db, input);
          outcomes.push({ input });
        } catch (error) {
          if (!db.inTransaction) throw error;
          outcomes.push({ input, failure: error instanceof Error ? error.message : String(error) });
        }
        if (performance.now() - start >= INSERT_BATCH_MS) break;
      }
      return outcomes;
    });
    const flushInserts = async () => {
      while (inserts.length) {
        throwIfCancelled(options.signal);
        const start = performance.now();
        const outcomes = commitInserts.immediate();
        metrics.insertBatches = (metrics.insertBatches ?? 0) + 1;
        metrics.writeMs += performance.now() - start;
        inserts.splice(0, outcomes.length);
        for (const { input, failure } of outcomes) {
          const { sourceId, relativePath: path, contentHash } = input;
          if (failure !== undefined) {
            result.errors.push({ kind: "file-processing", path: safeReportPath(path), message: failure });
            contentProtection.skipped.push({ path: safeReportPath(path), reason: "file-processing-error" });
            log.record("文件处理失败，详情见错误记录。", path, "error");
            continue;
          }
          writes?.push({ sourceId, path, previousHash: null, currentHash: contentHash });
          result.indexed++;
          log.record("已更新文件索引。", path);
        }
        if (inserts.length) await yieldToEventLoop();
      }
      insertBytes = 0;
    };

    const files = delta ?? walk(project.rootPath, matcher, result, options, unknown);
    if (delta) result.visited = delta.length;
    const reusable = verifyContent ? undefined : existingByPath;
    // Publish committed counts for other MCP windows without per-file writes.
    const progress = db.prepare("UPDATE index_runs SET scanned=?, indexed=?, skipped=? WHERE id=? AND status='running'");
    let nextUpdate = performance.now() + 1000;
    for await (const { absolutePath, relativePath, metadata, invalidate } of withMetadata(files, reusable)) {
      if (performance.now() >= nextUpdate) {
        progress.run(result.scanned, result.indexed, result.skipped, runId);
        nextUpdate = performance.now() + 1000;
      }
      if (inserts.length && (inserts.length >= INSERT_BATCH_FILES || insertBytes >= INSERT_BATCH_BYTES
          || existingByPath.has(relativePath) || Date.now() - Date.parse(inserts[0]!.indexedAt) >= INSERT_BATCH_MS)) await flushInserts();
      throwIfCancelled(options.signal);
      if (metadata === null) {
        contentProtection.skipped.push({
          path: safeReportPath(relativePath),
          reason: isSensitivePath(relativePath) ? "sensitive-path" : "unsupported-file",
        });
        continue;
      }
      result.scanned += 1;
      seen.add(relativePath);
      try {
        const info = await metadata();
        if (info.size > MAX_FILE_SIZE) {
          if (existingByPath.has(relativePath)) deleteSource(db, existingByPath.get(relativePath)!.id);
          result.skipped += 1;
          log.record("文件超过大小限制，跳过。", relativePath);
          contentProtection.skipped.push({ path: safeReportPath(relativePath), reason: "file-too-large" });
          continue;
        }
        const existing = existingByPath.get(relativePath);
        const fullIndex = !isLowRelevanceSourcePath(relativePath);
        const language = fullIndex ? analysisLanguage(relativePath) : null;
        const recovering = existing && deferred.has(existing.id);
        const refreshAnalysis = language !== null && (recovering || staleLanguages.has(language));
        if (existing && !hints.has(relativePath) && !recovering && !verifyContent && !refreshAnalysis && unchangedOnDisk(existing, info)
          && !redactedPaths.has(safeReportPath(relativePath))) {
          metrics.reused++;
          result.skipped += 1;
          log.record("文件未修改，复用已有索引。", relativePath);
          continue;
        }
        // Reads, writes and progress hooks can make the rest of the batch stale.
        invalidate?.();
        const readStart = performance.now();
        const buffer = await readFile(absolutePath);
        metrics.read++;
        metrics.readMs += performance.now() - readStart;
        if (buffer.includes(0)) {
          if (existingByPath.has(relativePath)) deleteSource(db, existingByPath.get(relativePath)!.id);
          result.skipped += 1;
          log.record("检测到二进制内容，跳过。", relativePath);
          contentProtection.skipped.push({ path: safeReportPath(relativePath), reason: "binary-content" });
          continue;
        }
        const originalContent = buffer.toString("utf8");
        if (isGeneratedTextArtifact(relativePath, originalContent)) {
          if (existingByPath.has(relativePath)) deleteSource(db, existingByPath.get(relativePath)!.id);
          result.skipped += 1;
          log.record("检测到生成文件，跳过。", relativePath);
          contentProtection.skipped.push({ path: safeReportPath(relativePath), reason: "generated-artifact" });
          continue;
        }
        const { content, redactedLines } = redactLikelySecretLines(originalContent);
        if (redactedLines.length > 0) {
          contentProtection.redacted.push({ path: safeReportPath(relativePath), lines: redactedLines });
          log.record(`已遮蔽 ${redactedLines.length} 行疑似敏感内容，保留其余内容。`, relativePath, "warn");
        }
        if (redactedLines.length > 0 && !content.trim()) {
          if (existingByPath.has(relativePath)) deleteSource(db, existingByPath.get(relativePath)!.id);
          result.skipped += 1;
          contentProtection.skipped.push({ path: safeReportPath(relativePath), reason: "no-safe-content" });
          log.record("遮蔽后无可索引内容，跳过；未保存文件内容。", relativePath, "warn");
          continue;
        }
        const contentHash = sha256(content);
        const tierChanged = existing ? sourceNeedsTierRefresh(db, existing.id, fullIndex) : false;
        if (existing?.content_hash === contentHash && !tierChanged) {
          if (refreshAnalysis) {
            // Text indexes still match the content; only extraction rules changed.
            const analysis = analyze(relativePath, content);
            const writeStart = performance.now();
            replaceCodeAnalysis(db, existing.id, relativePath, info, analysis, removeItems);
            metrics.writeMs += performance.now() - writeStart;
            metrics.analysisRefreshes++;
            result.indexed += 1;
            log.record("解析规则已更新，重新提取代码结构。", relativePath);
            await reportProgress(options, result, "indexing", relativePath);
          } else {
            // Touched or racy files: remember the confirmed state so later runs can skip reading them.
            if (!unchangedOnDisk(existing, info)) recordFileState(db, existing.id, info);
            metrics.reused++;
            result.skipped += 1;
            log.record("内容未变化，复用已有索引。", relativePath);
          }
          continue;
        }
        const analysis = fullIndex ? analyze(relativePath, content) : null;
        const writeStart = performance.now();
        const sourceId = existing?.id ?? `src_${sha256(relativePath).slice(0, 24)}`;
        const input: Insert = {
          sourceId,
          removeItems: existing ? removeItems : undefined,
          independent,
          relativePath,
          content,
          contentHash,
          sizeBytes: info.size,
          modifiedMs: info.mtimeMs,
          indexedAt: nowIso(),
          analysis,
          fullIndex,
        };
        if (!existing && !options.onProgress && !delta && info.size <= INSERT_BATCH_BYTES) {
          inserts.push(input);
          insertBytes += info.size;
          continue;
        }
        replaceSource(db, input);
        // Only committed content changes can produce new file candidates.
        if (existing?.content_hash !== contentHash) {
          writes?.push({ sourceId, path: relativePath, previousHash: existing?.content_hash ?? null, currentHash: contentHash });
        }
        metrics.writeMs += performance.now() - writeStart;
        result.indexed += 1;
        log.record("已更新文件索引。", relativePath);
        await reportProgress(options, result, "indexing", relativePath);
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") throw error;
        const failed = existingByPath.get(relativePath);
        if (failed) retry.add(failed.id);
        result.errors.push({ kind: "file-processing", path: safeReportPath(relativePath), message: error instanceof Error ? error.message : String(error) });
        contentProtection.skipped.push({ path: safeReportPath(relativePath), reason: "file-processing-error" });
        log.record("文件处理失败，详情见错误记录。", relativePath, "error");
      }
    }

    await flushInserts();
    restoreWriteSettings?.();
    restoreWriteSettings = undefined;
    metrics.scanMs = performance.now() - scanStart;
    markStage('scan', scanStart);
    const finalizeStart = performance.now();
    metrics.invalidPaths = result.errors.filter(e => e.kind === "path-encoding").length;
    await reportProgress(options, result, "finalizing");
    throwIfCancelled(options.signal);
    const cleanupStart = performance.now();
    log.record("文件扫描结束，开始清理失效索引并更新搜索索引。");
    log.flush();
    const missingRows = existingRows.filter(row => {
      if (seen.has(row.path)) return false;
      if (!metrics.invalidPaths || matcher.ignores(row.path) || isSensitivePath(row.path)
          || !isCandidateTextFile(row.path) || !possiblyHidden(row.path, unknown)) return true;
      retry.add(row.id);
      return false;
    });
    metrics.deferred = retry.size;
    const removeBatch = db.transaction((rows: SourceRow[]) => deleteSources(db, rows.map((row) => row.id), !!delta, independent));
    for (let offset = 0; offset < missingRows.length; offset += SOURCE_REMOVAL_BATCH_SIZE) {
      const batch = missingRows.slice(offset, offset + SOURCE_REMOVAL_BATCH_SIZE);
      // Reserve the writer before reading IDs. A deferred WAL snapshot cannot
      // be promoted after another connection commits, even with busy_timeout.
      removeBatch.immediate(batch);
      for (const row of batch) log.record("已移除失效的索引来源；未删除项目文件。", row.path);
      result.removed += batch.length;
      await yieldToEventLoop();
      throwIfCancelled(options.signal);
    }
    if (!delta && missingRows.length > 0) {
      await removeOrphanedFtsRows(db, "chunks_fts", "chunk_id", "chunks", result, options);
      await removeOrphanedFtsRows(db, "symbols_fts", "symbol_id", "symbols", result, options);
    }

    metrics.cleanupMs = performance.now() - cleanupStart;
    const searchStart = performance.now();
    const searchIndexBatches = {
      ...(options.signal ? { signal: options.signal } : {}),
      onBatch: () => reportProgress(options, result, "finalizing", "search index"),
    };
    const conversion = await planNgramConversion(db, options.spaceProbe ?? probeSpace);
    if (conversion && !conversion.convert) {
      log.record(
        `磁盘可用空间不足，本轮暂不把旧版检索索引转换为整数编号（约需 ${mebibytes(conversion.requiredBytes)}，可用 ${mebibytes(conversion.availableBytes)}）；文件索引已完成，释放空间后再次运行即可继续转换。`,
        undefined,
        "warn",
      );
    } else {
      if (conversion) log.record("开始把旧版检索索引转换为整数编号（一次性操作，可能需要一些时间）。");
      try {
        await convertLegacyNgrams(db, searchIndexBatches);
        if (conversion) log.record("旧版检索索引转换完成。");
      } catch (error) {
        // Committed batches stay readable through the search_ngrams view; the next run resumes.
        if (!isStorageSpaceFailure(error)) throw error;
        log.record(
          `转换旧版检索索引时空间不足，已完成的部分会保留：${migrationFailureMessage(error)}`,
          undefined,
          "warn",
        );
      }
    }
    await rebuildNgramIndexIfNeeded(db, searchIndexBatches);
    metrics.searchMs = performance.now() - searchStart;
    const relationsStart = performance.now();
    // Writes invalidate the version in their own transaction whenever
    // the source path set, symbols or outgoing relations can change.
    const relationStats: {mode?: string; rows?: number; resolved?: number} = {};
    await rebuildRelationTargets(db, false, {
      ...(options.signal ? { signal: options.signal } : {}),
      stats: relationStats,
      onBatch: () => reportProgress(options, result, "finalizing", "relation targets"),
    });
    metrics.relationsMs = performance.now() - relationsStart;
    if (relationStats.mode !== undefined) metrics.relationMode = relationStats.mode;
    if (relationStats.rows !== undefined) metrics.relationRows = relationStats.rows;
    if (relationStats.resolved !== undefined) metrics.relationResolved = relationStats.resolved;
    throwIfCancelled(options.signal);
    // Advance the global checkpoints and their exceptions together. A real
    // processing failure must keep the previous verification/version markers.
    db.transaction(() => {
      if (retry.size) {
        db.prepare("INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)")
          .run(DEFERRED_SOURCES_KEY, JSON.stringify([...retry]));
      } else if (deferred.size) {
        db.prepare("DELETE FROM metadata WHERE key = ?").run(DEFERRED_SOURCES_KEY);
      }
      if (delta || result.errors.length !== metrics.invalidPaths) return;
      db.prepare("INSERT OR REPLACE INTO metadata (key, value) VALUES ('index_ignore_rules', ?), ('last_full_index', ?)")
        .run(fingerprint, runId);
      db.prepare("INSERT OR REPLACE INTO metadata (key, value) VALUES ('code_analysis_version', ?)")
        .run(CODE_ANALYSIS_VERSION);
      db.prepare("INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)")
        .run(ANALYZER_VERSIONS_KEY, JSON.stringify(ANALYZER_VERSIONS));
      if (verifyContent) {
        db.prepare("INSERT OR REPLACE INTO metadata (key, value) VALUES ('last_verified_index', ?)").run(runId);
        db.prepare("INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)")
          .run(CONTENT_VERIFICATION_KEY, JSON.stringify({ fingerprint: CONTENT_FINGERPRINT, verifiedAt: startedAt }));
      }
    }).immediate();

    contentProtection.completed = result.errors.length === 0;
    contentProtection.checkedAt = nowIso();
    saveContentProtection(db, contentProtection);
    finishRun(db, result, "completed");
    markStage('finalize', finalizeStart);
    metrics.totalMs = performance.now() - start;
    log.setMetrics(metrics);
    log.record(`索引完成：扫描 ${result.scanned}，更新 ${result.indexed}，跳过 ${result.skipped}，移除索引 ${result.removed}，错误 ${result.errors.length}。`, undefined, result.errors.length ? "warn" : "info", true);
    return result;
  } catch (error) {
    result.errors.push({ kind: error instanceof Error && error.name === "AbortError" ? "cancelled" : "index",
      path: "<index>", message: error instanceof Error ? error.message : String(error) });
    contentProtection.checkedAt = nowIso();
    saveContentProtection(db, contentProtection);
    finishRun(db, result, "failed");
    metrics.totalMs = performance.now() - start;
    metrics.invalidPaths = result.errors.filter(e => e.kind === "path-encoding").length;
    log.setMetrics(metrics);
    log.record(error instanceof Error && error.name === "AbortError" ? "索引已取消，已保存当前进度和错误记录。" : "索引失败，详情见错误记录。", undefined, "error", true);
    if (error instanceof Error && error.name === "AbortError") {
      throw new ProjectContextError("INDEX_CANCELLED", error.message);
    }
    throw error;
  } finally {
    restoreWriteSettings?.();
  }
}

// Frequent checkpoints rewrite hot term pages during the initial load. Only
// tune default WAL connections. Keep synchronous, journal mode and any custom
// checkpoint policy intact. The threshold is measured in database pages.
function tuneInitialWrites(db: SqliteDatabase): (() => void) | undefined {
  const read = (key: string) => db.pragma(key, { simple: true });
  if (read("journal_mode") !== "wal" || read("wal_autocheckpoint") !== 1000) return;
  const pages = Math.floor(32 * 1024 * 1024 / Number(read("page_size")));
  if (pages <= 1000) return;
  db.pragma(`wal_autocheckpoint = ${pages}`);
  return () => { db.pragma("wal_autocheckpoint = 1000"); };
}

function deleteSource(db: SqliteDatabase, sourceId: string): void {
  db.transaction(() => deleteSources(db, [sourceId], true)).immediate();
}

function deleteSources(db: SqliteDatabase, sourceIds: string[], deleteFts: boolean, independent = false): void {
  if (sourceIds.length === 0) return;
  if (!independent) db.prepare("DELETE FROM metadata WHERE key = 'relation_targets_version'").run();
  const sourcePlaceholders = sourceIds.map(() => "?").join(", ");
  const chunkIds = db.prepare(`SELECT id FROM chunks WHERE source_id IN (${sourcePlaceholders})`)
    .pluck().all(...sourceIds) as string[];
  const symbolIds = db.prepare(`SELECT id FROM symbols WHERE source_id IN (${sourcePlaceholders})`)
    .pluck().all(...sourceIds) as string[];
  deleteSearchItems(db, "chunk", deleteFts ? { table: "chunks_fts", idColumn: "chunk_id" } : null, chunkIds);
  deleteSearchItems(db, "symbol", deleteFts ? { table: "symbols_fts", idColumn: "symbol_id" } : null, symbolIds);
  db.prepare(`DELETE FROM relations WHERE source_id IN (${sourcePlaceholders})`).run(...sourceIds);
  deleteRowsById(db, "chunks", chunkIds);
  deleteRowsById(db, "symbols", symbolIds);
  db.prepare(`UPDATE memory_sources SET source_id = NULL WHERE source_id IN (${sourcePlaceholders})`).run(...sourceIds);
  db.prepare(`DELETE FROM sources WHERE id IN (${sourcePlaceholders})`).run(...sourceIds);
}

function deleteSearchItems(
  db: SqliteDatabase,
  kind: "chunk" | "symbol",
  fts: { table: "chunks_fts" | "symbols_fts"; idColumn: "chunk_id" | "symbol_id" } | null,
  ids: string[],
): void {
  deleteItemsNgrams(db, kind, ids);
  if (!fts) return;
  // FTS5 cannot seek by the UNINDEXED chunk_id. Narrow candidates by the
  // indexed path, then verify exact IDs (including duplicate legacy rows).
  if (kind === "chunk" && ids.length && ids.length <= DELETE_ID_BATCH_SIZE) {
    const path = db.prepare("SELECT source_path FROM chunks WHERE id=?").pluck().get(ids[0]) as string | undefined;
    if (path && /[a-z0-9]/i.test(path)) {
      const phrase = 'source_path : "' + path.replaceAll('"', '""') + '"';
      const rows = db.prepare("SELECT rowid, chunk_id FROM chunks_fts WHERE chunks_fts MATCH ? AND source_path=?")
        .all(phrase, path) as { rowid: number; chunk_id: string }[];
      const wanted = new Set(ids);
      const matches = rows.filter(row => wanted.has(row.chunk_id));
      if (new Set(matches.map(row => row.chunk_id)).size === wanted.size) {
        const remove = db.prepare("DELETE FROM chunks_fts WHERE rowid=? AND chunk_id=?");
        for (const row of matches) remove.run(row.rowid, row.chunk_id);
        return;
      }
    }
  }
  for (let offset = 0; offset < ids.length; offset += DELETE_ID_BATCH_SIZE) {
    const batch = ids.slice(offset, offset + DELETE_ID_BATCH_SIZE);
    db.prepare(`DELETE FROM ${fts.table} WHERE ${fts.idColumn} IN (${batch.map(() => "?").join(", ")})`).run(...batch);
  }
}

async function removeOrphanedFtsRows(
  db: SqliteDatabase,
  ftsTable: "chunks_fts" | "symbols_fts",
  ftsIdColumn: "chunk_id" | "symbol_id",
  canonicalTable: "chunks" | "symbols",
  result: IndexResult,
  options: IndexOptions,
): Promise<void> {
  const select = db.prepare(`
    SELECT rowid FROM ${ftsTable}
    WHERE rowid > ? AND ${ftsIdColumn} NOT IN (SELECT id FROM ${canonicalTable})
    ORDER BY rowid LIMIT ?
  `);
  let cursor = 0;
  while (true) {
    throwIfCancelled(options.signal);
    const rowIds = select.pluck().all(cursor, FTS_REMOVAL_BATCH_SIZE) as number[];
    if (rowIds.length === 0) return;
    const placeholders = rowIds.map(() => "?").join(", ");
    db.transaction(() => db.prepare(`DELETE FROM ${ftsTable} WHERE rowid IN (${placeholders})`).run(...rowIds)).immediate();
    cursor = rowIds.at(-1)!;
    await reportProgress(options, result, "finalizing", "search cleanup");
    await yieldToEventLoop();
  }
}

function deleteRowsById(db: SqliteDatabase, table: "chunks" | "symbols", ids: string[]): void {
  for (let offset = 0; offset < ids.length; offset += DELETE_ID_BATCH_SIZE) {
    const batch = ids.slice(offset, offset + DELETE_ID_BATCH_SIZE);
    const placeholders = batch.map(() => "?").join(", ");
    db.prepare(`DELETE FROM ${table} WHERE id IN (${placeholders})`).run(...batch);
  }
}

// FTS5 item IDs are UNINDEXED. Locate old rows once per table per run, lazily.
// Each path is processed once under the index lease. Keep duplicate rows from
// interrupted legacy runs and guard against rowid reuse inside the transaction.
function replacementRemover(db: SqliteDatabase, localCount: number | undefined) {
  const tables = new Map<string, Map<string, number | number[]>>();
  return (kind: "chunk" | "symbol", sourceId: string) => {
    const table = kind === "chunk" ? "chunks" : "symbols";
    const ids = db.prepare(`SELECT id FROM ${table} WHERE source_id = ?`).pluck().all(sourceId) as string[];
    if (!ids.length) return;
    // Watch batches can seek chunks by path. Symbols have no indexed path.
    if (localCount === 1 || (localCount && kind === "chunk")) {
      deleteSearchItems(db, kind, kind === "chunk" ? { table: "chunks_fts", idColumn: "chunk_id" }
        : { table: "symbols_fts", idColumn: "symbol_id" }, ids);
      return;
    }
    deleteItemsNgrams(db, kind, ids);
    let rows = tables.get(table);
    if (!rows) {
      rows = new Map<string, number | number[]>();
      const query = db.prepare(`SELECT rowid, ${kind}_id AS id FROM ${table}_fts`);
      for (const { id, rowid } of query.iterate() as Iterable<{ id: string; rowid: number }>) {
        const prior = rows.get(id);
        if (Array.isArray(prior)) prior.push(rowid);
        else rows.set(id, prior === undefined ? rowid : [prior, rowid]);
      }
      tables.set(table, rows);
    }
    const remove = db.prepare(`DELETE FROM ${table}_fts WHERE rowid = ? AND ${kind}_id = ?`);
    for (const id of ids) {
      const match = rows.get(id);
      if (match === undefined) continue;
      for (const rowid of Array.isArray(match) ? match : [match]) remove.run(rowid, id);
    }
  };
}

function replaceSource(db: SqliteDatabase, input: {
  independent: boolean;
  removeItems: ReturnType<typeof replacementRemover> | undefined;
  sourceId: string;
  relativePath: string;
  content: string;
  contentHash: string;
  sizeBytes: number;
  modifiedMs: number;
  indexedAt: string;
  analysis: CodeAnalysis | null;
  fullIndex: boolean;
}): void {
  const chunks = chunkText(input.content);
  const transaction = db.transaction(() => {
    const restore = input.removeItems && planTargetUpdate(db,input.sourceId,input.relativePath,input.analysis);
    if (!restore && !input.independent) db.prepare("DELETE FROM metadata WHERE key = 'relation_targets_version'").run();
    if (input.removeItems) {
      input.removeItems("chunk", input.sourceId);
      db.prepare("DELETE FROM chunks WHERE source_id = ?").run(input.sourceId);
      deleteCodeAnalysis(db, input.sourceId, input.removeItems);
    }
    db.prepare(`
      INSERT INTO sources (id, path, kind, content_hash, size_bytes, modified_ms, indexed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(path) DO UPDATE SET
        kind = excluded.kind,
        content_hash = excluded.content_hash,
        size_bytes = excluded.size_bytes,
        modified_ms = excluded.modified_ms,
        indexed_at = excluded.indexed_at
    `).run(
      input.sourceId,
      input.relativePath,
      detectKind(input.relativePath),
      input.contentHash,
      input.sizeBytes,
      input.modifiedMs,
      input.indexedAt,
    );
    const insertChunk = db.prepare(
      "INSERT INTO chunks (id, source_id, source_path, content, start_line, end_line) VALUES (?, ?, ?, ?, ?, ?)",
    );
    const insertFts = db.prepare("INSERT INTO chunks_fts (chunk_id, source_path, content) VALUES (?, ?, ?)");
    for (const chunk of chunks) {
      const id = `chk_${sha256(`${input.relativePath}:${chunk.startLine}:${chunk.content}`).slice(0, 24)}`;
      insertChunk.run(id, input.sourceId, input.relativePath, chunk.content, chunk.startLine, chunk.endLine);
      insertFts.run(id, input.relativePath, chunk.content);
      if (input.fullIndex) replaceItemNgrams(db, "chunk", id, `${input.relativePath}\n${chunk.content}`);
    }
    if (input.analysis) insertCodeAnalysis(db, input.sourceId, input.relativePath, input.analysis);
    restore?.();
  });
  transaction.immediate();
}

function replaceCodeAnalysis(
  db: SqliteDatabase,
  sourceId: string,
  sourcePath: string,
  info: { size: number; mtimeMs: number },
  analysis: CodeAnalysis | null,
  removeItems: ReturnType<typeof replacementRemover>,
): void {
  db.transaction(() => {
    db.prepare("DELETE FROM metadata WHERE key = 'relation_targets_version'").run();
    deleteCodeAnalysis(db, sourceId, removeItems);
    recordFileState(db, sourceId, info);
    if (analysis) insertCodeAnalysis(db, sourceId, sourcePath, analysis);
  }).immediate();
}

function recordFileState(db: SqliteDatabase, sourceId: string, info: { size: number; mtimeMs: number }): void {
  db.prepare("UPDATE sources SET size_bytes = ?, modified_ms = ?, indexed_at = ? WHERE id = ?")
    .run(info.size, info.mtimeMs, nowIso(), sourceId);
}

/** True when this run must read every file rather than trust unchanged size and modification time. */
function contentVerificationDue(db: SqliteDatabase, now: string): boolean {
  const stored = db.prepare("SELECT value FROM metadata WHERE key = ?").pluck().get(CONTENT_VERIFICATION_KEY) as string | undefined;
  try {
    const { fingerprint, verifiedAt } = JSON.parse(stored ?? "null") as { fingerprint: string; verifiedAt: string };
    const elapsed = Date.parse(now) - Date.parse(verifiedAt);
    return fingerprint !== CONTENT_FINGERPRINT || !(elapsed >= 0 && elapsed < CONTENT_VERIFICATION_INTERVAL_MS);
  } catch {
    return true;
  }
}

function deleteCodeAnalysis(db: SqliteDatabase, sourceId: string, removeItems: ReturnType<typeof replacementRemover>): void {
  removeItems("symbol", sourceId);
  db.prepare("DELETE FROM relations WHERE source_id = ?").run(sourceId);
  db.prepare("DELETE FROM symbols WHERE source_id = ?").run(sourceId);
}

/** Languages whose files were last analyzed under different extraction rules. */
function staleAnalysisLanguages(db: SqliteDatabase): Set<AnalysisLanguage> {
  const stored = db.prepare("SELECT value FROM metadata WHERE key = ?").pluck().get(ANALYZER_VERSIONS_KEY) as string | undefined;
  let versions: Partial<Record<AnalysisLanguage, string>> = {};
  try {
    if (stored) versions = JSON.parse(stored) as Partial<Record<AnalysisLanguage, string>>;
  } catch { /* unreadable versions: refresh every language once */ }
  if (!stored && db.prepare("SELECT value FROM metadata WHERE key = 'code_analysis_version'").pluck().get() === CODE_ANALYSIS_VERSION) {
    // The single legacy version only ever refreshed JS/TS, so Python, Go and Rust files may predate their analyzers.
    versions = { typescript: CODE_ANALYSIS_VERSION, tsx: CODE_ANALYSIS_VERSION, javascript: CODE_ANALYSIS_VERSION, jsx: CODE_ANALYSIS_VERSION };
  }
  const languages = Object.keys(ANALYZER_VERSIONS) as AnalysisLanguage[];
  return new Set(languages.filter((language) => versions[language] !== ANALYZER_VERSIONS[language]));
}

function insertCodeAnalysis(
  db: SqliteDatabase,
  sourceId: string,
  sourcePath: string,
  analysis: CodeAnalysis,
): void {
  const insertSymbol = db.prepare(`
    INSERT INTO symbols (
      id, source_id, source_path, name, qualified_name, kind, signature, start_line, end_line, content_hash
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertSymbolFts = db.prepare(
    "INSERT INTO symbols_fts (symbol_id, name, qualified_name, signature) VALUES (?, ?, ?, ?)",
  );
  for (const symbol of analysis.symbols) {
    insertSymbol.run(
      symbol.id, sourceId, sourcePath, symbol.name, symbol.qualifiedName, symbol.kind,
      symbol.signature, symbol.startLine, symbol.endLine, symbol.contentHash,
    );
    insertSymbolFts.run(symbol.id, symbol.name, symbol.qualifiedName, symbol.signature ?? "");
    replaceItemNgrams(db, "symbol", symbol.id, `${symbol.name}\n${symbol.qualifiedName}\n${symbol.signature ?? ""}`);
  }
  const insertRelation = db.prepare(`
    INSERT INTO relations (
      id, source_id, source_path, from_symbol_id, from_name, to_name, relation_type, start_line, evidence
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const item of analysis.relations) {
    insertRelation.run(
      item.id, sourceId, sourcePath, item.fromSymbolId, item.fromName, item.toName,
      item.relationType, item.startLine, item.evidence,
    );
  }
}

function chunkText(content: string): Array<{ content: string; startLine: number; endLine: number }> {
  const lines = content.split(/\r?\n/);
  const chunks: Array<{ content: string; startLine: number; endLine: number }> = [];
  let start = 0;
  while (start < lines.length) {
    let end = start;
    let chars = 0;
    while (end < lines.length && (chars + (lines[end]?.length ?? 0) + 1 <= CHUNK_CHAR_LIMIT || end === start)) {
      chars += (lines[end]?.length ?? 0) + 1;
      end += 1;
    }
    chunks.push({ content: lines.slice(start, end).join("\n"), startLine: start + 1, endLine: end });
    start = end;
  }
  return chunks;
}

interface WalkFile { absolutePath: string; relativePath: string }

/** Null requests a regular walk. Only a missing leaf with intact parents implies a deletion. */
async function resolveChanges(db: SqliteDatabase, root: string, matcher: Ignore, paths: Set<string>, signal?: AbortSignal) {
  if (paths.size > 128) return null;
  const files: WalkFile[] = [];
  const parents = new Set<string>();
  // All descendants sort between path + '/' and path + '0' in SQLite's binary order.
  const subtree = db.prepare("SELECT path FROM sources WHERE path >= ? AND path < ? LIMIT 129").pluck();
  const descendants = new Set<string>();
  for (const relativePath of paths) {
    throwIfCancelled(signal);
    const parts = relativePath.split("/");
    if (parts.some(part => !part || part === "." || part === "..") || /[\\:\0\uFFFD]/u.test(relativePath)
        || PROJECT_IGNORE_FILES.includes(relativePath) || safeReportPath(relativePath) !== relativePath
        || matcher.ignores(relativePath)) return null;
    let directory = root;
    for (const part of parts.slice(0, -1)) {
      directory = join(directory, part);
      if (parents.has(directory)) continue;
      const info = await lstat(directory).catch(() => null);
      if (!info?.isDirectory()) return null;
      parents.add(directory);
    }
    const absolutePath = join(root, relativePath);
    const indexed = subtree.all(relativePath + "/", relativePath + "0") as string[];
    if (indexed.length > 128) return null;
    try {
      const info = await lstat(absolutePath);
      if (!info.isFile() && !info.isDirectory()) return null;
      // On case-insensitive filesystems both spellings of a rename may still resolve.
      if ((process.platform === "win32" || process.platform === "darwin")
          && !(await realpath(absolutePath)).replaceAll("\\", "/").endsWith("/" + relativePath)) return null;
      if (info.isDirectory()) {
        // Expand small directory notifications in the same bounded batch. Set
        // iteration visits added children once, including nested directories.
        if (matcher.ignores(relativePath + "/")) return null;
        for (const path of indexed) descendants.add(path);
        for (const child of await readdir(absolutePath, { withFileTypes: true, encoding: "buffer" })) {
          if (!isUtf8(child.name)) return null;
          const path = relativePath + "/" + child.name.toString("utf8");
          if (child.isSymbolicLink() || matcher.ignores(child.isDirectory() ? path + "/" : path)) continue;
          paths.add(path);
          if (paths.size > 128) return null;
        }
      } else {
        if (indexed.length) return null;
        files.push({ absolutePath, relativePath });
      }
    } catch (error) {
      if (indexed.length || (error as NodeJS.ErrnoException).code !== "ENOENT") return null;
    }
  }
  // A missing descendant may have moved outside the notified subtree.
  for (const path of descendants) if (!paths.has(path)) return null;
  return files;
}

async function* withMetadata(files: AsyncIterable<WalkFile> | WalkFile[], reusable?: ReadonlyMap<string, SourceRow>) {
  const batch: WalkFile[] = [];
  async function* flush() {
    const results = await Promise.allSettled(batch.map(file => stat(file.absolutePath)));
    let stale = false;
    for (const [i, file] of batch.entries()) {
      const result = results[i]!;
      yield { ...file, metadata: async () => {
        if (stale) return stat(file.absolutePath);
        if (result.status === "rejected") throw result.reason;
        return result.value;
      }, invalidate: () => { stale = true; } };
    }
    batch.length = 0;
  }
  for await (const file of files) {
    const skip = isSensitivePath(file.relativePath) || !isCandidateTextFile(file.relativePath);
    if (skip || !reusable?.has(file.relativePath)) {
      if (batch.length) yield* flush();
      yield { ...file, metadata: skip ? null : () => stat(file.absolutePath), invalidate: undefined };
      continue;
    }
    batch.push(file);
    if (batch.length === STAT_BATCH_SIZE) yield* flush();
  }
  if (batch.length) yield* flush();
}

async function* walk(
  root: string,
  matcher: Ignore,
  result: IndexResult,
  options: IndexOptions,
  unknown: UnreadableEntries,
  relativeDirectory = "",
): AsyncGenerator<WalkFile> {
  throwIfCancelled(options.signal);
  // Decode only lossless names. An invalid byte and a literal U+FFFD may
  // coexist in one directory, so looking for the replacement character fails.
  const entries = await readdir(root, { withFileTypes: true, encoding: "buffer" });
  for (const entry of entries) {
    throwIfCancelled(options.signal);
    if (entry.isSymbolicLink()) continue;
    if (!isUtf8(entry.name)) {
      (entry.isDirectory() ? unknown.directoryParents : unknown.fileParents).add(relativeDirectory);
      const path = safeReportPath([relativeDirectory, "<non-UTF8>"].filter(Boolean).join("/"));
      result.errors.push({ kind: "path-encoding", path, message: entry.isDirectory() ? "非 UTF-8 目录名，跳过目录。" : "非 UTF-8 文件名，跳过文件。" });
      continue;
    }
    const name = entry.name.toString("utf8");
    const path = join(root, name);
    const relativePath = [relativeDirectory, name].filter(Boolean).join("/");
    if (entry.isDirectory()) {
      if (matcher.ignores(`${relativePath}/`)) {
        result.prunedDirectories += 1;
        continue;
      }
      yield* walk(path, matcher, result, options, unknown, relativePath);
    } else if (entry.isFile()) {
      result.visited += 1;
      if (result.visited % 100 === 0) await reportProgress(options, result, "walking", relativePath);
      if (!matcher.ignores(relativePath)) yield { absolutePath: path, relativePath };
    }
  }
}

function throwIfCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const error = new Error("Project indexing was cancelled.");
    error.name = "AbortError";
    throw error;
  }
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function reportProgress(
  options: IndexOptions,
  result: IndexResult,
  phase: IndexProgress["phase"],
  path?: string,
): Promise<void> {
  if (!options.onProgress) return;
  await options.onProgress({
    phase,
    visited: result.visited,
    scanned: result.scanned,
    indexed: result.indexed,
    skipped: result.skipped,
    prunedDirectories: result.prunedDirectories,
    ...(path ? { path } : {}),
  });
}

function markInterruptedRuns(db: SqliteDatabase, now: string): number {
  const cutoff = new Date(Date.parse(now) - STALE_RUNNING_RUN_MS).toISOString();
  return db.prepare(`
    UPDATE index_runs SET status = 'failed', completed_at = ?, errors_json = ?
    WHERE status = 'running' AND started_at < ?
  `).run(now, INTERRUPTED_RUN_ERRORS, cutoff).changes;
}

function finishRun(db: SqliteDatabase, result: IndexResult, status: "completed" | "failed"): void {
  db.prepare(`
    UPDATE index_runs SET completed_at = ?, status = ?, scanned = ?, indexed = ?, skipped = ?, removed = ?, errors_json = ?
    WHERE id = ?
  `).run(
    nowIso(), status, result.scanned, result.indexed, result.skipped, result.removed,
    JSON.stringify(result.errors), result.runId,
  );
}
