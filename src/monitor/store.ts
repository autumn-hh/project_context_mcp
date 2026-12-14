import Database from "better-sqlite3";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export type CallEvent = {
  at: number;
  tool: string;
  projectId: string | null;
  ms: number;
  failed: boolean;
  fingerprint: string | null;
  resultDigest?: string | null;
  omittedFiles?: number | null;
  omittedWarnings?: number | null;
  omittedEvidence?: number | null;
  shortened?: number | null;
  compact: boolean | null;
  tokens: number | null;
  truncated: boolean | null;
  returned: number | null;
};

type StoredCall = Omit<CallEvent, "failed" | "compact" | "truncated"> & {
  failed: number;
  compact: number | null;
  truncated: number | null;
};

const FILE = "mcp-calls.sqlite";
const WEEK = 7 * 24 * 60 * 60 * 1000;
const LIMIT = 10_000;
const extraColumns = ["resultDigest", "omittedFiles", "omittedWarnings", "omittedEvidence", "shortened"];

function columns(db: Database.Database) {
  return new Set(db.prepare<[], {name: string}>("PRAGMA table_info(calls)").all().map(row => row.name));
}

// Separate from project databases so monitoring never travels with a project backup or sync.
export function recordCall(root: string, event: CallEvent): void {
  try {
    mkdirSync(root, { recursive: true });
    const db = new Database(join(root, FILE), { timeout: 20 });
    try {
      db.pragma("journal_mode = WAL");
      db.pragma("synchronous = NORMAL");
      db.transaction(() => {
        db.exec(`CREATE TABLE IF NOT EXISTS calls (
          id INTEGER PRIMARY KEY, at INTEGER NOT NULL, tool TEXT NOT NULL, projectId TEXT,
          ms REAL NOT NULL, failed INTEGER NOT NULL, fingerprint TEXT, compact INTEGER,
          tokens INTEGER, truncated INTEGER, returned INTEGER
        ); CREATE INDEX IF NOT EXISTS calls_at ON calls(at);`);
        const existing = columns(db);
        for (const name of extraColumns) {
          if (!existing.has(name)) db.exec(`ALTER TABLE calls ADD COLUMN ${name} ${name === "resultDigest" ? "TEXT" : "INTEGER"}`);
        }
        db.prepare(`INSERT INTO calls (at, tool, projectId, ms, failed, fingerprint, compact, tokens, truncated, returned,
          resultDigest, omittedFiles, omittedWarnings, omittedEvidence, shortened)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          event.at, event.tool, event.projectId, event.ms, Number(event.failed), event.fingerprint,
          event.compact === null ? null : Number(event.compact), event.tokens,
          event.truncated === null ? null : Number(event.truncated), event.returned,
          event.resultDigest ?? null, event.omittedFiles ?? null, event.omittedWarnings ?? null,
          event.omittedEvidence ?? null, event.shortened ?? null,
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
    const rows = db.prepare<[number, string | null, string | null], StoredCall>(`
      SELECT at, tool, projectId, ms, failed, fingerprint, compact, tokens, truncated, returned${extra.map(name => ", " + name).join("")}
      FROM calls WHERE at >= ? AND (? IS NULL OR projectId = ?) ORDER BY at, id
    `).all(Math.max(since, Date.now() - WEEK), projectId ?? null, projectId ?? null);
    return rows.map(row => ({
      ...row,
      failed: Boolean(row.failed),
      compact: row.compact === null ? null : Boolean(row.compact),
      truncated: row.truncated === null ? null : Boolean(row.truncated),
    }));
  } finally {
    db.close();
  }
}
