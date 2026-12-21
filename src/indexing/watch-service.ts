import { lstatSync, watch, type FSWatcher } from "node:fs";
import { join } from "node:path";
import type { Ignore } from "ignore";
import { ProjectContextError } from "../shared/errors.js";
import { PROJECT_IGNORE_FILES, isCandidateTextFile, isSensitivePath, projectIgnoreMatcher } from "./file-policy.js";

export const DEFAULT_WATCH_DEBOUNCE_MS = 300;
const MAX_WATCH_PATHS = 128;

export interface ProjectWatchStatus {
  projectId: string;
  rootPath: string;
  debounceMs: number;
  startedAt: string;
  pending: boolean;
  indexing: boolean;
  lastEventAt: string | null;
  lastIndexAt: string | null;
  lastError: { code: string; message: string; at: string } | null;
}

interface WatchEntry extends ProjectWatchStatus {
  watcher: FSWatcher;
  timer: NodeJS.Timeout | null;
  dirty: boolean;
  run: Promise<void> | null;
  controller: AbortController;
  reconcile: false | "initial" | "unknown-event" | "ignore-change" | "overflow" | "refresh" | "retry";
  paths: Set<string>;
  matcher: Ignore;
  changeVersion: number;
  indexedVersion: number;
}

export class ProjectWatchService {
  private readonly entries = new Map<string, WatchEntry>();

  /** Missing paths require reconciliation. Only a watcher with a successful baseline can send a delta. */
  constructor(private readonly runIndex: (
    projectId: string, changedAt: string | null, signal: AbortSignal, paths?: readonly string[], trigger?: string,
  ) => Promise<unknown>) {}

