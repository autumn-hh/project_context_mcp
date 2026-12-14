import Database from 'better-sqlite3';
import { join } from 'node:path';
import { z } from 'zod/v4';
import { sha256 } from '../shared/ids.js';
import { sessionWindow } from './session-window.js';

const file = 'context-recovery.sqlite';
const week = 7 * 24 * 3600_000;
const idle = 30 * 60_000;
const thread = z.uuidv7();
const task = /^task_[a-f0-9]{32}$/;
type Recovery = { taskId: string; sampledAt: number; updatedAt: string | null };
type Binding = {
  threadId: string; projectId: string; taskId: string; root: string; updatedAt: string | null;
  lastActive: number; prepared?: Recovery; saved?: boolean; compactions?: number;
};

// The task event log already contains immutable checkpoints. Keep only a local
// pointer, outside the repository, so a resume can load the latest task state.
function key(projectId: string, threadId: string) {
  return sha256(JSON.stringify([projectId,threadId]));
}

export async function readRecovery(storageRoot: string, projectId: string, threadId: unknown): Promise<Recovery | undefined> {
  if (process.env.PROJECT_CONTEXT_SESSION_WINDOW === '0' || !thread.safeParse(threadId).success) return;
  try {
    const db = new Database(join(storageRoot,file), {readonly:true, fileMustExist:true, timeout:20});
    try {
      const now = Date.now();
      const row = db.prepare('SELECT taskId,sampledAt,updatedAt FROM recovery WHERE id=? AND sampledAt BETWEEN ? AND ?')
        .get(key(projectId,threadId as string), now-week, now) as Recovery | undefined;
      if (row && task.test(row.taskId) && Number.isSafeInteger(row.sampledAt)) return row;
    } finally { db.close(); }
  } catch { /* No local bookmark or another process has the file locked. */ }
}

function persist(binding: Binding, bookmark: Recovery) {
  const db = new Database(join(binding.root,file), {timeout:20});
  try {
    db.transaction(() => {
      db.exec('CREATE TABLE IF NOT EXISTS recovery (id TEXT PRIMARY KEY,taskId TEXT,updatedAt TEXT,sampledAt INTEGER)');
      db.prepare('DELETE FROM recovery WHERE sampledAt < ?').run(Date.now()-week);
      db.prepare('INSERT INTO recovery (id,taskId,updatedAt,sampledAt) VALUES (?,?,?,?) ' +
        'ON CONFLICT(id) DO UPDATE SET taskId=excluded.taskId,updatedAt=excluded.updatedAt,sampledAt=excluded.sampledAt ' +
        'WHERE excluded.sampledAt>=recovery.sampledAt').run(key(binding.projectId,binding.threadId),bookmark.taskId,
          bookmark.updatedAt,bookmark.sampledAt);
    }).immediate();
  } finally { db.close(); }
}

function forget(root: string, id: string, taskId: string, obsolete: boolean) {
  try {
    const db = new Database(join(root,file), {fileMustExist:true,timeout:20});
    try {
      const condition = obsolete ? 'taskId<>?' : 'taskId=?';
      db.prepare('DELETE FROM recovery WHERE id=? AND ' + condition).run(id,taskId);
    } finally { db.close(); }
  } catch { /* Recovery always checks the authoritative task status. */ }
}

export class WindowWatch {
  private bindings = new Map<string,Binding>();
  private timer: NodeJS.Timeout | undefined;
  private polling = new Set<string>();

  constructor(private readonly sample = sessionWindow) {}

  bind(threadId: unknown, projectId: string, taskId: string, storageRoot: string, updatedAt?: string) {
    if (process.env.PROJECT_CONTEXT_SESSION_WINDOW === '0' || typeof threadId !== 'string'
      || !thread.safeParse(threadId).success || !task.test(taskId)) return;
    const id = key(projectId,threadId);
    if (this.bindings.get(id)?.taskId !== taskId) forget(storageRoot,id,taskId,true);
    this.bindings.delete(id);
    if (this.bindings.size >= 32) this.bindings.delete(this.bindings.keys().next().value!);
    const binding = {threadId,projectId,taskId,root:storageRoot,updatedAt:updatedAt ?? null,lastActive:Date.now()};
    this.bindings.set(id,binding);
    void this.poll(id,binding);
    this.timer ??= setInterval(() => {
      for (const [id,b] of this.bindings) {
        if (Date.now()-b.lastActive >= idle) this.bindings.delete(id);
        else void this.poll(id,b);
      }
      if (!this.bindings.size) this.close();
    },15_000).unref();
  }

  private async poll(id: string, b: Binding) {
    if (this.polling.has(id)) return;
    this.polling.add(id);
    try {
      const usage = await this.sample({threadId:b.threadId});
      if (!usage || this.bindings.get(id) !== b) return;
      b.lastActive = Math.max(b.lastActive,usage.sampledAt);
      const remaining = (usage.windowTokens-usage.usedTokens)/usage.windowTokens;
      // A compaction can happen between polls, skipping the critical band.
      const compacted = (usage.compactions ?? 0) > (b.compactions ?? 0);
      if (compacted && b.prepared && !b.saved) persist(b,b.prepared);
      b.compactions = usage.compactions ?? 0;
      if (remaining >= .1) {
        delete b.prepared;
        b.saved = false;
        return;
      }
      if (b.saved) return;
      b.prepared = {taskId:b.taskId,updatedAt:b.updatedAt,sampledAt:usage.sampledAt};
      if (remaining < .05) {
        persist(b,b.prepared);
        b.saved = true;
      }
    } catch { /* Optional sampling and local writes never interrupt tasks. */ }
    finally {
      this.polling.delete(id);
      const current = this.bindings.get(id);
      if (current && current !== b) void this.poll(id,current);
    }
  }

  taskFor(threadId: unknown, projectId: string) {
    if (process.env.PROJECT_CONTEXT_SESSION_WINDOW === '0' || typeof threadId !== 'string') return;
    const binding = this.bindings.get(key(projectId,threadId));
    if (binding && Date.now()-binding.lastActive < idle) return binding.taskId;
  }

  unbind(projectId: string, taskId: string) {
    for (const [id,b] of this.bindings) {
      if (b.projectId !== projectId || b.taskId !== taskId) continue;
      this.bindings.delete(id);
      forget(b.root,id,taskId,false);
    }
    if (!this.bindings.size) this.close();
  }

  close() {
    clearInterval(this.timer);
    this.timer = undefined;
    this.bindings.clear();
  }
}
