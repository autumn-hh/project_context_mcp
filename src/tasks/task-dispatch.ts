import { z } from "zod/v4";
import { ProjectContextError } from "../shared/errors.js";
import { createId, nowIso } from "../shared/ids.js";
import type { SqliteDatabase } from "../storage/database.js";
import { checkpointTask, checkRevision, getTask, recordTaskActivity, startTask } from "./task-service.js";
import { taskSessionUrlSchema } from "./task-session-link.js";

const identifier = z.string().min(1).max(128).regex(/^[a-zA-Z0-9_.:/-]+$/);
const message = z.string().trim().min(1).max(4000);
export const LOCAL_EXECUTION_PROJECT_ID = "local-codex";
export const localSessionIdSchema = z.string().uuid().transform(id => id.toLowerCase());
export const localExecutionSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("new") }).strict(),
  z.object({ mode: z.literal("existing"), sessionId: localSessionIdSchema }).strict(),
]);
export type LocalExecution = z.output<typeof localExecutionSchema>;
export interface LocalExecutionBinding {
  mode: "new" | "existing";
  sessionId: string | null;
  provisioning: boolean;
}

import { expectedDeliveriesSchema } from './delivery-evidence.js';
export const dispatchTaskSchema = z.object({
  taskId: identifier.optional(), text: message, requestId: identifier, sessionUrl: taskSessionUrlSchema.optional(),
  expectedDeliveries: expectedDeliveriesSchema.optional(),
  localExecution: localExecutionSchema.optional(),
  expectedRevision: z.number().int().nonnegative().optional(),
}).strict();
export const claimTaskInstructionSchema = z.object({
  taskId: identifier.optional(), instructionId: identifier.optional(), workerId: identifier,
}).strict();
export const resolveTaskInstructionSchema = z.object({
  taskId: identifier, instructionId: identifier, workerId: identifier, result: message,
}).strict();
const runnerResultSchema = resolveTaskInstructionSchema.extend({ result: z.string().trim().min(1).max(131072) });

export interface TaskInstruction {
  id: string;
  taskId: string;
  kind: "task" | "followup";
  text: string;
  status: "pending" | "claimed" | "done" | "failed" | "cancelled";
  workerId: string | null;
  result: string | null;
  createdAt: string;
  claimedAt: string | null;
  resolvedAt: string | null;
  deliveryStatus: "reserved" | "started" | "unknown" | "retry" | "completed" | "failed" | "interrupted" | null;
}

export interface ExecutionSession {
  projectId: string;
  sessionId: string;
}

function workerForSession(requestedWorker: string, session?: ExecutionSession): string {
  if (session?.projectId === LOCAL_EXECUTION_PROJECT_ID) return "local-codex:" + session.sessionId.toLowerCase();
  return session ? `codeterminal:${session.projectId.toLowerCase()}:${session.sessionId.toLowerCase()}` : requestedWorker;
}

const instructionColumns = `i.id, i.task_id AS taskId, i.kind, i.text,
  CASE WHEN i.status = 'done' AND EXISTS (SELECT 1 FROM task_session_deliveries err WHERE err.instruction_id = i.id
    AND err.state IN ('failed','interrupted')) THEN 'failed' ELSE i.status END AS status, i.worker_id AS workerId,
  i.result, i.created_at AS createdAt, i.claimed_at AS claimedAt, i.resolved_at AS resolvedAt,
  (SELECT d.state FROM task_session_deliveries d WHERE d.instruction_id = i.id ORDER BY d.sequence DESC LIMIT 1) AS deliveryStatus`;

function readInstruction(db: SqliteDatabase, taskId: string, id: string): TaskInstruction {
  const row = db.prepare(`SELECT ${instructionColumns} FROM task_instructions i WHERE i.task_id = ? AND i.id = ?`)
    .get(taskId, id) as TaskInstruction | undefined;
  if (!row) throw new ProjectContextError("TASK_INSTRUCTION_NOT_FOUND", "所选任务中找不到这条指令。");
  return row;
}

export function listTaskInstructions(db: SqliteDatabase, taskId: string): TaskInstruction[] {
  getTask(db, taskId);
  return db.prepare(`SELECT ${instructionColumns} FROM task_instructions i WHERE i.task_id = ? ORDER BY i.sequence DESC`)
    .all(taskId) as TaskInstruction[];
}

