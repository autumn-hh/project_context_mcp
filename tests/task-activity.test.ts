import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { migrateProject } from "../src/storage/schema.js";
import { withTaskActivity } from "../src/tasks/task-activity.js";
import { claimTaskInstruction, dispatchTask } from "../src/tasks/task-dispatch.js";
import { sessionRunnerAck, sessionRunnerFinish, sessionRunnerReserve } from "../src/tasks/session-runner.js";
import { cancelTask, getTask, startTask } from "../src/tasks/task-service.js";

let dir: string;
let db: Database.Database;
const projectDatabase = vi.fn((id: string, options?: { readonly?: boolean }) => {
  return new Database(join(dir, id), { ...options, fileMustExist: true });
});
const app = { projects: { projectDatabase } };
const read = (id: string) => withTaskActivity(app, [getTask(db, id)], "one")[0]!.activity;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "task-activity-"));
  db = new Database(join(dir, "one"));
  migrateProject(db);
  projectDatabase.mockClear();
});
afterEach(() => {
  db.close();
  rmSync(dir, { force: true, recursive: true });
  vi.useRealTimers();
});

it("does not infer running from a task stage, groups only visible projects and keeps failures local", () => {
  const task = startTask(db, "manual");
  const other = startTask(db, "waiting", { stage: "waiting", waitingReason: "approval pending" });
  const page = [ { ...task, projectId: "one" }, { ...task, projectId: "absent" }, { ...other, projectId: "one" } ];
  expect(withTaskActivity(app, page).map(item => item.activity)).toMatchObject([
    { state: "unconfirmed", binding: "none", stale: false, sessionId: null },
    { state: "unavailable" }, { state: "waiting" },
  ]);
  expect(projectDatabase).toHaveBeenCalledTimes(2);
  expect(projectDatabase).toHaveBeenCalledWith("one", { readonly: true });
  expect(projectDatabase.mock.results[0]?.value.open).toBe(false);
  expect(page[0]).not.toHaveProperty("activity");
});

it("flags inactivity after 24 hours without altering lifecycle or overriding explicit waits", () => {
  vi.useFakeTimers();
  const { taskId } = dispatchTask(db, { text: "unbound", requestId: "one" });
  const paused = startTask(db, "paused", { stage: "paused", waitingReason: "requested" });
  expect(read(taskId)).toMatchObject({ state: "queued", binding: "none" });
  claimTaskInstruction(db, { taskId, workerId: "manual" });
  expect(read(taskId)).toMatchObject({ state: "claimed" });
  const before = getTask(db, taskId);
  vi.advanceTimersByTime(86_400_000);
  expect(read(taskId)).toMatchObject({ state: "stale", idleMs: 86_400_000, instruction: "claimed" });
  expect(getTask(db, taskId)).toEqual(before);
  expect(read(paused.id)).toMatchObject({ state: "paused", stale: true });
  cancelTask(db, taskId);
  expect(read(taskId)).toMatchObject({ state: "cancelled", stale: false });
  expect(withTaskActivity(app, [before], "one")[0]?.activity).toEqual({ state: "unavailable" });
});

it("keeps active local delivery visible when a newer follow-up queues, without returning payloads", () => {
  const sessionId = "d271dbab-825b-4969-8718-b879c9f55794";
  const { taskId, instruction } = dispatchTask(db, { text: "first", requestId: "first",
    localExecution: { mode: "existing", sessionId } });
  const target = { projectId: "local-codex", sessionId, instructionId: instruction.id, deliveryId: "delivery" };
  sessionRunnerReserve(db, target);
  sessionRunnerAck(db, { ...target, outcome: "unknown" });
  dispatchTask(db, { taskId, text: "private message", requestId: "second" });
  expect(read(taskId)).toMatchObject({ state: "unknown", binding: "local", sessionId });
  sessionRunnerAck(db, { ...target, outcome: "started", turnId: "turn" });
  expect(read(taskId)).toMatchObject({ state: "started", pendingCount: 1, instruction: "claimed" });
  sessionRunnerFinish(db, { ...target, turnId: "turn", outcome: "completed", result: "private result" });
  expect(read(taskId)).toMatchObject({ state: "queued" });
  expect(JSON.stringify(read(taskId))).not.toContain("private");
});

it.each(["completed", "failed", "interrupted"] as const)("keeps %s turn separate from task status", outcome => {
  const sessionId = "d271dbab-825b-4969-8718-b879c9f55794";
  const projectId = "e4c8ff64-f8cd-473c-8d31-bcdcc88daeda";
  const { taskId, instruction } = dispatchTask(db, { text: "first", requestId: "first",
    sessionUrl: "http://localhost:8080/?projectId=" + projectId + "&sessionId=" + sessionId });
  const target = { projectId, sessionId, instructionId: instruction.id, deliveryId: "delivery" };
  sessionRunnerReserve(db, target);
  expect(read(taskId)).toMatchObject({ state: "reserved", binding: "terminal" });
  sessionRunnerAck(db, { ...target, outcome: "started", turnId: "turn" });
  sessionRunnerFinish(db, { ...target, turnId: "turn", outcome, result: "turn ended" });
  expect(read(taskId)).toMatchObject({ state: outcome === "completed" ? "turn_finished" : outcome, delivery: outcome });
  expect(getTask(db, taskId).status).toBe("in_progress");
});
