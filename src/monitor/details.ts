import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { redactLikelySecretLines } from '../indexing/file-policy.js';

const duration = 15 * 60_000;
const limit = 256 * 1024;
export const MONITOR_FILE = 'mcp-calls.sqlite';

function clean(db: Database.Database) {
  db.prepare('DELETE FROM detail_sessions WHERE expires <= ?').run(Date.now());
}

export function detailSession(root: string, project: string, enabled?: boolean, id?: string) {
  mkdirSync(root, {recursive:true});
  const db = new Database(join(root, MONITOR_FILE), {timeout: 200});
  try {
    db.pragma('foreign_keys = ON');
    db.pragma('secure_delete = ON');
    db.exec(`CREATE TABLE IF NOT EXISTS detail_sessions(project TEXT PRIMARY KEY, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS context_details(id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES detail_sessions(project) ON DELETE CASCADE, payload TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS details_project ON context_details(project);`);
    const data = db.transaction(() => {
      clean(db);
      if (enabled === false) db.prepare('DELETE FROM detail_sessions WHERE project=?').run(project);
      if (enabled) db.prepare('INSERT OR IGNORE INTO detail_sessions VALUES (?,?)').run(project, Date.now()+duration);
      const expires = db.prepare('SELECT expires FROM detail_sessions WHERE project=?').pluck().get(project) as number | undefined;
      const raw = id && expires && db.prepare('SELECT payload FROM context_details WHERE project=? AND id=?').pluck().get(project,id);
      return {expires: expires ?? null, detail: typeof raw === 'string' ? JSON.parse(raw) : null};
    }).immediate();
    if (data.expires && enabled) {
      setTimeout(() => {
        try { detailSession(root,project); } catch { /* retry on next access */ }
      }, Math.max(1,data.expires-Date.now()+50)).unref();
    }
    return data;
  } finally { db.close(); }
}

// Invoked inside the telemetry transaction. Never serialize a payload without an active lease.
export function saveDetail(db: Database.Database, project: string, at: number, snapshot: () => unknown) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='detail_sessions'").get()) return;
  clean(db);
  const expires = db.prepare('SELECT expires FROM detail_sessions WHERE project=?').pluck().get(project) as number | undefined;
  if (!expires || at < expires-duration || at >= expires) return;
  let masked = false;
  const payload = JSON.stringify(snapshot(), (key, value) => {
    if (/^(password|authorization|cookie|secret|api[_-]?key|(?:access|refresh)?[_-]?token|private[_-]?key)$/i.test(key)) {
      masked = true;
      return '[已遮蔽]';
    }
    if (typeof value !== 'string') return value;
    const clean = redactLikelySecretLines(value);
    if (!clean.redactedLines.length && !/Bearer\s+\S+|(?:ghp_|github_pat_|sk-)[\w-]{12,}|-----BEGIN [\w ]*PRIVATE KEY-----/i.test(value)) return value;
    masked = true;
    return '[已遮蔽]';
  });
  const id = randomUUID();
  const body = Buffer.byteLength(payload) > limit ? '{"oversize":true}' : '{"masked":'+masked+',"snapshot":'+payload+'}';
  db.prepare('INSERT INTO context_details VALUES (?,?,?)').run(id, project, body);
  db.prepare('DELETE FROM context_details WHERE rowid IN (SELECT rowid FROM context_details WHERE project=? ORDER BY rowid DESC LIMIT -1 OFFSET 30)').run(project);
  return id;
}
