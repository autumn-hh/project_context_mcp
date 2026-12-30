import { z } from "zod/v4";
import type { SqliteDatabase } from "../storage/database.js";
import { ProjectContextError } from "../shared/errors.js";
import { nowIso } from "../shared/ids.js";
import { claimTaskInstruction, LOCAL_EXECUTION_PROJECT_ID, localSessionIdSchema, resolveTaskInstruction } from "./task-dispatch.js";
import { recordTaskActivity } from "./task-service.js";

const uuid = z.string().regex(/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i).transform(value => value.toLowerCase());
const executionProject = z.union([uuid, z.literal(LOCAL_EXECUTION_PROJECT_ID)]);
const identifier = z.string().min(1).max(128).regex(/^[\w.:/-]+$/);
export const runnerReserveSchema = z.object({ projectId: executionProject, sessionId: uuid, instructionId: identifier, deliveryId: identifier }).strict();
export const runnerAckSchema = runnerReserveSchema.extend({
  outcome: z.enum(["started", "unknown", "retry"]), turnId: identifier.optional(),
});
export const runnerFinishSchema = runnerReserveSchema.extend({
  // In-memory evidence for the application gate only. Never save commands in delivery records.
  observedCommands: z.array(z.object({ command: z.string(), exitCode: z.int().nullable() })).optional(),
  outcome: z.enum(["completed", "failed", "interrupted"]), turnId: identifier, result: z.string().trim().min(1).transform(value => {
    const suffix = "\n\n[回执过长，完整回复保存在关联会话本轮记录中。]";
    return value.length > 131072 ? value.slice(0, 131072 - suffix.length) + suffix : value;
  }),
});
type State = "reserved" | "unknown" | "started" | "retry" | "completed" | "failed" | "interrupted";
export interface Pending {
  taskId: string; instructionId: string; sessionId: string; text: string;
  localMode?: "new" | "existing";
}
export interface Delivery {
  taskId: string; instructionId: string; sessionId: string; deliveryId: string; state: State;
  turnId: string | null; updatedAt: string;
  localMode?: "new" | "existing";
}

// Cold discovery reads existing schemas without upgrading databases that have no queued work.
export function sessionExecutorMayHaveJobs(db: SqliteDatabase): boolean {
  const version = Number(db.pragma("user_version", { simple: true }));
  if (version < 12) return false;
  if (db.prepare(`SELECT 1 FROM task_execution_links l JOIN task_instructions i ON i.task_id = l.task_id
      JOIN tasks t ON t.id = l.task_id WHERE i.status = 'pending' AND t.status = 'in_progress'
      AND COALESCE(json_extract(t.checkpoint_json, '$.stage'), '') NOT IN ('waiting','paused') LIMIT 1`).get()) return true;
  return version >= 13 && Boolean(db.prepare("SELECT 1 FROM task_session_deliveries WHERE state IN ('reserved','unknown','started') LIMIT 1").get());
}

// Rank only after removing paused tasks. A reservation or active turn anywhere on the thread
// holds the entire thread until its owner has reconciled that turn.
function pendingBySession(db: SqliteDatabase, projectId: string, sessionId: string | null): Pending[] {
  const rows = db.prepare(`WITH candidates AS (
    SELECT i.task_id AS taskId, i.id AS instructionId, l.session_id AS sessionId, l.local_mode AS mode, i.text,
      row_number() OVER (PARTITION BY l.session_id ORDER BY i.sequence) AS position
    FROM task_execution_links l JOIN tasks t ON t.id = l.task_id JOIN task_instructions i ON i.task_id = t.id
    WHERE l.project_id = @projectId AND l.session_id IS NOT NULL AND (@sessionId IS NULL OR l.session_id = @sessionId)
      AND t.status = 'in_progress' AND i.status = 'pending'
      AND COALESCE(json_extract(t.checkpoint_json, '$.stage'), '') NOT IN ('waiting','paused')
      AND NOT EXISTS (
        SELECT 1 FROM task_execution_links other JOIN task_instructions running ON running.task_id = other.task_id
        WHERE other.session_id = l.session_id
          AND (running.status = 'claimed' OR EXISTS (
            SELECT 1 FROM task_session_deliveries d WHERE d.instruction_id = running.id AND d.state IN ('reserved','unknown','started'))))
  ) SELECT taskId, instructionId, sessionId, text, mode FROM candidates WHERE position = 1 ORDER BY sessionId`)
    .all({ projectId, sessionId }) as (Pending & { mode: "new" | "existing" | null })[];
  return rows.map(({ mode, ...row }) => mode ? { ...row, localMode: mode } : row);
}