  start(projectId: string, rootPath: string, debounceMs = DEFAULT_WATCH_DEBOUNCE_MS, initialIndex = true): ProjectWatchStatus {
    if (!Number.isInteger(debounceMs) || debounceMs < 100 || debounceMs > 60_000) {
      throw new ProjectContextError("INVALID_WATCH_DEBOUNCE", "Watch debounce must be between 100 and 60000 milliseconds.");
    }
    const existing = this.entries.get(projectId);
    if (existing && existing.rootPath === rootPath && existing.lastError?.code !== "WATCH_ERROR") return publicStatus(existing);
    if (existing) this.stop(projectId);

    let entry: WatchEntry;
    try {
      const matcher = projectIgnoreMatcher(rootPath);
      const watcher = watch(rootPath, { recursive: true }, (eventType, filename) => {
        const relativePath = filename ? filename.toString().replaceAll("\\", "/").replace(/^\.\//, "") : "";
        if (!relativePath || relativePath.includes("\uFFFD") || /^(?:\/|[a-z]:)|(?:^|\/)\.{1,2}(?:\/|$)/i.test(relativePath)) {
          entry.reconcile = "unknown-event";
        } else if (PROJECT_IGNORE_FILES.includes(relativePath)) {
          entry.reconcile = "ignore-change";
          // Reload edited rules; the index run below reconciles newly ignored or restored files.
          try { entry.matcher = projectIgnoreMatcher(rootPath); } catch { /* the index run reports unreadable rules */ }
        } else {
          if (ignoredWatchPath(entry.matcher, relativePath, eventType, rootPath)) return;
          if (!entry.reconcile) {
            entry.paths.add(relativePath);
            if (entry.paths.size > MAX_WATCH_PATHS) entry.reconcile = "overflow";
          }
        }
        entry.lastEventAt = new Date().toISOString();
        entry.dirty = true;
        entry.changeVersion += 1;
        this.schedule(entry);
      });
      entry = {
        projectId,
        rootPath,
        debounceMs,
        startedAt: new Date().toISOString(),
        pending: false,
        indexing: false,
        lastEventAt: null,
        lastIndexAt: null,
        lastError: null,
        watcher,
        timer: null,
        dirty: initialIndex,
        run: null,
        controller: new AbortController(),
        reconcile: initialIndex ? "initial" : false,
        paths: new Set(),
        matcher,
        changeVersion: initialIndex ? 1 : 0,
        indexedVersion: 0,
      };
      watcher.on("error", (error) => {
        entry.lastError = { code: "WATCH_ERROR", message: error.message, at: new Date().toISOString() };
      });
      this.entries.set(projectId, entry);
      if (initialIndex) this.schedule(entry, 0);
      return publicStatus(entry);
    } catch (error) {
      throw new ProjectContextError(
        "WATCH_START_FAILED",
        `Unable to watch project root: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  stop(projectId: string): ProjectWatchStatus {
    const entry = this.entries.get(projectId);
    if (!entry) throw new ProjectContextError("WATCH_NOT_FOUND", `Project is not being watched: ${projectId}`);
    if (entry.timer) clearTimeout(entry.timer);
    entry.controller.abort();
    entry.watcher.close();
    this.entries.delete(projectId);
    return publicStatus(entry);
  }

  list(): ProjectWatchStatus[] {
    return [...this.entries.values()].map(publicStatus);
  }

  status(projectId: string): ProjectWatchStatus | undefined {
    const entry = this.entries.get(projectId);
    return entry && publicStatus(entry);
  }

  /** Schedule a disk reconciliation even if no filesystem event has arrived. */
  refreshSoon(projectId: string): ProjectWatchStatus {
    const entry = this.entries.get(projectId);
    if (!entry) throw new ProjectContextError("WATCH_NOT_FOUND", `Project is not being watched: ${projectId}`);
    if (!entry.run && !entry.reconcile) {
      entry.changeVersion++;
      entry.dirty = true;
      entry.reconcile = "refresh";
      this.schedule(entry, 0);
    }
    return publicStatus(entry);
  }

  /** Share the watcher's queue with project_open so file events during the scan are not lost. */
  async refresh<T>(projectId: string, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const entry = this.entries.get(projectId);
    if (!entry) throw new ProjectContextError("WATCH_NOT_FOUND", `Project is not being watched: ${projectId}`);
    while (entry.run) await entry.run;
    if (this.entries.get(projectId) !== entry) throw new ProjectContextError("INDEX_CANCELLED", "Project watcher stopped.");
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = null;
    let result!: T;
    await this.flush(entry, async () => { result = await work(entry.controller.signal); });
    return result;
  }

  async flushPending(projectId: string): Promise<ProjectWatchStatus | null> {
    let entry = this.entries.get(projectId);
    const targetVersion = entry?.changeVersion ?? 0;
    while (entry && entry.indexedVersion < targetVersion) {
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
      entry.pending = false;
      if (entry.run) {
        await entry.run;
      } else if (entry.dirty) {
        await this.flush(entry);
      } else {
        break;
      }
      entry = this.entries.get(projectId);
      if (entry?.lastError && entry.indexedVersion < targetVersion) {
        throw new ProjectContextError(entry.lastError.code, entry.lastError.message);
      }
    }
    return entry ? publicStatus(entry) : null;
  }

  stopAll(): void {
    for (const projectId of [...this.entries.keys()]) this.stop(projectId);
  }

  private schedule(entry: WatchEntry, delay = entry.debounceMs): void {
    if (entry.timer) clearTimeout(entry.timer);
    entry.pending = true;
    entry.timer = setTimeout(() => {
      entry.timer = null;
      void this.flushPending(entry.projectId).catch(() => undefined);
    }, delay);
  }

  private async flush(entry: WatchEntry, foreground?: () => Promise<void>): Promise<void> {
    if (this.entries.get(entry.projectId) !== entry) return;
    entry.pending = false;
    entry.dirty = false;
    entry.indexing = true;
    const targetVersion = entry.changeVersion;
    // Detach this batch before awaiting work. Events during the run, even for
    // the same file, belong to the next version and must survive its completion.
    const paths = !entry.reconcile && entry.lastIndexAt && !entry.lastError && entry.paths.size
      ? [...entry.paths] : undefined;
    // A clean full scan started after subscribing covers this initial batch.
    // Events during the wait are detached into the next batch below.
    const trigger = entry.reconcile || (paths ? "paths" : "baseline");
    // Other windows can cover a burst only if they started verification
    // after its last event. Manual refreshes and retries still run explicitly.
    const changedAt = trigger === "retry" ? null : trigger === "refresh" || trigger === "initial"
      ? (!entry.lastIndexAt && !entry.lastEventAt ? entry.startedAt : null) : entry.lastEventAt;
    entry.paths.clear();
    entry.reconcile = false;
    entry.run = (async () => {
      try {
        if (foreground) await foreground();
        else await this.runIndex(entry.projectId, changedAt, entry.controller.signal, paths, trigger);
        entry.indexedVersion = Math.max(entry.indexedVersion, targetVersion);
        entry.lastIndexAt = new Date().toISOString();
        if (entry.lastError?.code !== "WATCH_ERROR") entry.lastError = null;
      } catch (error) {
        entry.reconcile = "retry";
        const code = error instanceof ProjectContextError ? error.code : "INDEX_FAILED";
        entry.lastError = {
          code,
          message: error instanceof Error ? error.message : String(error),
          at: new Date().toISOString(),
        };
        if (foreground) throw error;
        entry.dirty = true;
      } finally {
        entry.indexing = false;
        entry.run = null;
        entry.dirty ||= entry.indexedVersion < entry.changeVersion;
        if (entry.dirty && this.entries.get(entry.projectId) === entry) this.schedule(entry, entry.lastError?.code === "INDEX_MIGRATION_RUNNING" ? 2000 : entry.debounceMs);
      }
    })();
    await entry.run;
  }
}

function ignoredWatchPath(matcher: Ignore, relativePath: string, eventType: string, rootPath: string): boolean {
  if (matcher.ignores(relativePath) || matcher.ignores(relativePath + "/") || isSensitivePath(relativePath)) return true;
  if (isCandidateTextFile(relativePath)) {
    // Windows reports directory metadata writes as changes during scans.
    // Structural changes still arrive as renames. Keep ambiguous events.
    if (process.platform === "win32" && eventType === "change") {
      try { return lstatSync(join(rootPath, relativePath)).isDirectory(); } catch { return false; }
    }
    return false;
  }
  if (eventType !== "rename") return true;
  // A moved directory can have a binary extension. Missing paths need a
  // subtree check in the indexer before they can safely be dismissed.
  try { return lstatSync(join(rootPath, relativePath)).isFile(); } catch { return false; }
}

function publicStatus(entry: WatchEntry): ProjectWatchStatus {
  return {
    projectId: entry.projectId,
    rootPath: entry.rootPath,
    debounceMs: entry.debounceMs,
    startedAt: entry.startedAt,
    pending: entry.pending,
    indexing: entry.indexing,
    lastEventAt: entry.lastEventAt,
    lastIndexAt: entry.lastIndexAt,
    lastError: entry.lastError,
  };
}
