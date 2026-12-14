import { readFile, readdir, stat } from "node:fs/promises";
import { isUtf8 } from "node:buffer";
import { join, relative, sep } from "node:path";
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
  projectIgnoreMatcher,
} from "./file-policy.js";
import { analyzeCode, CODE_ANALYSIS_VERSION, type CodeAnalysis } from "../code-intelligence/tree-sitter-analyzer.js";
import { analysisLanguage, ANALYZER_VERSIONS, type AnalysisLanguage } from "../code-intelligence/languages.js";
import { rebuildRelationTargets } from "../code-intelligence/relation-targets.js";
import {
  hasLegacyNgrams, convertLegacyNgrams, deleteItemNgrams, deleteItemsNgrams, hasItemNgrams, rebuildNgramIndexIfNeeded, replaceItemNgrams,
} from "../search/ngram-index.js";
import {
  isStorageSpaceFailure, migrationFailureMessage, probeSpace, type SpaceProbe,
} from "../maintenance/migration-space.js";
import { ProjectContextError } from "../shared/errors.js";
import { createRunLogger } from "./run-log.js";
import { INTERRUPTED_RUN_ERRORS } from "./index-lease.js";
import { readContentProtection, saveContentProtection, safeReportPath, type ContentProtectionReport } from "./content-protection.js";

const MAX_FILE_SIZE = 1_000_000;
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