function checkedDispatch(input: z.input<typeof dispatchTaskSchema>) {
  const value = dispatchTaskSchema.parse(input);
  if (value.sessionUrl && value.localExecution) {
    throw new ProjectContextError("INVALID_TASK_OPTIONS", "请为任务选择一个执行目标。");
  }
  return value;
}

function dispatchReceipt(db: SqliteDatabase, { taskId, requestId, text, sessionUrl, localExecution, expectedDeliveries }: z.output<typeof dispatchTaskSchema>) {
  const existing = db.prepare(`SELECT i.id, i.task_id AS taskId, i.kind, i.text, i.request_session_url AS requestedSession,
    r.mode, r.session_id AS requestedLocalId FROM task_instructions i LEFT JOIN task_instruction_local_requests r ON r.instruction_id = i.id
    WHERE i.request_id = ?`).get(requestId) as Pick<TaskInstruction, "id" | "taskId" | "kind" | "text"> &
      { requestedSession: string | null; mode: string | null; requestedLocalId: string | null } | undefined;
  if (!existing) return null;
  const localId = localExecution?.mode === "existing" ? localExecution.sessionId : null;
  const targets = db.prepare("SELECT targets FROM native_instruction_evidence WHERE instruction_id=?").pluck().get(existing.id);
  if ((targets ?? '[]') !== JSON.stringify(expectedDeliveries ?? []) || existing.kind !== (taskId === undefined ? "task" : "followup") || existing.text !== text ||
      existing.requestedSession !== (sessionUrl ?? null) || existing.mode !== (localExecution?.mode ?? null) ||
      existing.requestedLocalId !== localId || (taskId !== undefined && taskId !== existing.taskId)) {
    throw new ProjectContextError("TASK_REQUEST_CONFLICT", "该请求编号已用于另一项下发内容。");
  }
  return { taskId: existing.taskId, instruction: readInstruction(db, existing.taskId, existing.id) };
}

export function findDispatchedTask(db: SqliteDatabase, input: z.input<typeof dispatchTaskSchema>) {
  const validated = checkedDispatch(input);
  return db.transaction(() => dispatchReceipt(db, validated))();
}

export function dispatchTask(db: SqliteDatabase, input: z.input<typeof dispatchTaskSchema>, source: 'web:dispatch' | 'mcp:pipeline' = 'web:dispatch') {
  const validated = checkedDispatch(input);
  const { taskId, requestId, text, sessionUrl, localExecution } = validated;
  const kind = taskId === undefined ? "task" : "followup";
  return db.transaction(() => {
    const existing = dispatchReceipt(db, validated);
    if (existing) return existing;
    if (taskId && validated.expectedRevision !== undefined) checkRevision(db,taskId,validated.expectedRevision);
    const task = taskId === undefined ? startTask(db, text, { source, stage: "backlog" }) : getTask(db, taskId);
    if (task.status !== "in_progress") throw new ProjectContextError("TASK_REOPEN_REQUIRED", "请先重新打开任务，再补充指令。");
    if (sessionUrl || localExecution) {
      const current = taskSessionUrl(db, task.id);
      const local = taskLocalExecution(db, task.id);
      if ((current !== null && current !== sessionUrl) || (local !== null && !sameLocalExecution(local, localExecution))) {
        throw new ProjectContextError("TASK_UPDATE_CONFLICT", "该任务已绑定其他执行会话。");
      }
      if (!current && !local) writeTaskTarget(db, task.id, sessionUrl ?? null, localExecution);
    }
    const id = createId("instruction");
    db.prepare(`INSERT INTO task_instructions (id, task_id, request_id, request_session_url, kind, text, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`).run(id, task.id, requestId, sessionUrl ?? null, kind, text, nowIso());
    if (validated.expectedDeliveries?.length) db.prepare('INSERT INTO native_instruction_evidence(instruction_id,targets) VALUES (?,?)')
      .run(id,JSON.stringify(validated.expectedDeliveries));
    if (localExecution) db.prepare("INSERT INTO task_instruction_local_requests(instruction_id, mode, session_id) VALUES (?, ?, ?)")
      .run(id, localExecution.mode, localExecution.mode === "existing" ? localExecution.sessionId : null);
    // The creation event already advances the revision for a new task in this transaction.
    if (taskId !== undefined) recordTaskActivity(db, task.id, "web:instruction");
    return { taskId: task.id, instruction: readInstruction(db, task.id, id) };
  }).immediate();
}

