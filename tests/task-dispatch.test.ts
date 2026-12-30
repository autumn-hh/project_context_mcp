import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openDatabase, type SqliteDatabase } from "../src/storage/database.js";
import { migrateProject, PROJECT_SCHEMA_VERSION } from "../src/storage/schema.js";
import {
  claimTaskInstruction, dispatchTask, findDispatchedTask, listTaskInstructions, LOCAL_EXECUTION_PROJECT_ID,
  resolveTaskInstruction, setTaskLocalExecution, setTaskSessionUrl, taskLocalExecution, taskSessionUrl,
} from "../src/tasks/task-dispatch.js";
import { cancelTask, completeTask, reopenTask, startTask, taskDetail } from "../src/tasks/task-service.js";
import { completedFixture } from "./helpers/task-acceptance.js";
import {
  localSessionProvisionBind, localSessionProvisionList, localSessionProvisionRelease, localSessionProvisionReserve,
  localSessionProvisionRetryEmpty, sessionExecutorMayHaveJobs, sessionRunnerAck, sessionRunnerDiscover,
  sessionRunnerFinish, sessionRunnerReserve,
} from "../src/tasks/session-runner.js";

let directory: string;
let writer: SqliteDatabase;
let agent: SqliteDatabase;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "task-dispatch-"));
  const path = join(directory, "project.db");
  writer = openDatabase(path);
  migrateProject(writer);
  agent = openDatabase(path);
});
afterEach(() => {
  writer.close();
  agent.close();
  rmSync(directory, { recursive: true, force: true });
});

it("posts once, replays an unacknowledged claim and advances revisions at each transition", () => {
  const body = { text: "  验证首页  ", requestId: "web-1" };
  const initial = dispatchTask(writer, body);
  const { taskId } = initial;
  const firstRevision = taskDetail(agent, taskId).revision;
  expect(taskDetail(agent, taskId).checkpoint.stage).toBe("backlog");
  expect(dispatchTask(agent, body)).toEqual(initial);
  expect(() => dispatchTask(agent, { ...body, text: "other" })).toThrow();
  expect(() => dispatchTask(agent, { ...body, taskId })).toThrow();
  expect(() => completeTask(writer, taskId, completedFixture())).toThrow(/指令/);
  expect(taskDetail(writer, taskId).revision).toBe(firstRevision);

  const workerId = "thread-1";
  const claimed = claimTaskInstruction(agent, { workerId });
  expect(claimed).toMatchObject({ id: initial.instruction.id, text: "验证首页", workerId, status: "claimed" });
  expect(taskDetail(writer, taskId).checkpoint.stage).toBe("executing");
  const claimedRevision = taskDetail(writer, taskId).revision;
  expect(claimedRevision).toBeGreaterThan(firstRevision);
  expect(claimTaskInstruction(writer, { workerId: "thread-2", taskId })).toBeNull();
  expect(claimTaskInstruction(writer, { workerId })).toEqual(claimed);
  expect(taskDetail(writer, taskId).revision).toBe(claimedRevision);
  const receipt = { taskId, instructionId: initial.instruction.id, workerId, result: "浏览器验证通过" };
  expect(() => resolveTaskInstruction(agent, { ...receipt, workerId: "thread-2" })).toThrow();
  const done = resolveTaskInstruction(agent, receipt);
  expect(done).toMatchObject({ status: "done", result: receipt.result });
  expect(resolveTaskInstruction(writer, receipt)).toEqual(done);
  expect(dispatchTask(writer, body).instruction).toEqual(done);
  expect(() => resolveTaskInstruction(agent, { ...receipt, result: "覆盖已有回执" })).toThrow();
  expect(taskDetail(writer, taskId).revision).toBeGreaterThan(claimedRevision);
  const completed = completeTask(writer, taskId, completedFixture());
  expect(completed.status).toBe("completed");
  expect(() => dispatchTask(writer, { taskId, text: "more", requestId: "add" })).toThrow();
  expect(listTaskInstructions(agent, taskId)).toEqual([done]);
});

