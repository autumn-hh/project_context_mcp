import type { ProjectService } from "../projects/project-service.js";
import type { SqliteDatabase } from "../storage/database.js";
import type { TaskInstruction } from "./task-dispatch.js";
import type { TaskRecord } from "./task-service.js";
import type { TaskWorkflow } from "./task-workflow.js";

type Item = Pick<TaskRecord, "id" | "status" | "updatedAt"> & {
  projectId?: string;
  checkpoint?: TaskWorkflow;
  stage?: TaskWorkflow["stage"];
};

interface Evidence {
  taskId: string;
  updatedAt: string;
  status: TaskRecord["status"];
  binding: "local" | "terminal" | "none";
  sessionId: string | null;
  instruction: Exclude<TaskInstruction["status"], "failed"> | null;
  delivery: TaskInstruction["deliveryStatus"];
  deliveryAt: string | null;
  pendingCount: number;
}

// A queued follow-up must not hide an already running or uncertain turn. Select
// one attempt per instruction and only read metadata for the visible page.
function readEvidence(db: SqliteDatabase, ids: string[]): Evidence[] {
  return db.prepare(`WITH evidence AS (
    SELECT t.id AS taskId, t.updated_at AS updatedAt, t.status, l.session_id AS sessionId,
      CASE WHEN l.local_mode IS NOT NULL THEN 'local' WHEN l.task_id IS NOT NULL THEN 'terminal' ELSE 'none' END AS binding,
      i.status AS instruction, d.state AS delivery, d.updated_at AS deliveryAt,
      count(*) FILTER (WHERE i.status = 'pending') OVER (PARTITION BY t.id) AS pendingCount,
      row_number() OVER (PARTITION BY t.id ORDER BY
        CASE WHEN d.state IN ('started', 'unknown', 'reserved') OR i.status = 'claimed' THEN 0
             WHEN i.status = 'pending' THEN 1 ELSE 2 END,
        CASE WHEN i.status = 'pending' THEN i.sequence END ASC, i.sequence DESC) AS rank
    FROM tasks t
    LEFT JOIN task_execution_links l ON l.task_id = t.id
    LEFT JOIN task_instructions i ON i.task_id = t.id
    LEFT JOIN task_session_deliveries d ON d.sequence = (
      SELECT max(sequence) FROM task_session_deliveries WHERE instruction_id = i.id)
    WHERE t.id IN (SELECT value FROM json_each(?))
  ) SELECT taskId, updatedAt, status, sessionId, binding, instruction, delivery, deliveryAt, pendingCount FROM evidence WHERE rank = 1`)
    .all(JSON.stringify(ids)) as Evidence[];
}

function classify(task: Item, evidence: Evidence, stale: boolean) {
  if (task.status !== "in_progress") return task.status;
  const stage = task.checkpoint?.stage ?? task.stage ?? "untriaged";
  if (stage === "waiting" || stage === "paused") return stage;
  const { delivery, instruction } = evidence;
  if (delivery === "unknown" || delivery === "interrupted" || delivery === "failed") return delivery;
  if (delivery === "reserved") return "reserved";
  if (instruction === "pending") return "queued";
  if (stale && (instruction === "claimed" || stage === "executing" || stage === "acceptance")) return "stale";
  if (delivery === "started" || instruction === "claimed") return delivery === "started" ? "started" : "claimed";
  if (instruction === "done") return "turn_finished";
  return stage === "untriaged" || stage === "backlog" ? stage : "unconfirmed";
}

function activity(task: Item, evidence: Evidence | undefined, now: number) {
  // Never combine a prior checkpoint with a delivery observed after a concurrent task update.
  if (!evidence || evidence.updatedAt !== task.updatedAt || evidence.status !== task.status) {
    return { state: "unavailable" as const };
  }
  const { taskId: _, status: _status, updatedAt: _updatedAt, ...details } = evidence;
  const lastActivityAt = evidence.deliveryAt && evidence.deliveryAt > task.updatedAt ? evidence.deliveryAt : task.updatedAt;
  const age = now - Date.parse(lastActivityAt);
  const idleMs = Number.isFinite(age) && age >= 0 ? age : null;
  const stale = task.status === "in_progress" && idleMs !== null && idleMs >= 86_400_000;
  return { state: classify(task, evidence, stale), ...details, lastActivityAt, idleMs, stale };
}

// Group by provenance *after* cross-project pagination. Never change lifecycle,
// refresh a lease or contact a session daemon to infer a heartbeat.
export function withTaskActivity<T extends Item>(
  app: { projects: Pick<ProjectService, "projectDatabase"> }, items: readonly T[], projectId?: string,
): Array<T & { activity: ReturnType<typeof activity> }> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const id = item.projectId ?? projectId;
    if (!id) continue;
    const group = groups.get(id) ?? [];
    group.push(item);
    groups.set(id, group);
  }
  const evidence = new Map<T, Evidence>();
  for (const [id, group] of groups) {
    let db: SqliteDatabase | undefined;
    try {
      db = app.projects.projectDatabase(id, { readonly: true });
      const rows = new Map(readEvidence(db, group.map(item => item.id)).map(row => [row.taskId, row]));
      for (const item of group) {
        const row = rows.get(item.id);
        if (row) evidence.set(item, row);
      }
    } catch {
      // The project may be unavailable since the page was read. Keep the task
      // and distinguish unavailable evidence from confirmed absence of a link.
    } finally { db?.close(); }
  }
  const now = Date.now();
  return items.map(item => ({ ...item, activity: activity(item, evidence.get(item), now) }));
}
