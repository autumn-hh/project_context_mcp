import Database from "better-sqlite3";
import { beforeEach, afterEach, expect, it } from "vitest";
import { migrateProject } from "../src/storage/schema.js";
import { claimTaskInstruction, dispatchTask, listTaskInstructions, resolveTaskInstruction } from "../src/tasks/task-dispatch.js";
import { sessionRunnerAck, sessionRunnerDiscover, sessionRunnerFinish, sessionRunnerReserve } from "../src/tasks/session-runner.js";
import { cancelTask } from "../src/tasks/task-service.js";

const projectId = "e4c8ff64-f8cd-473c-8d31-bcdcc88daeda";
const sessionId = "d271dbab-825b-4969-8718-b879c9f55794";
const other = "38defc05-6184-42ac-8f84-a8b64ccdb7d0";
const sessionUrl = `http://localhost:8080/?projectId=${projectId}&sessionId=${sessionId}`;
let db: Database.Database;
beforeEach(() => { db = new Database(":memory:"); migrateProject(db); });
afterEach(() => db.close());

function setup() {
  const { taskId, instruction } = dispatchTask(db, { text: "First", requestId: "post1", sessionUrl });
  const second = dispatchTask(db, { text: "Second", requestId: "post2", sessionUrl });
  return { taskId, second, target: { projectId, sessionId, instructionId: instruction.id, deliveryId: "dispatch-1" } };
}

it("keeps an offline thread pending, reserves only its oldest item and reconciles uncertain sends without duplicates", () => {
  const { taskId, second, target } = setup();
  const initial = sessionRunnerDiscover(db, projectId);
  expect(initial.pending).toEqual([{ taskId, instructionId: target.instructionId, sessionId, text: "First" }]);
  expect(sessionRunnerDiscover(db, projectId.toUpperCase())).toEqual(initial);
  expect(sessionRunnerDiscover(db, other)).toEqual({ pending: [], deliveries: [] });
  expect(listTaskInstructions(db, taskId)[0]?.status).toBe("pending");
  expect(sessionRunnerReserve(db, { ...target, instructionId: second.instruction.id }).granted).toBe(false);
  expect(sessionRunnerReserve(db, { ...target, sessionId: other }).granted).toBe(false);
  expect(sessionRunnerReserve(db, target)).toMatchObject({ granted: true, taskId, text: "First" });
  expect(sessionRunnerReserve(db, target).granted).toBe(false);
  expect(sessionRunnerReserve(db, { ...target, deliveryId: "race" }).granted).toBe(false);
  expect(sessionRunnerDiscover(db, projectId)).toMatchObject({ pending: [], deliveries: [{ state: "reserved", turnId: null }] });
  expect(claimTaskInstruction(db, { workerId: "manual", taskId }, target)).toBeNull();
  expect(() => sessionRunnerAck(db, { ...target, sessionId: other, outcome: "started", turnId: "turn" })).toThrow();
  sessionRunnerAck(db, { ...target, outcome: "unknown" });
  expect(listTaskInstructions(db, taskId)[0]).toMatchObject({ status: "pending", deliveryStatus: "unknown" });
  expect(sessionRunnerDiscover(db, projectId).pending).toEqual([]);
  expect(() => sessionRunnerAck(db, { ...target, outcome: "started" })).toThrow();
  const started = { ...target, outcome: "started" as const, turnId: "turn-1" };
  expect(sessionRunnerAck(db, started)).toEqual({ state: "started", turnId: "turn-1" });
  expect(sessionRunnerAck(db, started)).toEqual({ state: "started", turnId: "turn-1" });
  expect(listTaskInstructions(db, taskId)[0]).toMatchObject({ status: "claimed", deliveryStatus: "started" });
  expect(sessionRunnerDiscover(db, projectId).deliveries[0]).toMatchObject({ state: "started", turnId: "turn-1" });
  expect(() => resolveTaskInstruction(db, { taskId, instructionId: target.instructionId, workerId: "manual", result: "Early" }, target)).toThrow();
  const finish = { ...target, turnId: "turn-1", outcome: "completed" as const, result: "Verified response" };
  expect(() => sessionRunnerFinish(db, { ...finish, turnId: "other-turn" })).toThrow();
  expect(() => sessionRunnerFinish(db, { ...finish, projectId: other })).toThrow();
  expect(sessionRunnerFinish(db, finish).state).toBe("completed");
  expect(sessionRunnerFinish(db, finish).state).toBe("completed");
  expect(() => sessionRunnerFinish(db, { ...finish, result: "Changed" })).toThrow();
  expect(listTaskInstructions(db, taskId)[0]).toMatchObject({ status: "done", result: "Verified response", deliveryStatus: "completed" });
  expect(sessionRunnerDiscover(db, projectId)).toMatchObject({ pending: [{ instructionId: second.instruction.id }], deliveries: [] });
});

it.each(["failed", "interrupted"] as const)("frees the thread after a %s turn, retaining distinct status and evidence", outcome => {
  const { taskId, second, target } = setup();
  sessionRunnerReserve(db, target);
  sessionRunnerAck(db, { ...target, outcome: "retry" });
  expect(sessionRunnerReserve(db, target).granted).toBe(false);
  const attempt = { ...target, deliveryId: "dispatch-2" };
  expect(sessionRunnerReserve(db, attempt).granted).toBe(true);
  expect(() => sessionRunnerAck(db, { ...target, outcome: "started", turnId: "stale" })).toThrow();
  sessionRunnerAck(db, { ...attempt, outcome: "started", turnId: "actual" });
  sessionRunnerFinish(db, { ...attempt, outcome, turnId: "actual", result: "会话报告的错误" });
  expect(listTaskInstructions(db, taskId)[0]).toMatchObject({ status: "failed", result: "会话报告的错误", deliveryStatus: outcome });
  expect(sessionRunnerDiscover(db, projectId).pending[0]?.instructionId).toBe(second.instruction.id);
});

it("preserves a cancellation racing with turn/start and reconciles the actual turn before freeing the thread", () => {
  const { taskId, second, target } = setup();
  sessionRunnerReserve(db, target);
  cancelTask(db, taskId);
  sessionRunnerAck(db, { ...target, outcome: "started", turnId: "real" });
  expect(sessionRunnerDiscover(db, projectId).pending).toEqual([]);
  sessionRunnerFinish(db, { ...target, outcome: "interrupted", turnId: "real", result: "停止" });
  expect(listTaskInstructions(db, taskId)[0]).toMatchObject({ status: "cancelled", result: null });
  expect(sessionRunnerDiscover(db, projectId).pending[0]?.instructionId).toBe(second.instruction.id);
});

it("saves long replies and links oversized replies back to the source turn", () => {
  const { taskId, target } = setup();
  sessionRunnerReserve(db, target);
  sessionRunnerAck(db, { ...target, outcome: "started", turnId: "long-response" });
  const full = "会话回复".repeat(40000);
  sessionRunnerFinish(db, { ...target, outcome: "completed", turnId: "long-response", result: full });
  const { result } = listTaskInstructions(db, taskId)[0]!;
  expect(result?.length).toBe(131072);
  expect(result).toContain("完整回复保存在关联会话本轮记录");
});