it("keeps existing-task follow-ups out of the open pool and routes later messages to the same agent", () => {
  const taskId = startTask(writer, "Existing task").id;
  const first = dispatchTask(writer, { taskId, text: "First", requestId: "1" }).instruction;
  expect(claimTaskInstruction(agent, { workerId: "other" })).toBeNull();
  const workerId = "old-task-thread";
  expect(claimTaskInstruction(agent, { taskId, workerId })?.id).toBe(first.id);
  resolveTaskInstruction(agent, { taskId, instructionId: first.id, workerId, result: "Done" });
  const followup = dispatchTask(writer, { taskId, text: "Second", requestId: "2" }).instruction;
  const newTask = dispatchTask(writer, { text: "Open to any worker", requestId: "3" });
  expect(claimTaskInstruction(agent, { taskId, workerId: "other" })).toBeNull();
  expect(claimTaskInstruction(writer, { workerId: "other" })?.id).toBe(newTask.instruction.id);
  expect(claimTaskInstruction(agent, { workerId })?.id).toBe(followup.id);
  expect(listTaskInstructions(agent, taskId).map(item => item.id)).toEqual([followup.id, first.id]);
});

it("rechecks the queue inside the write lock when another connection wins a simultaneous claim", () => {
  const { taskId, instruction } = dispatchTask(writer, { text: "One recipient", requestId: "race" });
  const transaction = writer.transaction.bind(writer);
  const competingClaim = vi.fn(() => claimTaskInstruction(agent, { workerId: "winner" }));
  const spy = vi.spyOn(writer, "transaction").mockImplementation(((fn: () => unknown) => {
    const tx = transaction(fn);
    const immediate = () => {
      competingClaim();
      return tx.immediate();
    };
    return Object.assign(() => tx(), { immediate, deferred: tx.deferred, exclusive: tx.exclusive });
  }) as typeof writer.transaction);
  try {
    expect(claimTaskInstruction(writer, { workerId: "loser" })).toBeNull();
    expect(competingClaim.mock.results[0]?.value).toMatchObject({ id: instruction.id, workerId: "winner" });
    expect(listTaskInstructions(agent, taskId)).toHaveLength(1);
  } finally {
    spy.mockRestore();
  }
});

it("cancels pending and claimed instructions, preserves previous results and rejects late results", () => {
  const { taskId, instruction } = dispatchTask(writer, { text: "Initial", requestId: "first" });
  const workerId = "thread";
  claimTaskInstruction(agent, { workerId });
  resolveTaskInstruction(agent, { taskId, instructionId: instruction.id, workerId, result: "saved" });
  const claimed = dispatchTask(writer, { taskId, text: "Second", requestId: "second" }).instruction;
  claimTaskInstruction(agent, { workerId });
  dispatchTask(writer, { taskId, text: "Third", requestId: "third" });
  cancelTask(writer, taskId);
  expect(listTaskInstructions(agent, taskId).map(item => item.status)).toEqual(["cancelled", "cancelled", "done"]);
  expect(claimTaskInstruction(agent, { workerId, taskId })).toBeNull();
  expect(() => resolveTaskInstruction(agent, { taskId, instructionId: claimed.id, workerId, result: "stale" })).toThrow();
  reopenTask(writer, taskId, "new work", { expectedRevision: taskDetail(writer, taskId).revision, requestId: "reopen" });
  expect(claimTaskInstruction(agent, { workerId, taskId })).toBeNull();
});