export function claimTaskInstruction(db: SqliteDatabase, input: z.input<typeof claimTaskInstructionSchema>, session?: ExecutionSession): TaskInstruction | null {
  const { taskId, instructionId, workerId: requestedWorker } = claimTaskInstructionSchema.parse(input);
  const workerId = workerForSession(requestedWorker, session);
  return db.transaction(() => {
    if (taskId !== undefined) getTask(db, taskId);
    // Only the initial Web dispatch is open to any project worker. Follow-ups on older
    // tasks require explicit selection; once claimed, subsequent messages follow that owner.
    const candidate = db.prepare(`SELECT ${instructionColumns} FROM task_instructions i
      JOIN tasks t ON t.id = i.task_id
      LEFT JOIN task_execution_links target ON target.task_id = t.id
      WHERE t.status = 'in_progress'
        AND (@taskId IS NULL OR i.task_id = @taskId)
        AND (@instructionId IS NULL OR i.id = @instructionId)
        AND (target.task_id IS NULL OR (target.project_id = @project AND target.session_id = @session))
        AND ((i.status = 'claimed' AND i.worker_id = @workerId) OR (i.status = 'pending'
          AND (@taskId IS NOT NULL OR COALESCE(json_extract(t.checkpoint_json, '$.stage'), '') NOT IN ('paused', 'waiting'))
          AND NOT EXISTS (SELECT 1 FROM task_session_deliveries d WHERE d.instruction_id = i.id
            AND d.state IN ('reserved', 'unknown'))
          AND NOT EXISTS (SELECT 1 FROM task_instructions other WHERE other.task_id = i.task_id
            AND (other.status = 'claimed' OR (other.worker_id IS NOT NULL AND other.worker_id <> @workerId)))
          AND (target.task_id IS NOT NULL OR @taskId IS NOT NULL OR i.kind = 'task' OR EXISTS
            (SELECT 1 FROM task_instructions mine WHERE mine.task_id = i.task_id AND mine.worker_id = @workerId))))
      ORDER BY CASE WHEN i.status = 'claimed' THEN 0 WHEN target.task_id IS NOT NULL THEN 1 ELSE 2 END, i.sequence LIMIT 1`)
      .get({ taskId: taskId ?? null, instructionId: instructionId ?? null, workerId, project: session?.projectId.toLowerCase() ?? null,
        session: session?.sessionId.toLowerCase() ?? null }) as TaskInstruction | undefined;
    if (!candidate || candidate.status === "claimed") return candidate ?? null;
    db.prepare("UPDATE task_instructions SET status = 'claimed', worker_id = ?, claimed_at = ? WHERE id = ?")
      .run(workerId, nowIso(), candidate.id);
    if (candidate.kind === "task" && getTask(db, candidate.taskId).checkpoint.stage === "backlog") {
      checkpointTask(db, candidate.taskId, { stage: "executing" }, { source: "agent:claim" });
    } else {
      recordTaskActivity(db, candidate.taskId, "agent:claim");
    }
    return readInstruction(db, candidate.taskId, candidate.id);
  }).immediate();
}

export function resolveTaskInstruction(db: SqliteDatabase, input: z.input<typeof resolveTaskInstructionSchema>, session?: ExecutionSession, deliveryId?: string): TaskInstruction {
  const { taskId, instructionId, workerId: requestedWorker, result } = (deliveryId === undefined
    ? resolveTaskInstructionSchema : runnerResultSchema).parse(input);
  const workerId = workerForSession(requestedWorker, session);
  return db.transaction(() => {
    const current = readInstruction(db, taskId, instructionId);
    const target = db.prepare("SELECT project_id, session_id FROM task_execution_links WHERE task_id = ?").get(taskId) as
      { project_id: string; session_id: string | null } | undefined;
    if (target && (!session || target.project_id !== session.projectId.toLowerCase() || target.session_id !== session.sessionId.toLowerCase())) {
      throw new ProjectContextError("TASK_UPDATE_CONFLICT", "请在任务绑定的执行会话中回写结果。");
    }
    if (current.workerId === workerId && current.status === "done" && current.result === result) return current;
    const activeDelivery = db.prepare("SELECT delivery_id FROM task_session_deliveries WHERE instruction_id = ? AND state = 'started'")
      .pluck().get(instructionId);
    if (activeDelivery !== undefined && activeDelivery !== deliveryId) {
      throw new ProjectContextError("TASK_UPDATE_CONFLICT", "此指令将由执行会话在本轮结束后回写结果。");
    }
    if (current.workerId !== workerId || current.status !== "claimed" || getTask(db, taskId).status !== "in_progress") {
      throw new ProjectContextError("TASK_UPDATE_CONFLICT", "只有领取这条指令的代理可以回写尚未处理的结果。");
    }
    db.prepare("UPDATE task_instructions SET status = 'done', result = ?, resolved_at = ? WHERE id = ?")
      .run(result, nowIso(), instructionId);
    recordTaskActivity(db, taskId, "agent:result");
    return readInstruction(db, taskId, instructionId);
  }).immediate();
}

