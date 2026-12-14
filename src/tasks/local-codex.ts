import { realpath } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { z } from "zod/v4";
import { ProjectContextError } from "../shared/errors.js";
import { CodexRpcError, connectCodexDaemon, type CodexDaemon } from "./codex-daemon.js";

export type CodexRpc = Pick<CodexDaemon, "request">;
const thread = z.object({
  id: z.uuid(), cwd: z.string(), status: z.object({ type: z.string(), activeFlags: z.array(z.string()).optional() }),
  name: z.string().nullable().optional(), parentThreadId: z.string().nullable().optional(),
  updatedAt: z.number().optional(), preview: z.string().optional(),
  source: z.unknown().optional(), path: z.string().nullable().optional(),
});
type Thread = z.infer<typeof thread>;
export const threadResponse = z.object({ thread });
const loadedPage = z.object({ data: z.array(z.uuid()), nextCursor: z.string().nullable() });
const historyPage = z.object({ data: z.array(thread), nextCursor: z.string().nullable() });

export const workspaceKey = (path: string) => process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path);
export async function sameWorkspace(left: string, right: string) {
  if (!isAbsolute(left) || !isAbsolute(right)) return false;
  if (workspaceKey(left) === workspaceKey(right)) return true;
  try {
    const [a,b] = await Promise.all([realpath(left), realpath(right)]);
    return workspaceKey(a) === workspaceKey(b);
  } catch { return false; }
}

const offlineMessage = "无法连接本机 Codex。请在这台电脑的终端运行 codex app-server daemon start，再刷新连接。";
const unavailable = () => new ProjectContextError("LOCAL_SESSION_UNAVAILABLE", "在这个项目里找不到可用的会话，请刷新会话列表。");
const offline = () => new ProjectContextError("LOCAL_CODEX_OFFLINE", offlineMessage);

async function* pages<T>(read: (cursor: string | null) => Promise<{ data: T[]; nextCursor: string | null }>) {
  let cursor: string | null = null;
  const seen = new Set<string>();
  do {
    const page = await read(cursor);
    yield* page.data;
    cursor = page.nextCursor;
    if (cursor && seen.has(cursor)) throw new Error("Repeated Codex history cursor.");
    if (cursor) seen.add(cursor);
  } while (cursor);
}

async function* savedThreads(rpc: CodexRpc, root: string, archived: boolean) {
  const canonical = await realpath(root);
  const cwd = canonical === root ? root : [root, canonical];
  yield* pages(async cursor => historyPage.parse(await rpc.request("thread/list", {
    cwd, archived, cursor, limit: 100, sortKey: "updated_at", sortDirection: "desc", modelProviders: [],
    sourceKinds: ["cli", "vscode", "exec", "appServer", "unknown"],
  })));
}

function loadedIds(rpc: CodexRpc) {
  return pages(async cursor => loadedPage.parse(await rpc.request("thread/loaded/list", { cursor, limit: 100 })));
}

async function eligible(item: Thread, root: string) {
  const source = item.source;
  return !item.parentThreadId && !(source && typeof source === "object" && ("subagent" in source || "subAgent" in source || "internal" in source))
    && !/(?:^|[\\/])archived_sessions[\\/]/i.test(item.path ?? "")
    && ["idle", "active", "notLoaded"].includes(item.status.type) && await sameWorkspace(item.cwd, root);
}