it("only the designated CodeTerminal project and thread can claim or report, even after a restart", () => {
  const projectId = "f346a6af-d141-480d-a450-193d60811000";
  const sessionId = "765297c6-83d0-4a8d-8a6b-eec9a5fe8001";
  const otherId = "32059aca-c8d5-4fc5-b1d7-e3fa83e29002";
  const session = { projectId, sessionId };
  const sessionUrl = `https://terminal.example/?projectId=${projectId}&sessionId=${sessionId}`;
  const otherLink = sessionUrl.replace(sessionId, otherId);
  const initial = { text: "For the selected session", requestId: "bound", sessionUrl };
  const { taskId, instruction } = dispatchTask(writer, initial);
  expect(taskSessionUrl(agent, taskId)).toEqual(sessionUrl);
  expect(() => dispatchTask(writer, { ...initial, sessionUrl: otherLink })).toThrow();
  expect(() => dispatchTask(writer, { ...initial, sessionUrl: undefined })).toThrow();
  const workerId = "codeterminal:" + projectId + ":" + sessionId;
  expect(claimTaskInstruction(agent, { workerId, taskId })).toBeNull();
  expect(claimTaskInstruction(agent, { workerId }, { projectId, sessionId: otherId })).toBeNull();
  expect(claimTaskInstruction(agent, { workerId }, { projectId: otherId, sessionId })).toBeNull();
  const claim = claimTaskInstruction(agent, { workerId: "client-before-reconnect" }, session);
  expect(claim?.id).toBe(instruction.id);
  expect(claimTaskInstruction(agent, { workerId: "client-after-reconnect", taskId }, session)).toEqual(claim);
  const revision = taskDetail(agent, taskId).revision;
  expect(() => setTaskSessionUrl(writer, taskId, otherLink, revision)).toThrow();
  expect(() => setTaskSessionUrl(writer, taskId, null, revision)).toThrow();
  const result = { taskId, instructionId: instruction.id, workerId, result: "已验证" };
  expect(() => resolveTaskInstruction(agent, result)).toThrow();
  expect(() => resolveTaskInstruction(agent, result, { projectId, sessionId: otherId })).toThrow();
  expect(resolveTaskInstruction(agent, result, session).status).toBe("done");
  expect(() => resolveTaskInstruction(agent, result)).toThrow();
  const followup = dispatchTask(writer, { taskId, text: "补充验证", requestId: "second" }).instruction;
  expect(claimTaskInstruction(agent, { workerId }, { projectId: otherId, sessionId })).toBeNull();
  expect(claimTaskInstruction(agent, { workerId: "fresh-client" }, session)?.id).toBe(followup.id);
  expect(taskSessionUrl(agent, taskId)).toEqual(sessionUrl);
});

const localThread = "798986ce-d7c6-47f5-b96e-4388bfbfeb71";
const terminalProject = "0955dc83-ee0e-42c1-9cf1-d700d45427e2";
const localLink = `http://localhost:8789/?projectId=${terminalProject}&sessionId=${localThread}`;

it("binds only the winning provisioning lease and preserves the original request after assigning a local thread", () => {
  const request = { text: "本机执行", requestId: "local-request", localExecution: { mode: "new" as const } };
  const task = dispatchTask(writer, request);
  expect(taskSessionUrl(agent, task.taskId)).toBeNull();
  expect(localSessionProvisionList(agent)).toEqual([task.taskId]);
  expect(claimTaskInstruction(agent, { taskId: task.taskId, workerId: "manual" })).toBeNull();
  expect(localSessionProvisionReserve(writer, task.taskId, "one")).toBe(true);
  expect(localSessionProvisionReserve(agent, task.taskId, "two")).toBe(false);
  expect(taskLocalExecution(agent, task.taskId)?.provisioning).toBe(true);
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(Date.now() + 121_000);
    expect(localSessionProvisionReserve(agent, task.taskId, "two")).toBe(true);
    localSessionProvisionRelease(writer, task.taskId, "one");
    expect(localSessionProvisionBind(writer, task.taskId, "one", localThread)).toBe(false);
    expect(localSessionProvisionBind(agent, task.taskId, "two", localThread)).toBe(true);
  } finally { vi.useRealTimers(); }
  expect(localSessionProvisionList(agent)).toEqual([]);
  expect(taskLocalExecution(writer, task.taskId)).toEqual({ mode: "new", sessionId: localThread, provisioning: false });
  expect(findDispatchedTask(agent, request)).toEqual(task);
  expect(dispatchTask(writer, request)).toEqual(task);
  expect(() => findDispatchedTask(agent, { ...request, localExecution: { mode: "existing", sessionId: localThread } })).toThrow();
  expect(() => dispatchTask(agent, { ...request, sessionUrl: localLink })).toThrow();

  const delivery = { projectId: LOCAL_EXECUTION_PROJECT_ID, sessionId: localThread, instructionId: task.instruction.id, deliveryId: "ack" };
  expect(sessionRunnerReserve(writer, delivery).granted).toBe(true);
  expect(() => setTaskLocalExecution(agent, task.taskId, null, taskDetail(agent, task.taskId).revision)).toThrow();
  sessionRunnerAck(agent, { ...delivery, outcome: "started", turnId: "actual-turn" });
  sessionRunnerFinish(agent, { ...delivery, outcome: "completed", turnId: "actual-turn", result: "通过" });
  expect(findDispatchedTask(agent, request)?.instruction).toMatchObject({ status: "done", result: "通过" });
  const more = dispatchTask(writer, { taskId: task.taskId, text: "补测", requestId: "follow-up" });
  expect(sessionRunnerDiscover(agent, LOCAL_EXECUTION_PROJECT_ID).pending[0]).toMatchObject({
    instructionId: more.instruction.id, sessionId: localThread, localMode: "new",
  });
});

