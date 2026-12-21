import { z } from 'zod/v4';
import type { SqliteDatabase } from '../storage/database.js';
import { sha256 } from '../shared/ids.js';
import { ProjectContextError } from '../shared/errors.js';
import { containsLikelySecret } from '../indexing/file-policy.js';
import { getMemory, type MemoryRecord } from './memory-service.js';

export const eventIdSchema = z.string().min(1).max(2048).refine(id =>
  id === id.trim() && !id.includes(String.fromCharCode(0)) && !containsLikelySecret(id), 'Invalid external event ID');

export function lookupEvent(db: SqliteDatabase, sourceKind: string, externalEventId: string) {
  const row = db.prepare(`SELECT memory_id, payload_hash FROM memory_event_receipts
    WHERE source_kind = ? AND event_id = ?`).get(sourceKind, eventIdSchema.parse(externalEventId)) as
    {memory_id: string; payload_hash: string} | undefined;
  if (!row) return { found: false, complete: true } as const;
  return { found: true, complete: true, memoryId: row.memory_id, payloadHash: row.payload_hash,
    memory: getMemory(db, row.memory_id) } as const;
}

// Serialize competing writers before checking the receipt. Nested memory writes use savepoints.
export function rememberEvent<T extends MemoryRecord>(db: SqliteDatabase,
  input: {sourceKind: string; externalEventId?: string; scope?: string[]; status?: string}, write: () => T) {
  const id = input.externalEventId;
  if (id === undefined) return db.transaction(write)();
  const payloadHash = sha256(JSON.stringify({ ...input, scope: input.scope ?? [], status: input.status ?? 'active' },
    (_, value) => value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value));
  return db.transaction(() => {
    const existing = lookupEvent(db, input.sourceKind, id);
    if (existing.found) {
      if (existing.payloadHash !== payloadHash) throw new ProjectContextError('MEMORY_EVENT_CONFLICT',
        'External event already accepted with a different payload.');
      return existing.memory;
    }
    const memory = write();
    db.prepare(`INSERT INTO memory_event_receipts (source_kind, event_id, payload_hash, memory_id)
      VALUES (?, ?, ?, ?)`).run(input.sourceKind, id, payloadHash, memory.id);
    return memory;
  }).immediate();
}