export function taskSessionUrl(db: SqliteDatabase, taskId: string): string | null {
  return (db.prepare("SELECT session_url FROM task_execution_links WHERE task_id = ?").pluck().get(taskId) as string | undefined) ?? null;
}

export function taskLocalExecution(db: SqliteDatabase, taskId: string): LocalExecutionBinding | null {
  const row = db.prepare(`SELECT local_mode AS mode, session_id AS sessionId, provision_until AS until
    FROM task_execution_links WHERE task_id = ? AND local_mode IS NOT NULL`).get(taskId) as
    { mode: LocalExecution["mode"]; sessionId: string | null; until: number | null } | undefined;
  return row ? { mode: row.mode, sessionId: row.sessionId, provisioning: row.until !== null && row.until > Date.now() } : null;
}

function sameLocalExecution(current: LocalExecutionBinding, target?: LocalExecution) {
  return current.mode === target?.mode && (target.mode === "new" || current.sessionId === target.sessionId);
}

function writeTaskTarget(db: SqliteDatabase, taskId: string, sessionUrl: string | null, local?: LocalExecution): void {
  if (db.prepare(`SELECT 1 FROM task_instructions i WHERE i.task_id = ? AND (i.worker_id IS NOT NULL OR EXISTS
      (SELECT 1 FROM task_session_deliveries d WHERE d.instruction_id = i.id AND d.state <> 'retry')) LIMIT 1`).get(taskId)) {
    throw new ProjectContextError("TASK_UPDATE_CONFLICT", "任务已开始投递或已有领取记录，不能更换执行会话。");
  }
  // Replacing a target also invalidates any reservation to provision an empty thread.
  db.prepare("DELETE FROM task_execution_links WHERE task_id = ?").run(taskId);
  if (local) {
    db.prepare("INSERT INTO task_execution_links(task_id, project_id, local_mode, session_id) VALUES (?, ?, ?, ?)")
      .run(taskId, LOCAL_EXECUTION_PROJECT_ID, local.mode, local.mode === "existing" ? local.sessionId : null);
  } else if (sessionUrl) {
    const params = new URL(sessionUrl).searchParams;
    db.prepare("INSERT INTO task_execution_links(task_id, session_url, project_id, session_id) VALUES (?, ?, ?, ?)")
      .run(taskId, sessionUrl, params.get("projectId")!.toLowerCase(), params.get("sessionId")!.toLowerCase());
  }
}

export function setTaskSessionUrl(db: SqliteDatabase, taskId: string, input: string | null, expectedRevision: number) {
  const sessionUrl = input === null ? null : taskSessionUrlSchema.parse(input);
  return changeTarget(db, taskId, sessionUrl, undefined, expectedRevision);
}

export function setTaskLocalExecution(db: SqliteDatabase, taskId: string, input: LocalExecution | null, expectedRevision: number) {
  const local = input === null ? undefined : localExecutionSchema.parse(input);
  return changeTarget(db, taskId, null, local, expectedRevision);
}

function changeTarget(db: SqliteDatabase, taskId: string, sessionUrl: string | null, local: LocalExecution | undefined, expectedRevision: number) {
  z.number().int().nonnegative().parse(expectedRevision);
  return db.transaction(() => {
    getTask(db, taskId);
    checkRevision(db, taskId, expectedRevision);
    const current = taskLocalExecution(db, taskId);
    if (taskSessionUrl(db, taskId) === sessionUrl && (current ? sameLocalExecution(current, local) : !local)) {
      return { sessionUrl, localExecution: current };
    }
    writeTaskTarget(db, taskId, sessionUrl, local);
    recordTaskActivity(db, taskId, "web:session-link");
    return { sessionUrl, localExecution: taskLocalExecution(db, taskId) };
  }).immediate();
}