it("can convert an unclaimed queue task, and never submits an empty thread to a cancelled or retargeted task", () => {
  const queue = dispatchTask(writer, { text: "手动队列", requestId: "queue" });
  expect(sessionExecutorMayHaveJobs(agent)).toBe(false);
  const revision = () => taskDetail(writer, queue.taskId).revision;
  const assign = () => setTaskLocalExecution(writer, queue.taskId, { mode: "new" }, revision());
  const reserve = (lease: string) => localSessionProvisionReserve(agent, queue.taskId, lease);
  assign();
  expect(sessionExecutorMayHaveJobs(agent)).toBe(true);
  expect(reserve("first")).toBe(true);
  setTaskSessionUrl(writer, queue.taskId, localLink, revision());
  expect(localSessionProvisionBind(agent, queue.taskId, "first", localThread)).toBe(false);
  expect(sessionRunnerDiscover(agent, LOCAL_EXECUTION_PROJECT_ID).pending).toEqual([]);
  assign();
  expect(reserve("second")).toBe(true);
  cancelTask(writer, queue.taskId);
  expect(sessionExecutorMayHaveJobs(agent)).toBe(false);
  expect(localSessionProvisionBind(agent, queue.taskId, "second", localThread)).toBe(false);
  expect(localSessionProvisionList(agent)).toEqual([]);
  expect(listTaskInstructions(writer, queue.taskId)[0]?.status).toBe("cancelled");
});

it("serializes local and CodeTerminal deliveries to the same physical thread", () => {
  const local = dispatchTask(writer, { text: "one", requestId: "a",
    localExecution: { mode: "existing", sessionId: localThread.toUpperCase() } });
  const terminal = dispatchTask(writer, { text: "two", requestId: "b", sessionUrl: localLink });
  expect(localSessionProvisionRetryEmpty(agent, local.taskId, localThread)).toBe(false);
  expect(localSessionProvisionList(agent)).toEqual([]);
  const localTarget = { projectId: LOCAL_EXECUTION_PROJECT_ID, sessionId: localThread, instructionId: local.instruction.id, deliveryId: "first" };
  const otherTarget = { projectId: terminalProject, sessionId: localThread, instructionId: terminal.instruction.id, deliveryId: "other" };
  expect(sessionRunnerReserve(writer, localTarget).granted).toBe(true);
  expect(sessionRunnerReserve(agent, otherTarget).granted).toBe(false);
  sessionRunnerAck(writer, { ...localTarget, outcome: "started", turnId: "turn-1" });
  expect(sessionExecutorMayHaveJobs(agent)).toBe(true);
  expect(() => sessionRunnerFinish(agent, { ...localTarget, projectId: terminalProject, outcome: "completed", turnId: "turn-1", result: "bad" })).toThrow();
  sessionRunnerFinish(writer, { ...localTarget, outcome: "completed", turnId: "turn-1", result: "saved" });
  expect(sessionRunnerReserve(agent, otherTarget).granted).toBe(true);
});