const deliveryRows = `SELECT i.task_id AS taskId, i.id AS instructionId, l.session_id AS sessionId, l.local_mode AS mode,
  d.delivery_id AS deliveryId, d.state, d.turn_id AS turnId, d.updated_at AS updatedAt FROM task_session_deliveries d
  JOIN task_instructions i ON i.id = d.instruction_id JOIN task_execution_links l ON l.task_id = i.task_id`;

export function sessionRunnerDiscover(db: SqliteDatabase, codeTerminalProjectId: string) {
  const projectId = executionProject.parse(codeTerminalProjectId);
  return db.transaction(() => {
    const rows = db.prepare(`${deliveryRows} WHERE l.project_id = ? AND d.state IN ('reserved','unknown','started')
      ORDER BY d.sequence`).all(projectId) as (Delivery & { mode: "new" | "existing" | null })[];
    return { pending: pendingBySession(db, projectId, null), deliveries: rows.map(({ mode, ...row }) => mode ? { ...row, localMode: mode } : row) };
  })();
}

const awaitingThread = `FROM task_execution_links l JOIN tasks t ON t.id = l.task_id
  WHERE l.local_mode = 'new' AND l.session_id IS NULL AND t.status = 'in_progress'
    AND COALESCE(json_extract(t.checkpoint_json, '$.stage'), '') NOT IN ('waiting','paused')
    AND EXISTS (SELECT 1 FROM task_instructions i WHERE i.task_id = l.task_id AND i.status = 'pending')`;
const availableLease = " AND (l.provision_id IS NULL OR l.provision_until <= @now)";

export function localSessionProvisionList(db: SqliteDatabase): string[] {
  return db.prepare(`SELECT l.task_id ${awaitingThread}${availableLease} ORDER BY t.created_at,l.task_id`)
    .pluck().all({ now: Date.now() }) as string[];
}

export function localSessionProvisionReserve(db: SqliteDatabase, taskId: string, leaseId: string): boolean {
  identifier.parse(leaseId);
  return db.transaction(() => {
    const now = Date.now();
    const eligible = db.prepare(`SELECT 1 ${awaitingThread}${availableLease} AND l.task_id = @taskId`).get({ now, taskId });
    if (!eligible) return false;
    db.prepare("UPDATE task_execution_links SET provision_id = ?, provision_until = ? WHERE task_id = ?")
      .run(leaseId, now + 120_000, taskId);
    recordTaskActivity(db, taskId, "local:provision");
    return true;
  }).immediate();
}

export function localSessionProvisionBind(db: SqliteDatabase, taskId: string, leaseId: string, sessionId: string): boolean {
  const threadId = localSessionIdSchema.parse(sessionId);
  return db.transaction(() => {
    const eligible = db.prepare(`SELECT 1 ${awaitingThread} AND l.task_id = ? AND l.provision_id = ? AND l.provision_until > ?`)
      .get(taskId, leaseId, Date.now());
    if (!eligible) return false;
    db.prepare("UPDATE task_execution_links SET session_id = ?, provision_id = NULL, provision_until = NULL WHERE task_id = ?")
      .run(threadId, taskId);
    recordTaskActivity(db, taskId, "local:thread-bound");
    return true;
  }).immediate();
}

export function localSessionProvisionRelease(db: SqliteDatabase, taskId: string, leaseId: string): void {
  db.transaction(() => {
    const changed = db.prepare("UPDATE task_execution_links SET provision_id = NULL, provision_until = NULL WHERE task_id = ? AND provision_id = ?")
      .run(taskId, leaseId).changes;
    if (changed) recordTaskActivity(db, taskId, "local:provision-release");
  }).immediate();
}

// A daemon may lose a newly allocated empty thread before its first turn reaches disk.
// A known or ambiguous delivery could already have executed, so preserve its original thread.
export function localSessionProvisionRetryEmpty(db: SqliteDatabase, taskId: string, sessionId: string): boolean {
  const thread = localSessionIdSchema.parse(sessionId);
  return db.transaction(() => {
    const changed = db.prepare(`UPDATE task_execution_links SET session_id = NULL
      WHERE task_id = @taskId AND local_mode = 'new' AND session_id = @thread
      AND EXISTS (SELECT 1 FROM tasks WHERE id = @taskId AND status = 'in_progress')
      AND EXISTS (SELECT 1 FROM task_instructions WHERE task_id = @taskId AND status = 'pending')
      AND NOT EXISTS (SELECT 1 FROM task_instructions i WHERE i.task_id = @taskId AND (i.worker_id IS NOT NULL OR EXISTS
        (SELECT 1 FROM task_session_deliveries d WHERE d.instruction_id = i.id AND d.state <> 'retry')))`).run({ taskId, thread });
    if (changed.changes) recordTaskActivity(db, taskId, "local:thread-missing");
    return changed.changes === 1;
  }).immediate();
}