export async function indexProject(
  db: SqliteDatabase,
  project: ProjectRecord,
  options: IndexOptions = {},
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
  try {
    const staleLanguages = staleAnalysisLanguages(db);
    const matcher = projectIgnoreMatcher(project.rootPath);

    const verifyContent = options.verifyContent === true || contentVerificationDue(db, startedAt);
    metrics.contentVerification = verifyContent;
    if (verifyContent) log.record(options.verifyContent
      ? "调用方要求读取全部文件核对内容。"
      : "本次读取全部文件核对内容：内容规则已变化，或距上次全量核对超过 24 小时。");
    // Re-read files whose redactions the protection report lists, so the rebuilt report stays complete.
    const redactedPaths = new Set(readContentProtection(db)?.redacted.map((item) => item.path));
    const existingRows = db.prepare("SELECT id, path, content_hash, size_bytes, modified_ms, indexed_at FROM sources").all() as SourceRow[];
    const existingByPath = new Map(existingRows.map((row) => [row.path, row]));
    const seen = new Set<string>();
    const deferred = deferredSources(db, existingRows);
    const retry = new Set<string>();
    const unknown: UnreadableEntries = { fileParents: new Set(), directoryParents: new Set() };

    const scanStart = performance.now();
    for await (const absolutePath of walk(project.rootPath, matcher, result, options, unknown)) {
      throwIfCancelled(options.signal);
      const relativePath = relative(project.rootPath, absolutePath).split(sep).join("/");
      if (matcher.ignores(relativePath)) continue;
      if (isSensitivePath(relativePath) || !isCandidateTextFile(relativePath)) {
        contentProtection.skipped.push({
          path: safeReportPath(relativePath),
          reason: isSensitivePath(relativePath) ? "sensitive-path" : "unsupported-file",
        });
        continue;
      }
      result.scanned += 1;
      seen.add(relativePath);
      try {
        const info = await stat(absolutePath);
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
        if (existing && !recovering && !verifyContent && !refreshAnalysis && unchangedOnDisk(existing, info)
          && !redactedPaths.has(safeReportPath(relativePath))) {
          metrics.reused++;
          result.skipped += 1;
          log.record("文件未修改，复用已有索引。", relativePath);
          continue;
        }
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
            replaceCodeAnalysis(db, existing.id, relativePath, info, analysis);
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
        replaceSource(db, {
          sourceId: existing?.id ?? `src_${sha256(relativePath).slice(0, 24)}`,
          relativePath,
          content,
          contentHash,
          sizeBytes: info.size,
          modifiedMs: info.mtimeMs,
          analysis,
          fullIndex,
        });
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

    metrics.scanMs = performance.now() - scanStart;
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
    const removeBatch = db.transaction((rows: SourceRow[]) => deleteSources(db, rows.map((row) => row.id), false));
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
    if (missingRows.length > 0) {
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
    await rebuildRelationTargets(db, result.indexed > 0 || result.removed > 0, {
      ...(options.signal ? { signal: options.signal } : {}),
      onBatch: () => reportProgress(options, result, "finalizing", "relation targets"),
    });
    metrics.relationsMs = performance.now() - relationsStart;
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
      if (result.errors.length !== metrics.invalidPaths) return;
      db.prepare("INSERT OR REPLACE INTO metadata (key, value) VALUES ('code_analysis_version', ?)")
        .run(CODE_ANALYSIS_VERSION);
      db.prepare("INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)")
        .run(ANALYZER_VERSIONS_KEY, JSON.stringify(ANALYZER_VERSIONS));
      if (verifyContent) {
        db.prepare("INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)")
          .run(CONTENT_VERIFICATION_KEY, JSON.stringify({ fingerprint: CONTENT_FINGERPRINT, verifiedAt: startedAt }));
      }
    }).immediate();

    contentProtection.completed = result.errors.length === 0;
    contentProtection.checkedAt = nowIso();
    saveContentProtection(db, contentProtection);
    finishRun(db, result, "completed");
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
  }
}

function deleteSource(db: SqliteDatabase, sourceId: string): void {
  db.transaction(() => deleteSources(db, [sourceId], true)).immediate();
}

function deleteSources(db: SqliteDatabase, sourceIds: string[], deleteFts: boolean): void {
  if (sourceIds.length === 0) return;
  db.prepare("DELETE FROM metadata WHERE key = 'relation_targets_version'").run();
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

function replaceSource(db: SqliteDatabase, input: {
  sourceId: string;
  relativePath: string;
  content: string;
  contentHash: string;
  sizeBytes: number;
  modifiedMs: number;
  analysis: CodeAnalysis | null;
  fullIndex: boolean;
}): void {
  const chunks = chunkText(input.content);
  const transaction = db.transaction(() => {
    db.prepare("DELETE FROM metadata WHERE key = 'relation_targets_version'").run();
    db.prepare("DELETE FROM chunks_fts WHERE chunk_id IN (SELECT id FROM chunks WHERE source_id = ?)")
      .run(input.sourceId);
    for (const id of db.prepare("SELECT id FROM chunks WHERE source_id = ?").pluck().all(input.sourceId) as string[]) {
      deleteItemNgrams(db, "chunk", id);
    }
    db.prepare("DELETE FROM chunks WHERE source_id = ?").run(input.sourceId);
    deleteCodeAnalysis(db, input.sourceId);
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
      nowIso(),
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
  });
  transaction.immediate();
}

function replaceCodeAnalysis(
  db: SqliteDatabase,
  sourceId: string,
  sourcePath: string,
  info: { size: number; mtimeMs: number },
  analysis: CodeAnalysis | null,
): void {
  db.transaction(() => {
    db.prepare("DELETE FROM metadata WHERE key = 'relation_targets_version'").run();
    deleteCodeAnalysis(db, sourceId);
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

function deleteCodeAnalysis(db: SqliteDatabase, sourceId: string): void {
  for (const id of db.prepare("SELECT id FROM symbols WHERE source_id = ?").pluck().all(sourceId) as string[]) {
    deleteItemNgrams(db, "symbol", id);
  }
  db.prepare("DELETE FROM symbols_fts WHERE symbol_id IN (SELECT id FROM symbols WHERE source_id = ?)").run(sourceId);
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

async function* walk(
  root: string,
  matcher: Ignore,
  result: IndexResult,
  options: IndexOptions,
  unknown: UnreadableEntries,
  relativeDirectory = "",
): AsyncGenerator<string> {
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
      yield path;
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