it("replaces only a lost dedicated empty thread; an ambiguous or claimed turn keeps its original binding", () => {
  const { taskId, instruction } = dispatchTask(writer, { text: "new", requestId: "fresh", localExecution: { mode: "new" } });
  localSessionProvisionReserve(agent, taskId, "lease1");
  localSessionProvisionBind(agent, taskId, "lease1", localThread);
  expect(localSessionProvisionRetryEmpty(writer, taskId, terminalProject)).toBe(false);
  expect(localSessionProvisionRetryEmpty(writer, taskId, localThread)).toBe(true);
  localSessionProvisionReserve(agent, taskId, "lease2");
  localSessionProvisionBind(agent, taskId, "lease2", terminalProject);
  const target = { projectId: LOCAL_EXECUTION_PROJECT_ID, sessionId: terminalProject, instructionId: instruction.id, deliveryId: "delivery" };
  sessionRunnerReserve(agent, target);
  sessionRunnerAck(agent, { ...target, outcome: "unknown" });
  expect(localSessionProvisionRetryEmpty(writer, taskId, terminalProject)).toBe(false);
  sessionRunnerAck(agent, { ...target, outcome: "started", turnId: "1" });
  sessionRunnerFinish(agent, { ...target, outcome: "completed", turnId: "1", result: "OK" });
  dispatchTask(writer, { taskId, text: "another", requestId: "follow" });
  expect(localSessionProvisionRetryEmpty(writer, taskId, terminalProject)).toBe(false);
});

it("preserves a v13 CodeTerminal link, in-flight delivery and request receipt during upgrade", () => {
  const request = { text: "existing", requestId: "old", sessionUrl: localLink };
  const task = dispatchTask(writer, request);
  const target = { projectId: terminalProject, sessionId: localThread, instructionId: task.instruction.id, deliveryId: "old-delivery" };
  sessionRunnerReserve(writer, target);
  sessionRunnerAck(writer, { ...target, outcome: "started", turnId: "old-turn" });
  writer.exec(`ALTER TABLE task_execution_links RENAME TO new_links;
    CREATE TABLE task_execution_links(task_id TEXT PRIMARY KEY REFERENCES tasks(id), session_url TEXT NOT NULL,
      project_id TEXT NOT NULL, session_id TEXT NOT NULL);
    INSERT INTO task_execution_links SELECT task_id,session_url,project_id,session_id FROM new_links;
    DROP TABLE new_links;
    CREATE INDEX task_execution_links_target_idx ON task_execution_links(project_id,session_id);
    DROP TABLE task_instruction_local_requests;
    DROP TABLE native_instruction_evidence;
    DROP TABLE memory_event_receipts;
    PRAGMA user_version=13;`);
  expect(sessionExecutorMayHaveJobs(writer)).toBe(true);
  expect(writer.pragma("user_version", { simple: true })).toBe(13);
  migrateProject(agent);
  expect(agent.pragma("user_version", { simple: true })).toBe(PROJECT_SCHEMA_VERSION);
  expect(taskLocalExecution(agent, task.taskId)).toBeNull();
  expect(taskSessionUrl(agent, task.taskId)).toBe(localLink);
  expect(findDispatchedTask(writer, request)?.instruction.status).toBe("claimed");
  expect(sessionRunnerDiscover(writer, terminalProject).deliveries[0]?.turnId).toBe("old-turn");
  sessionRunnerFinish(agent, { ...target, outcome: "completed", turnId: "old-turn", result: "原轮次结果" });
  expect(agent.pragma("foreign_key_check")).toEqual([]);
});

it('rejects stale review actions but replays an identical request after the revision advances',()=>{
  const task=startTask(writer,'review');
  const expectedRevision=taskDetail(writer,task.id).revision;
  const input={taskId:task.id,expectedRevision,text:'verify',requestId:'review1'};
  const result=dispatchTask(writer,input);
  expect(dispatchTask(agent,input).instruction.id).toBe(result.instruction.id);
  expect(()=>dispatchTask(agent,{...input,requestId:'review2'})).toThrow();
  expect(listTaskInstructions(writer,task.id)).toHaveLength(1);
});
