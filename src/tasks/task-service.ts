import {commandDigest,evidence} from './native-evidence.js';
import { deliveriesSchema, deliveryIssue, expectedDeliveriesSchema, type ExpectedDeliveries, type DeliveryEvidence } from './delivery-evidence.js';
import type { SqliteDatabase } from "../storage/database.js";
import { createId, nowIso } from "../shared/ids.js";
import { ProjectContextError } from "../shared/errors.js";
import { createHash } from "node:crypto";
import { taskWorkflowSchema, type TaskWorkflow } from './task-workflow.js';
import { summarizeVerification } from './task-verification.js';

export interface TaskCheckpoint extends TaskWorkflow {
  summary?: string;
  completed: string[];
  next: string[];
  changedFiles: string[];
  deliveries?: DeliveryEvidence;
  expectedDeliveries?: ExpectedDeliveries;
  verification: Array<{ command: string; status: string; summary?: string }>;
  blockers: string[];
  risks: string[];
}

/** Omitted fields preserve current state; an explicit empty array clears it. */
export type TaskCheckpointPatch = { [K in keyof TaskCheckpoint]?: TaskCheckpoint[K] | undefined };

export interface TaskRecord {
  id: string;
  goal: string;
  status: "in_progress" | "completed" | "cancelled";
  checkpoint: TaskCheckpoint;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export type TaskEventKind = "created" | "checkpoint" | "completed" | "cancelled" | "migration_snapshot";

export interface TaskEvent {
  sequence: number;
  taskId: string;
  kind: TaskEventKind;
  recordedAt: string;
  source: string;
  snapshot: TaskRecord;
}

export interface TaskHistoryPage {
  items: TaskEvent[];
  total: number;
  limit: number;
  offset: number;
}

export interface TaskCheckpointOptions {
  requestId?: string;
  source?: string;
  expectedUpdatedAt?: string;
  expectedRevision?: number;
}

interface TaskRow {
  id: string; goal: string; status: TaskRecord["status"]; checkpoint_json: string;
  created_at: string; updated_at: string; completed_at: string | null;
}

const emptyCheckpoint = (): TaskCheckpoint => ({
  completed: [], next: [], changedFiles: [], verification: [], blockers: [], risks: [],
});

export function startTask(db: SqliteDatabase, goal: string, options: { source?: string; requestId?: string; requestScope?:string } & TaskWorkflow = {}): TaskRecord {
  const source = validateIdentifier(options.source ?? "local", "source", 80);
  const key = options.requestId === undefined ? undefined : createHash('sha256')
    .update(canonicalJson([options.requestScope,source,validateIdentifier(options.requestId,'requestId',128)])).digest('hex');
  const timestamp = nowIso();
  const task: TaskRecord = {
    id: key ? 'task_'+key.slice(0,32) : createId("task"), goal: goal.trim(), status: "in_progress", checkpoint: emptyCheckpoint(),
    createdAt: timestamp, updatedAt: timestamp, completedAt: null,
  };
  if (!task.goal) throw new ProjectContextError("INVALID_TASK", "Task goal is required.");
  task.checkpoint = { ...task.checkpoint, stage: 'executing', ...workflow(options) };
  validateWorkflow(task.checkpoint);
  return db.transaction(() => {
    if (key && db.prepare('SELECT 1 FROM tasks WHERE id=?').get(task.id)) {
      // Compare the original event, never the mutable checkpoint. A retry cannot reopen a task.
      const created=db.prepare("SELECT snapshot_json FROM task_events WHERE task_id=? AND kind='created' ORDER BY sequence LIMIT 1").pluck().get(task.id);
      const initial=typeof created==='string' ? JSON.parse(created) as TaskRecord : undefined;
      if (!initial || initial.goal!==task.goal || canonicalJson(initial.checkpoint)!==canonicalJson(task.checkpoint))
        throw new ProjectContextError('TASK_REQUEST_CONFLICT','Task start request ID already used with different content.');
      return getTask(db,task.id);
    }
    db.prepare(`
      INSERT INTO tasks (id, goal, status, checkpoint_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(task.id, task.goal, task.status, JSON.stringify(task.checkpoint), task.createdAt, task.updatedAt);
    appendEvent(db, task, "created", source);
    return task;
  }).immediate();
}

export function checkpointTask(
  db: SqliteDatabase, taskId: string, checkpoint: TaskCheckpointPatch, options: TaskCheckpointOptions = {},
): TaskRecord {
  const source = validateIdentifier(options.source ?? "local", "source", 80);
  const requestId = options.requestId === undefined ? undefined : validateIdentifier(options.requestId, "requestId", 128);
  if (requestId?.startsWith('reopen:')) throw new ProjectContextError('INVALID_TASK_OPTIONS', 'The reopen: request namespace is reserved.');
  const payload = canonicalJson(checkpoint);
  const payloadHash = createHash("sha256").update(payload).digest("hex");
  return db.transaction(() => {
    const current = getTask(db, taskId);
    if (requestId !== undefined) {
      const receipt = db.prepare("SELECT payload_hash FROM task_checkpoint_requests WHERE task_id = ? AND request_id = ?")
        .get(taskId, requestId) as { payload_hash: string } | undefined;
      if (receipt) {
        if (receipt.payload_hash !== payloadHash) {
          throw new ProjectContextError("TASK_REQUEST_CONFLICT", "This checkpoint request ID was already used with different content.");
        }
        // Return current state: retrying an old request must never revert newer work.
        return current;
      }
      db.prepare("INSERT INTO task_checkpoint_requests (task_id, request_id, payload_hash) VALUES (?, ?, ?)")
        .run(taskId, requestId, payloadHash);
    }
    if (options.expectedUpdatedAt !== undefined && current.updatedAt !== options.expectedUpdatedAt) {
      throw new ProjectContextError('TASK_UPDATE_CONFLICT', '任务已更新，请刷新后再保存。');
    }
    if (options.expectedRevision !== undefined && options.expectedRevision !== db.prepare('SELECT COALESCE(MAX(sequence),0) FROM task_events WHERE task_id=?').pluck().get(taskId)) {
      throw new ProjectContextError('TASK_UPDATE_CONFLICT', '任务已更新，请刷新后再保存。');
    }
    const merged = mergeCheckpoint(current.checkpoint, checkpoint);
    if (checkpoint.expectedDeliveries !== undefined && source !== 'mcp:pipeline' && current.checkpoint.expectedDeliveries?.length &&
        db.prepare("SELECT 1 FROM task_events WHERE task_id=? AND kind='created' AND source='mcp:pipeline'").get(taskId) &&
        !current.checkpoint.expectedDeliveries.every(goal => merged.expectedDeliveries?.some(next => canonicalJson(next) === canonicalJson(goal)))) {
      throw new ProjectContextError('TASK_TRANSITION_BLOCKED','本轮已登记的交付目标不能在验收时移除，请在新指令中修订目标');
    }
    if (current.checkpoint.stage === 'paused' &&
        source !== 'mcp:control' && (merged.stage !== 'paused' || merged.waitingReason !== current.checkpoint.waitingReason) &&
        db.prepare("SELECT 1 FROM task_events WHERE task_id=? AND kind='created' AND source='mcp:pipeline'").get(taskId)) {
      throw new ProjectContextError('TASK_TRANSITION_BLOCKED','原生任务已暂停，请先恢复');
    }
    validateWorkflow(merged);
    if (current.status !== 'in_progress' && (canonicalJson(merged.next) !== canonicalJson(current.checkpoint.next)
      || (canonicalJson(merged.changedFiles) !== canonicalJson(current.checkpoint.changedFiles) &&
        db.prepare("SELECT 1 FROM task_events WHERE task_id=? AND kind='created' AND source='mcp:pipeline'").get(taskId))
      || canonicalJson(merged.blockers) !== canonicalJson(current.checkpoint.blockers)
      || canonicalJson(merged.acceptance ?? []) !== canonicalJson(current.checkpoint.acceptance ?? [])
      || canonicalJson(merged.verification) !== canonicalJson(current.checkpoint.verification)
      || canonicalJson(merged.deliveries ?? []) !== canonicalJson(current.checkpoint.deliveries ?? [])
      || canonicalJson(merged.expectedDeliveries ?? []) !== canonicalJson(current.checkpoint.expectedDeliveries ?? [])
      || merged.stage !== current.checkpoint.stage)) {
      throw new ProjectContextError('TASK_REOPEN_REQUIRED', 'Closed tasks only accept explanatory notes. Reopen before adding required work or verification.');
    }
    const storedPayload = canonicalJson(merged);
    if (canonicalJson(current.checkpoint) === storedPayload) return current;
    db.prepare("UPDATE tasks SET checkpoint_json = ?, updated_at = ? WHERE id = ?")
      .run(storedPayload, nowIso(), taskId);
    const task = getTask(db, taskId);
    appendEvent(db, task, "checkpoint", source);
    return task;
  }).immediate();
}

/** User acceptance applies only to the original handoff, never to a reopened or edited snapshot. */
export function awaitingNativeReview(db: SqliteDatabase, task: TaskRecord) {
  const c = task.checkpoint;
  const pending = c.acceptance?.filter(item => item.status === 'pending') ?? [];
  return task.status === 'in_progress' && c.stage === 'acceptance' && pending.length === 1 &&
    pending[0]?.criterion === '等待用户验收' && !c.next.length && !c.blockers.length &&
    c.verification.length > 0 && !summarizeVerification(c.verification).unresolved &&
    c.acceptance?.every(item => item.status === 'pending' || item.evidence?.trim()) &&
    db.prepare('SELECT source FROM task_events WHERE task_id=? ORDER BY sequence DESC LIMIT 1').pluck().get(task.id) === 'agent:result';
}

export function completeTask(
  db: SqliteDatabase, taskId: string, checkpoint?: TaskCheckpointPatch, options: Pick<TaskCheckpointOptions, 'source' | 'expectedRevision'> & {projectRoot?:string; confirmReview?:boolean} = {},
): TaskRecord {
  const source = validateIdentifier(options.source ?? "local", "source", 80);
  return db.transaction(() => {
    const current = getTask(db, taskId);
    if (options.confirmReview && (checkpoint || options.expectedRevision === undefined)) {
      throw new ProjectContextError('INVALID_TASK_OPTIONS','确认验收必须提供当前任务版本，且不能同时改写验收内容');
    }
    if (current.status === "completed") {
      if (options.confirmReview) {
        const last = db.prepare('SELECT sequence,source FROM task_events WHERE task_id=? ORDER BY sequence DESC LIMIT 2')
          .all(taskId) as {sequence:number;source:string}[];
        if (last[0]?.source !== 'mcp:review' || last[1]?.sequence !== options.expectedRevision) {
          throw new ProjectContextError('TASK_UPDATE_CONFLICT','任务已经完成，请刷新验收结果');
        }
      }
      return current;
    }
    checkRevision(db, taskId, options.expectedRevision);
    if (current.status !== "in_progress") {
      throw new ProjectContextError("TASK_TRANSITION_BLOCKED", `Only an in-progress task can be completed: ${taskId}`);
    }
    const native = db.prepare("SELECT 1 FROM task_events WHERE task_id=? AND kind='created' AND source='mcp:pipeline'").get(taskId);
    if (current.checkpoint.stage === 'paused' && native) {
      throw new ProjectContextError('TASK_TRANSITION_BLOCKED','原生任务已暂停，请先恢复');
    }
    if (options.confirmReview) {
      if (!native || !awaitingNativeReview(db,current)) {
        throw new ProjectContextError('TASK_ACCEPTANCE_REQUIRED','仅可确认原生会话本轮已交接且仅等待用户验收的任务');
      }
      checkpoint = {acceptance:current.checkpoint.acceptance!.map(item => item.status === 'pending'
        ? {...item,status:'passed',evidence:'用户确认验收任务版本 ' + options.expectedRevision} : item)};
    }
    const finalCheckpoint = checkpoint ? mergeCheckpoint(current.checkpoint, checkpoint) : current.checkpoint;
    const issues = completionIssues(finalCheckpoint);
    if (native) {
      if (finalCheckpoint.stage !== 'acceptance' || !finalCheckpoint.verification.length) issues.push('原生任务需要验收阶段和实际验证记录');
      const outcome = db.prepare(`SELECT d.state,d.instruction_id FROM task_session_deliveries d JOIN task_instructions i ON i.id=d.instruction_id
        WHERE i.task_id=? ORDER BY d.sequence DESC LIMIT 1`).get(taskId) as {state:string,instruction_id:string}|undefined;
      if (outcome?.state !== 'completed') issues.push('尚未收到原生会话成功回执');
      if (!issues.length && outcome) {
        const proof=evidence(db,outcome.instruction_id);
        if(summarizeVerification(finalCheckpoint.verification).current.some(v=>!proof.commands.has(commandDigest(v.command))))
          issues.push('验证命令缺少本轮成功执行回执');
        const reservedAt = db.prepare("SELECT recorded_at FROM task_events WHERE task_id=? AND source='terminal:reserved' ORDER BY sequence DESC LIMIT 1").pluck().get(taskId) as string | undefined;
        const issue = options.projectRoot ? deliveryIssue(options.projectRoot,finalCheckpoint.changedFiles,finalCheckpoint.deliveries,{
          expected:[...(current.checkpoint.expectedDeliveries ?? []),...(checkpoint?.expectedDeliveries ?? [])],
          sourceBaseline:proof.baseline, verification:finalCheckpoint.verification, reservedAt:reservedAt ?? '',
        }) : '缺少原生项目根目录';
        if (issue) issues.push(issue);
      }
    }
    if (db.prepare("SELECT 1 FROM task_instructions WHERE task_id = ? AND status IN ('pending', 'claimed') LIMIT 1").get(taskId)) {
      issues.push('仍有未处理的下发指令，请先领取并回写处理结果。');
    }
    if (issues.length) throw new ProjectContextError('TASK_ACCEPTANCE_REQUIRED', issues.join(' '));
    const timestamp = nowIso();
    if (checkpoint) {
      db.prepare(`
        UPDATE tasks SET status = 'completed', checkpoint_json = ?, updated_at = ?, completed_at = ? WHERE id = ?
      `).run(JSON.stringify(finalCheckpoint), timestamp, timestamp, taskId);
    } else {
      db.prepare("UPDATE tasks SET status = 'completed', updated_at = ?, completed_at = ? WHERE id = ?")
        .run(timestamp, timestamp, taskId);
    }
    const task = getTask(db, taskId);
    appendEvent(db, task, "completed", source);
    return task;
  }).immediate();
}

export function completionIssues(checkpoint: TaskCheckpoint): string[] {
  validateWorkflow(checkpoint);
  const issues: string[] = [];
  if (!checkpoint.summary?.trim() && !checkpoint.completed.some(item => item.trim())) issues.push('请先记录最终结论。');
  if (checkpoint.next.length || checkpoint.blockers.length) issues.push('仍有必要下一步或阻塞，请保留未完成并更新进展。');
  if (['backlog','waiting','paused','untriaged'].includes(checkpoint.stage ?? '')) issues.push('请先核对工作阶段，完成验收后再关闭。');
  if (!checkpoint.acceptance?.length) issues.push('请记录完成条件和对应验收证据。');
  if (checkpoint.acceptance?.some(item => item.status !== 'passed' || !item.evidence?.trim())) issues.push('每项完成条件均需通过并提供具体证据。');
  // Entries are ordered attempts. A later pass of the same command supersedes
  // its earlier failure; a different successful command does not erase it.
  if (summarizeVerification(checkpoint.verification).unresolved) {
    issues.push('仍有未通过或未执行的验证，请记录同一验证的最新通过结果，或明确修订必要验证范围。');
  }
  return issues;
}

export function reopenTask(db: SqliteDatabase, taskId: string, reason: string, options: TaskCheckpointOptions = {}): TaskRecord {
  const source = validateIdentifier(`${options.source ?? 'local'}:reopen`, 'source', 80);
  if (!reason.trim() || reason.length > 2000) throw new ProjectContextError('INVALID_TASK', 'A reopening reason (1–2000 characters) is required.');
  const requestId = options.requestId === undefined ? undefined
    : 'reopen:' + createHash('sha256').update(validateIdentifier(options.requestId, 'requestId', 128)).digest('hex');
  if (requestId === undefined || options.expectedRevision === undefined
    || (options.expectedRevision !== undefined && (!Number.isSafeInteger(options.expectedRevision) || options.expectedRevision < 0))) {
    throw new ProjectContextError('INVALID_TASK_OPTIONS', 'Reopening retries require both requestId and expectedRevision.');
  }
  const payloadHash = createHash('sha256').update(canonicalJson({reason:reason.trim(), expectedRevision:options.expectedRevision})).digest('hex');
  return db.transaction(() => {
    const current = getTask(db, taskId);
    if (requestId !== undefined) {
      const receipt = db.prepare('SELECT payload_hash FROM task_checkpoint_requests WHERE task_id=? AND request_id=?').get(taskId, requestId) as {payload_hash:string} | undefined;
      if (receipt) {
        if (receipt.payload_hash !== payloadHash) throw new ProjectContextError('TASK_REQUEST_CONFLICT', 'Reopen request ID was already used with different content.');
        return current;
      }
      if (options.expectedRevision !== db.prepare('SELECT COALESCE(MAX(sequence),0) FROM task_events WHERE task_id=?').pluck().get(taskId)) {
        throw new ProjectContextError('TASK_UPDATE_CONFLICT', '任务已更新，请刷新后再重新打开。');
      }
      db.prepare('INSERT INTO task_checkpoint_requests (task_id,request_id,payload_hash) VALUES (?,?,?)').run(taskId,requestId,payloadHash);
    }
    if (current.status === 'in_progress') return current;
    const checkpoint: TaskCheckpoint = { ...current.checkpoint, stage: 'acceptance',
      next: [reason.trim()], acceptance: [...(current.checkpoint.acceptance ?? []), { criterion: reason.trim(), status: 'pending' }] };
    validateWorkflow(checkpoint);
    db.prepare("UPDATE tasks SET status='in_progress', completed_at=NULL, checkpoint_json=?, updated_at=? WHERE id=?")
      .run(JSON.stringify(checkpoint), nowIso(), taskId);
    const task = getTask(db, taskId);
    // Compatible event kind, explicit source; original completion remains immutable.
    appendEvent(db, task, 'checkpoint', source);
    return task;
  }).immediate();
}

function mergeCheckpoint(current: TaskCheckpoint, patch: TaskCheckpointPatch): TaskCheckpoint {
  return { ...current, ...Object.fromEntries(Object.entries(patch).filter(([,value]) => value !== undefined)) };
}

function workflow(value: TaskWorkflow): TaskWorkflow {
  return taskWorkflowSchema.parse(Object.fromEntries(['stage','acceptance','waitingReason']
    .filter(key => value[key as keyof TaskWorkflow] !== undefined).map(key => [key,value[key as keyof TaskWorkflow]])));
}

function validateWorkflow(checkpoint: TaskCheckpoint): void {
  workflow(checkpoint);
  if (checkpoint.deliveries !== undefined) deliveriesSchema.parse(checkpoint.deliveries);
  if (checkpoint.expectedDeliveries !== undefined) expectedDeliveriesSchema.parse(checkpoint.expectedDeliveries);
  if (['waiting','paused'].includes(checkpoint.stage ?? '') && !checkpoint.waitingReason?.trim()) {
    throw new ProjectContextError('INVALID_TASK_STAGE', 'Waiting or paused tasks require a reason; pause only on explicit user instruction.');
  }
}

export function cancelTask(db: SqliteDatabase, taskId: string, options: Pick<TaskCheckpointOptions, 'source' | 'expectedRevision'> = {}): TaskRecord {
  const source = validateIdentifier(options.source ?? "local", "source", 80);
  return db.transaction(() => {
    const current = getTask(db, taskId);
    if (current.status === "cancelled") return current;
    checkRevision(db, taskId, options.expectedRevision);
    if (current.status !== "in_progress") {
      throw new ProjectContextError("TASK_TRANSITION_BLOCKED", `Only an in-progress task can be cancelled: ${taskId}`);
    }
    const timestamp = nowIso();
    db.prepare("UPDATE tasks SET status = 'cancelled', updated_at = ?, completed_at = ? WHERE id = ?")
      .run(timestamp, timestamp, taskId);
    db.prepare("UPDATE task_instructions SET status = 'cancelled', resolved_at = ? WHERE task_id = ? AND status IN ('pending', 'claimed')")
      .run(timestamp, taskId);
    const task = getTask(db, taskId);
    appendEvent(db, task, "cancelled", source);
    return task;
  }).immediate();
}

export function listTasks(db: SqliteDatabase, status = "in_progress", limit = 20): TaskRecord[] {
  return (db.prepare("SELECT * FROM tasks WHERE status = ? ORDER BY updated_at DESC LIMIT ?")
    .all(status, limit) as TaskRow[]).map(mapTask);
}

export function getTask(db: SqliteDatabase, taskId: string): TaskRecord {
  const row = db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId) as TaskRow | undefined;
  if (!row) throw new ProjectContextError("TASK_NOT_FOUND", `Unknown task: ${taskId}`);
  return mapTask(row);
}

export function checkRevision(db: SqliteDatabase, taskId: string, revision?: number): void {
  if (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 0
    || revision !== db.prepare('SELECT COALESCE(MAX(sequence),0) FROM task_events WHERE task_id=?').pluck().get(taskId))) {
    throw new ProjectContextError('TASK_UPDATE_CONFLICT', '任务已更新，请刷新并核对最新内容后再操作。');
  }
}

export function taskDetail(db: SqliteDatabase, taskId: string): TaskRecord & {revision:number} {
  return db.transaction(() => ({...getTask(db,taskId),
    revision:Number(db.prepare('SELECT COALESCE(MAX(sequence),0) FROM task_events WHERE task_id=?').pluck().get(taskId))}))();
}

export function listTaskHistory(
  db: SqliteDatabase, taskId: string, options: { limit?: number; offset?: number } = {},
): TaskHistoryPage {
  const limit = options.limit ?? 20;
  const offset = options.offset ?? 0;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0 || offset > 100_000) {
    throw new ProjectContextError("INVALID_TASK_PAGINATION", "History limit must be 1–100 and offset must be an integer between 0 and 100000.");
  }
  return db.transaction(() => {
    getTask(db, taskId);
    const { total } = db.prepare("SELECT COUNT(*) AS total FROM task_events WHERE task_id = ?")
      .get(taskId) as { total: number };
    const rows = db.prepare(`SELECT sequence, task_id, kind, recorded_at, source, snapshot_json
      FROM task_events WHERE task_id = ? ORDER BY sequence DESC LIMIT ? OFFSET ?`)
      .all(taskId, limit, offset) as Array<{
        sequence: number; task_id: string; kind: TaskEventKind; recorded_at: string; source: string; snapshot_json: string;
      }>;
    return {
      items: rows.map(row => ({ sequence: row.sequence, taskId: row.task_id, kind: row.kind,
        recordedAt: row.recorded_at, source: row.source, snapshot: JSON.parse(row.snapshot_json) as TaskRecord })),
      total, limit, offset,
    };
  })();
}

function appendEvent(db: SqliteDatabase, task: TaskRecord, kind: TaskEventKind, source: string): void {
  db.prepare("INSERT INTO task_events (task_id, kind, recorded_at, source, snapshot_json) VALUES (?, ?, ?, ?, ?)")
    .run(task.id, kind, nowIso(), source, JSON.stringify(task));
}

/** Advance the task revision together with a change to its dispatch records. */
export function recordTaskActivity(db: SqliteDatabase, taskId: string, source: string): void {
  db.prepare("UPDATE tasks SET updated_at = ? WHERE id = ?").run(nowIso(), taskId);
  appendEvent(db, getTask(db, taskId), "checkpoint", source);
}

function validateIdentifier(value: string, name: string, maximum: number): string {
  if (typeof value !== "string" || value.length < 1 || value.length > maximum || !/^[a-zA-Z0-9_.:/-]+$/.test(value)) {
    throw new ProjectContextError("INVALID_TASK_OPTIONS", `${name} must be a 1–${maximum} character identifier using letters, digits, _, ., :, / or -.`);
  }
  return value;
}

// Object-key order is irrelevant; array order and all serialized values remain meaningful.
function canonicalJson(value: unknown): string {
  function sort(item: unknown): unknown {
    if (Array.isArray(item)) return item.map(sort);
    if (item !== null && typeof item === "object") {
      return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
        .map(([key, child]) => [key, sort(child)]));
    }
    return item;
  }
  return JSON.stringify(sort(JSON.parse(JSON.stringify(value))));
}

function mapTask(row: TaskRow): TaskRecord {
  return {
    id: row.id, goal: row.goal, status: row.status,
    checkpoint: JSON.parse(row.checkpoint_json) as TaskCheckpoint,
    createdAt: row.created_at, updatedAt: row.updated_at, completedAt: row.completed_at,
  };
}
