import { afterEach, expect, it, vi } from "vitest";
import * as daemon from "../src/tasks/codex-daemon.js";
import { listLocalExecutionSessions, localExecutionConnectionStatus, readLocalExecutionSessionPreview, readLocalExecutionSessionStatus, validateLocalExecutionSession } from "../src/tasks/local-codex.js";

const root = process.cwd();
const a = "daf61044-4cb0-47cb-89ca-f61fbd112872";
const b = "adf98642-c513-41d8-911a-e26c8b2282cd";
const c = "be383c93-c499-4592-9a34-cea86c887421";
const d = "104f4398-bc94-4713-bd83-608e6ddbedc2";
const e = "432fec5f-dc05-40c0-9446-46f11cd491ed";
const archived = "ab7204a5-c471-4960-bead-0ed29d4f19d1";
afterEach(() => vi.restoreAllMocks());

function mockThreads() {
  const row = (id: string, status: string) => ({ id, cwd: root, status: { type: status }, updatedAt: 0, preview: "" });
  const foreign = { ...row(b, "idle"), cwd: root + "/src", preview: "private foreign title" };
  const child = { ...row(e, "active"), parentThreadId: a, preview: "private child title" };
  const active = { ...row(d, "active"), name: "新会话", updatedAt: 3 };
  const saved = { ...row(c, "notLoaded"), preview: "历史问题\n第二行", updatedAt: 2 };
  const records = new Map([[b, foreign], [e, child], [d, active], [archived, row(archived, "idle")]]);
  const request = vi.fn(async (method: string, args: Record<string, unknown>): Promise<unknown> => {
    if (method === "thread/list") {
      expect(args.cwd).toBe(root);
      expect(args.sortKey).toBe("updated_at");
      if (args.archived) return { data: [row(archived, "notLoaded")], nextCursor: null };
      return args.cursor ? { data: [saved, row(a, "idle")], nextCursor: null } : { data: [foreign, child], nextCursor: "history-page-2" };
    }
    if (method === "thread/loaded/list") return { data: [a, e, d, b, archived], nextCursor: null };
    if (method === "thread/read") {
      expect(args.includeTurns).toBe(false);
      const thread = records.get(String(args.threadId));
      if (!thread) throw Error("Unexpected thread/read " + args.threadId);
      return { thread };
    }
    if (method === "thread/turns/list") {
      expect(args).toMatchObject({ threadId: c, itemsView: "summary", sortDirection: "desc" });
      if (args.cursor) return { data: [], nextCursor: null };
      return { data: [{ items: [
        { type: "userMessage", content: [{ type: "text", text: "后来\n\n[project-context dispatch " + a + "]" }, {type:"localImage",path:"private image path"}] },
        { type: "reasoning", text: "private thought" }, { type: "commandExecution", text: "private output" },
        { type: "agentMessage", phase: "commentary", text: "private progress" },
        { type: "agentMessage", phase: "final_answer", text: "回复" },
      ] }, { items: [{ type: "userMessage", content: [{ type: "text", text: "开始" }] }] }], nextCursor: "earlier" };
    }
    throw Error("Unexpected RPC method " + method);
  });
  const close = vi.fn();
  vi.spyOn(daemon, "connectCodexDaemon").mockResolvedValue({ request, close });
  return { request, close };
}

it("merges saved non-archived threads and live-only sessions in the selected project without reading turns", async () => {
  const { request, close } = mockThreads();
  const result = await listLocalExecutionSessions(root);
  expect(result.available).toBe(true);
  expect(result.sessions.map(s => s.id)).toEqual([d, c, a]);
  expect(result.sessions[1]).toMatchObject({ title: "历史问题 第二行", status: "notLoaded", updatedAt: 2 });
  await validateLocalExecutionSession(root, c);
  for (const id of [b, e, archived]) {
    await expect(validateLocalExecutionSession(root, id)).rejects.toMatchObject({ code: "LOCAL_SESSION_UNAVAILABLE" });
    await expect(readLocalExecutionSessionPreview(root, id)).rejects.toMatchObject({ code: "LOCAL_SESSION_UNAVAILABLE" });
  }
  expect(request.mock.calls.some(([method]) => method === "thread/turns/list")).toBe(false);
  expect(close).toHaveBeenCalledTimes(8);
});

it("shows paged chronological user and final assistant messages, without resuming or executing", async () => {
  const { request } = mockThreads();
  const first = await readLocalExecutionSessionPreview(root, c);
  expect(first).toMatchObject({ id: c, title: "历史问题 第二行", status: "notLoaded", nextCursor: "earlier", messages: [
    { role: "user", text: "开始" }, { role: "user", text: "后来" }, { role: "assistant", text: "回复" },
  ] });
  expect(JSON.stringify(first)).not.toMatch(/private|project-context dispatch/);
  expect(await readLocalExecutionSessionPreview(root, c, "earlier")).toMatchObject({ messages: [], nextCursor: null });
  expect(request.mock.calls.map(([method]) => method)).not.toContain("thread/resume");
});

it("offers an actionable offline status when the daemon cannot be reached", async () => {
  vi.spyOn(daemon, "connectCodexDaemon").mockRejectedValue(new Error("transport disconnected"));
  expect(await listLocalExecutionSessions(root)).toMatchObject({ available:false, sessions:[], message:expect.stringContaining("daemon start") });
  await expect(validateLocalExecutionSession(root, a)).rejects.toMatchObject({ code: "LOCAL_CODEX_OFFLINE" });
});

it("reads live approval and input waits without fetching turns, leaking unknown flags or changing the thread", async () => {
  let live = { type: "active", activeFlags: ["waitingOnApproval", "waitingOnUserInput", "futureFlag"] };
  const meta = (status: object) => ({id: a, cwd: root, status});
  const request = vi.fn(async (method: string) => {
    if (method === "thread/list") return {data:[meta({type:"active",activeFlags:[]})], nextCursor:null};
    if (method === "thread/read") return {thread:meta(live)};
    if (method === "thread/turns/list") return {data:[],nextCursor:null};
    throw Error(method);
  });
  vi.spyOn(daemon, "connectCodexDaemon").mockResolvedValue({request,close:vi.fn()});
  const expected = {id:a,status:"active",activeFlags:["waitingOnApproval","waitingOnUserInput"]};
  expect(await readLocalExecutionSessionStatus(root, a)).toMatchObject(expected);
  expect(request.mock.calls.map(([method]) => method)).toEqual(["thread/list", "thread/read"]);
  expect(await readLocalExecutionSessionPreview(root, a)).toMatchObject(expected);
  live = {type:"idle",activeFlags:["waitingOnApproval"]};
  expect(await readLocalExecutionSessionStatus(root, a)).toMatchObject({status:"idle",activeFlags:[]});
});

it("checks connectivity for new tasks without fetching any user threads", async () => {
  const { request, close } = mockThreads();
  expect(await localExecutionConnectionStatus()).toEqual({ available: true, sessions: [] });
  expect(request).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
});