export function sessionRunnerReserve(db: SqliteDatabase, input: z.input<typeof runnerReserveSchema>) {
  const { projectId, sessionId, instructionId, deliveryId } = runnerReserveSchema.parse(input);
  return db.transaction(() => {
    if (db.prepare("SELECT 1 FROM task_session_deliveries WHERE delivery_id = ?").get(deliveryId)) return { granted: false as const };
    const first = pendingBySession(db, projectId, sessionId)[0];
    if (!first || first.instructionId !== instructionId) return { granted: false as const };
    db.prepare("INSERT INTO task_session_deliveries(delivery_id, instruction_id, state, updated_at) VALUES (?, ?, 'reserved', ?)")
      .run(deliveryId, instructionId, nowIso());
    recordTaskActivity(db, first.taskId, "terminal:reserved");
    return { granted: true as const, ...first, deliveryId };
  }).immediate();
}

function readDelivery(db: SqliteDatabase, target: z.output<typeof runnerReserveSchema>): Delivery {
  const { projectId, sessionId, instructionId, deliveryId } = target;
  const row = db.prepare(`${deliveryRows} WHERE l.project_id = ? AND l.session_id = ? AND i.id = ? AND d.delivery_id = ?`)
    .get(projectId, sessionId, instructionId, deliveryId) as Delivery | undefined;
  if (!row) throw new ProjectContextError("TASK_UPDATE_CONFLICT", "此会话没有相应的投递记录。");
  return row;
}

function updateDelivery(db: SqliteDatabase, delivery: Delivery, state: State, turnId: string | null) {
  db.prepare("UPDATE task_session_deliveries SET state = ?, turn_id = ?, updated_at = ? WHERE delivery_id = ?")
    .run(state, turnId, nowIso(), delivery.deliveryId);
  return { state, turnId };
}

export function sessionRunnerAck(db: SqliteDatabase, input: z.input<typeof runnerAckSchema>) {
  const target = runnerAckSchema.parse(input);
  const { outcome, deliveryId, instructionId, turnId } = target;
  if ((outcome === "started") !== (turnId !== undefined)) {
    throw new ProjectContextError("INVALID_TASK_OPTIONS", "确认会话开始时必须且仅可提供一个 turnId。");
  }
  return db.transaction(() => {
    const delivery = readDelivery(db, target);
    if (delivery.state === outcome && delivery.turnId === (turnId ?? null)) return { state: delivery.state, turnId: delivery.turnId };
    if (delivery.state !== "reserved" && delivery.state !== "unknown") {
      throw new ProjectContextError("TASK_UPDATE_CONFLICT", "投递状态已更新，请刷新会话并核对结果。");
    }
    const receipt = updateDelivery(db, delivery, outcome, turnId ?? null);
    if (outcome === "started") {
      const cancelled = db.prepare("SELECT status FROM task_instructions WHERE id = ?").pluck().get(instructionId) === "cancelled";
      if (!cancelled && !claimTaskInstruction(db, { taskId: delivery.taskId, instructionId, workerId: deliveryId }, target)) {
        throw new ProjectContextError("TASK_UPDATE_CONFLICT", "投递中的指令当前无法领取。");
      }
      if (cancelled) recordTaskActivity(db, delivery.taskId, "terminal:started");
    } else {
      recordTaskActivity(db, delivery.taskId, "terminal:" + outcome);
    }
    return receipt;
  }).immediate();
}

export function sessionRunnerFinish(db: SqliteDatabase, input: z.input<typeof runnerFinishSchema>) {
  const target = runnerFinishSchema.parse(input);
  const { outcome, turnId, result, instructionId, deliveryId } = target;
  return db.transaction(() => {
    const delivery = readDelivery(db, target);
    const current = db.prepare("SELECT status, result FROM task_instructions WHERE id = ?").get(instructionId) as { status: string; result: string | null };
    if (delivery.turnId !== turnId) throw new ProjectContextError("TASK_UPDATE_CONFLICT", "回执与已启动的执行轮次不匹配。");
    if (delivery.state === outcome && (current.result === result || current.status === "cancelled")) {
      return { state: delivery.state, turnId };
    }
    if (delivery.state !== "started") throw new ProjectContextError("TASK_UPDATE_CONFLICT", "该会话轮次已结束或尚未开始。");
    if (current.status !== "cancelled") {
      resolveTaskInstruction(db, { taskId: delivery.taskId, instructionId, workerId: deliveryId, result }, target, deliveryId);
    } else {
      recordTaskActivity(db, delivery.taskId, "terminal:" + outcome);
    }
    return updateDelivery(db, delivery, outcome, turnId);
  }).immediate();
}
