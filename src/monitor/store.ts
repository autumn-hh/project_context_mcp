import Database from "better-sqlite3";
import { MONITOR_FILE, saveDetail } from './details.js';
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import * as z from "zod/v4";
import { traceSchema, type CallTrace } from "./trace.js";

// Only persist the numeric budget observations and source, never thread IDs or session content.
export const windowSample = z.object({
  source: z.enum(["codex", "client"]), sampledAt: z.int().positive(),
  windowTokens: z.int().positive(), usedTokens: z.int().nonnegative(), remainingTokens: z.int().nonnegative(),
  originalLimit: z.int().positive(), adjustedLimit: z.int().positive(), requestedTokens: z.int().positive(),
  compactions: z.int().nonnegative().optional(),
});

export type CallEvent = {
  detailId?: string;
  at: number;
  tool: string;
  projectId: string | null;
  ms: number;
  failed: boolean;
  fingerprint: string | null;
  resultDigest?: string | null;
  historyIntent?: string | null;
  omittedFiles?: number | null;
  omittedWarnings?: number | null;
  omittedEvidence?: number | null;
  shortened?: number | null;
  compact: boolean | null;
  tokens: number | null;
  sample?: z.infer<typeof windowSample>;
  trace?: CallTrace;
  truncated: boolean | null;
  returned: number | null;
};

type StoredCall = Omit<CallEvent, "failed" | "compact" | "truncated"> & {
  windowJson?: string | null;
  traceJson?: string | null;
  failed: number;
  compact: number | null;
  truncated: number | null;
};

export const FILE = MONITOR_FILE;
const WEEK = 7 * 24 * 60 * 60 * 1000;
const LIMIT = 10_000;
const extraColumns = ["resultDigest", "omittedFiles", "omittedWarnings", "omittedEvidence", "shortened", "windowJson", "historyIntent", "traceJson"];

function columns(db: Database.Database) {
  return new Set(db.prepare<[], {name: string}>("PRAGMA table_info(calls)").all().map(row => row.name));
}

// Separate from project databases so monitoring never travels with a project backup or sync.
export function recordCall(root: string, event: CallEvent, snapshot?: () => unknown): void {
  try {
    mkdirSync(root, { recursive: true });
    const db = new Database(join(root, FILE), { timeout: 20 });
    try {
      db.pragma("journal_mode = WAL");
      db.pragma("synchronous = NORMAL");
      db.pragma('foreign_keys = ON');
      db.transaction(() => {
        db.exec(`CREATE TABLE IF NOT EXISTS calls (
          id INTEGER PRIMARY KEY, at INTEGER NOT NULL, tool TEXT NOT NULL, projectId TEXT,
          ms REAL NOT NULL, failed INTEGER NOT NULL, fingerprint TEXT, compact INTEGER,
          tokens INTEGER, truncated INTEGER, returned INTEGER
        ); CREATE INDEX IF NOT EXISTS calls_at ON calls(at);`);
        const existing = columns(db);
        for (const name of extraColumns) {
          const type = name === "resultDigest" || name.endsWith("Json") || name === "historyIntent" ? "TEXT" : "INTEGER";
          if (!existing.has(name)) db.exec(`ALTER TABLE calls ADD COLUMN ${name} ${type}`);
        }
        db.exec("CREATE INDEX IF NOT EXISTS calls_history ON calls(projectId, historyIntent, at DESC, id DESC) WHERE historyIntent IS NOT NULL");
        if (!existing.has('detailId')) db.exec('ALTER TABLE calls ADD COLUMN detailId TEXT');
        let detailId: string | undefined;
        if (snapshot && event.projectId && event.tool === 'project_context' && !event.failed) {
          try { detailId = saveDetail(db,event.projectId,event.at,snapshot); } catch { /* preserve metrics */ }
        }
        db.prepare(`INSERT INTO calls (at, tool, projectId, ms, failed, fingerprint, compact, tokens, truncated, returned,
          resultDigest, omittedFiles, omittedWarnings, omittedEvidence, shortened, windowJson, historyIntent, traceJson,detailId)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          event.at, event.tool, event.projectId, event.ms, Number(event.failed), event.fingerprint,
          event.compact === null ? null : Number(event.compact), event.tokens,
          event.truncated === null ? null : Number(event.truncated), event.returned,
          event.resultDigest ?? null, event.omittedFiles ?? null, event.omittedWarnings ?? null,
          event.omittedEvidence ?? null, event.shortened ?? null,
          encode(windowSample, event.sample), event.historyIntent ?? null, encode(traceSchema, event.trace), detailId ?? null,
        );
        db.prepare("DELETE FROM calls WHERE at < ?").run(Date.now() - WEEK);
        db.prepare(`DELETE FROM calls WHERE id IN (
          SELECT id FROM calls ORDER BY at DESC, id DESC LIMIT -1 OFFSET ?
        )`).run(LIMIT);
      }).immediate();
    } finally {
      db.close();
    }
  } catch {
    // Telemetry is best effort. A busy or unavailable store must not fail the tool.
  }
}

export function readCalls(root: string, since: number, projectId?: string): CallEvent[] {
  const file = join(root, FILE);
  if (!existsSync(file)) return [];
  const db = new Database(file, { readonly: true, timeout: 100 });
  try {
    // A second process may still be creating the table in its first transaction.
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'calls'").get()) return [];
    const existing = columns(db);
    const extra = extraColumns.filter(name => existing.has(name));
    if (existing.has('detailId')) extra.push('detailId');
    const rows = db.prepare<[number, string | null, string | null], StoredCall>(`
      SELECT at, tool, projectId, ms, failed, fingerprint, compact, tokens, truncated, returned${extra.map(name => ", " + name).join("")}
      FROM calls WHERE at >= ? AND (? IS NULL OR projectId = ?) ORDER BY at, id
    `).all(Math.max(since, Date.now() - WEEK), projectId ?? null, projectId ?? null);
    return rows.map(({ windowJson, traceJson, historyIntent, detailId, ...row }) => ({
      ...row,
      ...(detailId ? {detailId} : {}),
      ...(historyIntent ? {historyIntent} : {}),
      ...decode("sample", windowSample, windowJson),
      ...decode("trace", traceSchema, traceJson),
      failed: Boolean(row.failed),
      compact: row.compact === null ? null : Boolean(row.compact),
      truncated: row.truncated === null ? null : Boolean(row.truncated),
    }));
  } finally {
    db.close();
  }
}

function encode(schema: z.ZodType, data: unknown) {
  if (!data) return null;
  const result = schema.safeParse(data);
  return result.success ? JSON.stringify(result.data) : null;
}

function decode(key: "sample" | "trace", schema: z.ZodType, json?: string | null) {
  if (json) {
    try {
      const result = schema.safeParse(JSON.parse(json));
      if (result.success) return { [key]: result.data };
    } catch { /* Keep the rest of the call if a sample is corrupt. */ }
  }
  return {};
}