function withoutDispatchMarker(text: string) {
  return text.replace(/\n\n\[project-context dispatch [\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\]\s*$/i, "").trim();
}
function sessionInfo(item: Thread) {
  const label = item.name?.trim() || withoutDispatchMarker(item.preview ?? "").replace(/\s+/g, " ") || "会话 " + item.id;
  return { id: item.id, title: label.length > 120 ? label.slice(0, 119) + "…" : label,
    status: item.status.type, updatedAt: item.updatedAt ?? 0,
    activeFlags: item.status.type === "active" ? (item.status.activeFlags ?? []).filter(flag =>
      flag === "waitingOnApproval" || flag === "waitingOnUserInput") : [] };
}

async function readLoaded(rpc: CodexRpc, root: string, id: string) {
  // Never read conversation turns until the project and visibility of the thread have been verified.
  try {
    const { thread: item } = threadResponse.parse(await rpc.request("thread/read", { threadId: id, includeTurns: false }));
    if (item.id === id && item.status.type !== "notLoaded" && await eligible(item, root)) return item;
  } catch (error) {
    if (!(error instanceof CodexRpcError)) throw error;
  }
  return undefined;
}

async function archivedIds(rpc: CodexRpc, root: string) {
  const ids = new Set<string>();
  for await (const item of savedThreads(rpc, root, true)) ids.add(item.id);
  return ids;
}

export async function localExecutionConnectionStatus() {
  let rpc: CodexDaemon | undefined;
  try {
    rpc = await connectCodexDaemon();
    return { available: true, sessions: [] };
  } catch { return { available: false, sessions: [], message: offlineMessage }; }
  finally { rpc?.close(); }
}

export async function listLocalExecutionSessions(root: string) {
  const sessions = new Map<string, ReturnType<typeof sessionInfo>>();
  let rpc: CodexDaemon | undefined;
  try {
    rpc = await connectCodexDaemon();
    for await (const item of savedThreads(rpc, root, false)) {
      if (await eligible(item, root)) sessions.set(item.id, sessionInfo(item));
    }
    // An open thread can have its first turn pending before a rollout appears in thread/list.
    let archived: Set<string> | undefined;
    for await (const id of loadedIds(rpc)) {
      if (sessions.has(id)) continue;
      const item = await readLoaded(rpc, root, id);
      if (!item) continue;
      archived ??= await archivedIds(rpc, root);
      if (!archived.has(id)) sessions.set(id, sessionInfo(item));
    }
    return { available: true, sessions: [...sessions.values()].sort((a,b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id)) };
  } catch { return { available: false, sessions: [], message: offlineMessage }; }
  finally { rpc?.close(); }
}

export async function readSelectableLocalThread(rpc: CodexRpc, root: string, id: string): Promise<Thread> {
  if (!z.uuid().safeParse(id).success) throw unavailable();
  for await (const item of savedThreads(rpc, root, false)) {
    if (item.id === id && await eligible(item, root)) return item;
  }
  for await (const loaded of loadedIds(rpc)) {
    if (loaded !== id) continue;
    const item = await readLoaded(rpc, root, id);
    if (item && !(await archivedIds(rpc, root)).has(id)) return item;
    break;
  }
  throw unavailable();
}

async function withLocalThread<T>(root: string, id: string, run: (rpc: CodexRpc, item: Thread) => Promise<T>) {
  let rpc: CodexDaemon | undefined;
  try {
    rpc = await connectCodexDaemon();
    const item = await readSelectableLocalThread(rpc, root, id);
    return await run(rpc, item);
  } catch (error) {
    if (error instanceof ProjectContextError) throw error;
    if (error instanceof CodexRpcError) throw new ProjectContextError("LOCAL_SESSION_UNAVAILABLE", "会话记录暂时不可读取，请刷新重试。");
    throw offline();
  } finally { rpc?.close(); }
}

export async function validateLocalExecutionSession(root: string, id: string): Promise<void> {
  await withLocalThread(root, id, async () => undefined);
}

async function liveSessionInfo(rpc: CodexRpc, root: string, item: Thread) {
  // The saved thread list can lag a live approval or user-input request.
  const live = item.status.type === "notLoaded" ? undefined : await readLoaded(rpc, root, item.id);
  return sessionInfo(live ?? item);
}

export function readLocalExecutionSessionStatus(root: string, id: string) {
  return withLocalThread(root, id, (rpc, item) => liveSessionInfo(rpc, root, item));
}

const previewTurns = z.object({
  data: z.array(z.object({ items: z.array(z.object({
    type: z.string(), phase: z.string().nullable().optional(), text: z.string().optional(),
    content: z.unknown().optional(),
  })) })),
  nextCursor: z.string().nullable(),
});

export async function readLocalExecutionSessionPreview(root: string, id: string, cursor?: string) {
  return withLocalThread(root, id, async (rpc, item) => {
    const messages: { role: "user" | "assistant"; text: string }[] = [];
    const info = await liveSessionInfo(rpc, root, item);
    let page;
    try {
      page = previewTurns.parse(await rpc.request("thread/turns/list", {
        threadId: id, cursor: cursor ?? null, sortDirection: "desc", limit: 4, itemsView: "summary",
      }));
    } catch (error) {
      // New, live threads sometimes do not have a persisted turn yet.
      if (!cursor && item.status.type !== "notLoaded" && error instanceof CodexRpcError && /no rollout|not materialized/i.test(error.message)) {
        return { ...info, messages, nextCursor: null };
      }
      throw error;
    }
    for (const turn of page.data.reverse()) {
      for (const message of turn.items) {
        if (message.type === "userMessage" && Array.isArray(message.content)) {
          const text = withoutDispatchMarker(message.content.filter(part => part?.type === "text" && typeof part.text === "string").map(part => part.text).join("\n"));
          if (text) messages.push({ role: "user", text });
        }
        if (message.type === "agentMessage" && (!message.phase || message.phase === "final_answer") && message.text?.trim()) {
          messages.push({ role: "assistant", text: message.text.trim() });
        }
      }
    }
    return { ...info, messages, nextCursor: page.nextCursor };
  });
}
