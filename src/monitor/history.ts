import Database from 'better-sqlite3';
import { join } from 'node:path';
import { FILE } from './store.js';

// Count each distinct request once, using its newest
// observation. Limit the indexed scan even if one query is repeated indefinitely.
export function historyBoost(root: string, projectId: string, intent: string): number {
  if (process.env.PROJECT_CONTEXT_MONITOR === '0') return 0;
  try {
    const db = new Database(join(root, FILE), { readonly:true, fileMustExist:true, timeout:10 });
    try {
      const now = Date.now();
      // capture sets historyIntent only for eligible automatic, single-project calls.
      const rows = db.prepare<[string,string,number,number],{fingerprint:string; omittedEvidence:number; omittedFiles:number|null}>(
        'SELECT fingerprint, omittedEvidence, omittedFiles FROM calls WHERE projectId = ? AND historyIntent = ? ' +
        'AND at BETWEEN ? AND ? AND failed = 0 AND compact = 1 AND fingerprint IS NOT NULL ' +
        'AND omittedEvidence IS NOT NULL ORDER BY at DESC, id DESC LIMIT 32'
      ).all(projectId,intent,now - 7*86400000,now);
      const seen = new Set<string>();
      let misses = 0;
      let evidenceMisses = 0;
      for (const row of rows) {
        if (seen.has(row.fingerprint)) continue;
        seen.add(row.fingerprint);
        if (row.omittedEvidence > 0) evidenceMisses++;
        if (row.omittedEvidence > 0 || (row.omittedFiles ?? 0) > 0) misses++;
        // Stop carrying older pressure forward after two distinct clean results.
        if (seen.size === 2 && misses === 0) return 0;
        if (seen.size === 5) break;
      }
      // File lists alone justify one step. Reserve two for sustained evidence loss.
      return evidenceMisses === 5 ? 1000 : misses >= 3 ? 500 : 0;
    } finally { db.close(); }
  } catch { return 0; } // Legacy schema, no samples or a busy store.
}
