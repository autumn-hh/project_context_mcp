import { observeActivity } from './native-progress.js';
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod/v4";
import { ProjectContextApp } from "../core/app.js";
import { CodexRpcError, connectCodexDaemon, type CodexDaemon } from "./codex-daemon.js";
import { readSelectableLocalThread, sameWorkspace, workspaceKey as pathKey, threadResponse, type CodexRpc } from "./local-codex.js";
import { LOCAL_EXECUTION_PROJECT_ID } from "./task-dispatch.js";
import type { Delivery, Pending } from "./session-runner.js";
import { advanceNativePlans } from './task-plan.js';

type Rpc = CodexRpc;
const projectsSchema = z.object({ projects: z.array(z.object({ id: z.uuid(), path: z.string() })) });
const threadSchema = z.object({ thread: z.object({ id: z.string(), cwd: z.string(), status: z.object({ type: z.string() }) }) });
const itemSchema = z.object({
  status: z.string().nullish().catch(null), exitCode: z.int().nullish().catch(null),
  type: z.string(), command: z.string().nullish().catch(undefined), text: z.string().optional(), phase: z.string().nullable().optional(),
  clientId: z.string().nullable().optional(), content: z.unknown().optional(),
});
const turnSchema = z.object({
  id: z.string(), status: z.string(), items: z.array(itemSchema),
  error: z.object({ message: z.string() }).nullable().optional(),
});
const turnsSchema = z.object({ data: z.array(turnSchema), nextCursor: z.string().nullable() });

const marker = (deliveryId: string) => "[project-context dispatch " + deliveryId + "]";

async function findDeliveredTurn(rpc: Rpc, delivery: Delivery) {
  let cursor: string | null = null;
  const seen = new Set<string>();
  do {
    const page = turnsSchema.parse(await rpc.request("thread/turns/list", {
      threadId: delivery.sessionId, limit: 5, itemsView: "full", cursor,
    }));
    const turn = page.data.find(t => delivery.turnId ? t.id === delivery.turnId : t.items.some(item =>
      item.type === "userMessage" && (item.clientId === delivery.deliveryId ||
        (Array.isArray(item.content) && item.content.some(part =>
          typeof part?.text === "string" && part.text.endsWith("\n\n" + marker(delivery.deliveryId)))))));
    if (turn) return turn;
    cursor = page.nextCursor;
    if (cursor && seen.has(cursor)) throw new Error("Codex returned a repeated turn cursor.");
    if (cursor) seen.add(cursor);
  } while (cursor);
}

export async function runSessionInstruction(app: ProjectContextApp, localProjectId: string, root: string,
  projectId: string, job: Pending | Delivery, rpc: Rpc) {
  const sessionId = job.sessionId;
  let thread: z.infer<typeof threadSchema>["thread"];
  const dedicated = projectId === LOCAL_EXECUTION_PROJECT_ID && job.localMode === "new";
  const selected = projectId === LOCAL_EXECUTION_PROJECT_ID && job.localMode === "existing" && !("deliveryId" in job);
  try {
    if (selected) thread = await readSelectableLocalThread(rpc, root, sessionId);
    else ({ thread } = threadSchema.parse(await rpc.request("thread/read", { threadId: sessionId, includeTurns: false })));
  } catch (error) {
    if (!dedicated || !(error instanceof CodexRpcError) || !/^thread not loaded:/i.test(error.message)) throw error;
    // Recover the original thread after a daemon restart, including sends awaiting a receipt.
    thread = { id:sessionId, cwd:root, status:{type:"notLoaded"} };
  }
  if (thread.id !== sessionId || !await sameWorkspace(thread.cwd, root)) return;
  if ((dedicated || selected) && thread.status.type === "notLoaded") {
    try {
      const resumed = threadResponse.parse(await rpc.request("thread/resume", { threadId: sessionId, excludeTurns: true }));
      if (resumed.thread.id !== sessionId || resumed.thread.parentThreadId || !await sameWorkspace(resumed.thread.cwd, root)) return;
      thread = resumed.thread;
    } catch (error) {
      // A missing rollout is not evidence that a reserved or uncertain delivery never ran.
      if (dedicated && !("deliveryId" in job) && error instanceof CodexRpcError && /^no rollout found for thread id /i.test(error.message) &&
        app.localSessionProvisionRetryEmpty(localProjectId, job.taskId, sessionId)) return;
      throw error;
    }
  }
  if ("deliveryId" in job) {
    // A reconnect can see a turn even after the UI that sent it has gone away.
    const turn = await findDeliveredTurn(rpc, job);
    if (!turn) {
      // A lost response or a crash after sending can leave no visible history yet.
      // Only an explicit turn/start rejection authorizes another send.
      if (job.state === 'reserved' && !job.turnId && Date.now() - Date.parse(job.updatedAt) > 120_000) {
        app.sessionRunnerAck(localProjectId, { projectId, sessionId, instructionId: job.instructionId,
          deliveryId: job.deliveryId, outcome: "unknown" });
      }
      return;
    }
    const receipt = { projectId, sessionId, instructionId: job.instructionId, deliveryId: job.deliveryId, turnId: turn.id };
    if (job.state !== "started") app.sessionRunnerAck(localProjectId, { ...receipt, outcome: "started" });
    if (job.localMode === 'new' && app.storageRoot) {
      observeActivity(app.storageRoot,job.instructionId,turn.status==='inProgress'?turn.items:undefined);
    }
    if (turn.status === "completed" || turn.status === "failed" || turn.status === "interrupted") {
      const answer = turn.items.filter(item => item.type === "agentMessage" && item.text?.trim()
        && (!item.phase || item.phase === "final_answer")).at(-1)?.text;
      const result = turn.status === "completed" ? (answer || "会话轮次已结束，未返回最终文字。")
        : (turn.error?.message || (turn.status === "interrupted" ? "会话轮次已中断。" : "会话执行失败。"));
      // Preserve order, including failed retries, without copying output or unrelated turns.
      const observedCommands = dedicated && turn.status === 'completed' ? turn.items.flatMap(item => {
        if (item.type !== 'commandExecution' || !item.command?.trim()) return [];
        const exitCode = item.status === 'completed' ? item.exitCode ?? null : item.exitCode || null;
        return [{ command: item.command, exitCode }];
      }) : undefined;
      app.sessionRunnerFinish(localProjectId, { ...receipt, result, outcome: turn.status, ...(observedCommands && { observedCommands }) });
    } else if (turn.status === 'inProgress' && job.localMode === 'new' && app.pipelineStopRequested(localProjectId, job.taskId)) {
      // Only interrupt a positively matched delivery. Wait for a terminal turn before confirming the stop.
      await rpc.request('turn/interrupt', {threadId: sessionId, turnId: turn.id});
    }
    return;
  }
  if (thread.status.type !== "idle") return;
  const deliveryId = randomUUID();
  const target = { projectId, sessionId, instructionId: job.instructionId, deliveryId };
  const reserved = app.sessionRunnerReserve(localProjectId, target);
  if (!reserved.granted) return;
  let turnId: string;
  try {
    const response = await rpc.request("turn/start", { threadId: sessionId, clientUserMessageId: deliveryId,
      input: [{ type: "text", text: reserved.text + "\n\n" + marker(deliveryId), text_elements: [] }] });
    turnId = z.object({ turn: z.object({ id: z.string().min(1) }) }).parse(response).turn.id;
  } catch (error) {
    app.sessionRunnerAck(localProjectId, { ...target, outcome: error instanceof CodexRpcError ? "retry" : "unknown" });
    throw error;
  }
  app.sessionRunnerAck(localProjectId, { ...target, outcome: "started", turnId });
}

async function registeredWorkspaces() {
  const file = "workbench-state.json";
  const desktopConfig = process.platform === "win32" ? process.env.APPDATA :
    (process.platform === "darwin" ? join(homedir(), "Library", "Application Support")
      : (process.env.XDG_CONFIG_HOME || join(homedir(), ".config")));
  const files = process.env.CODE_TERMINAL_STATE ? [process.env.CODE_TERMINAL_STATE] : [
    join(process.env.HOME || homedir(), ".code-terminal", file),
    ...(desktopConfig ? [join(desktopConfig, "com.local.opencode-workbench", file)] : []),
    ...(!process.env.HOME ? [resolve(".code-terminal", file)] : []),
  ];
  const workspaces = new Map<string, { id: string; path: string }>();
  for (const path of new Set(files)) {
    try {
      const state = projectsSchema.parse(JSON.parse(await readFile(path, "utf8")));
      for (const project of state.projects) workspaces.set(project.id + ":" + pathKey(project.path), project);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return Array.from(workspaces.values());
}

const listeners = new Set<(projectId: string) => void>();

/** Wake the local executor immediately after a committed task mutation. */
export function notifySessionExecutor(projectId: string) {
  for (const listen of listeners) listen(projectId);
}

export async function provisionLocalThread(app: ProjectContextApp, projectId: string, root: string,
  taskId: string, rpc: Rpc) {
  const lease = randomUUID();
  if (!app.localSessionProvisionReserve(projectId, taskId, lease)) return;
  let threadId: string | undefined;
  let bound = false;
  try {
    // Let Codex apply the project's configured permissions, model and approval policy.
    const { thread } = threadResponse.parse(await rpc.request("thread/start", { cwd: root, ephemeral: false }));
    threadId = thread.id;
    if (!await sameWorkspace(thread.cwd, root)) throw new Error("Codex 创建的会话工作目录与任务项目不一致。");
    bound = app.localSessionProvisionBind(projectId, taskId, lease, threadId);
  } catch (error) {
    app.localSessionProvisionRelease(projectId, taskId, lease);
    throw error;
  } finally {
    // A cancelled task or expired lease can leave an empty thread. Never send to it.
    if (threadId && !bound) await rpc.request("thread/unsubscribe", { threadId });
  }
}

// Retry only polling, connection establishment and explicitly rejected sends. A failed
// model turn is terminal: the agent could already have made external changes.
function retryDelay(error: unknown, failures: number) {
  const backoff = 3500 * 2 ** Math.min(failures - 1, 5);
  if (!(error instanceof CodexRpcError)) return Math.min(backoff, 30_000);
  if ([401,403].includes(error.code) || /unauthorized|invalid api key|model (?:not found|is not supported)/i.test(error.message)) return 120_000;
  if (error.code === 429 || /rate limit|too many requests/i.test(error.message)) return Math.min(120_000, Math.max(30_000, backoff));
  return Math.min(backoff, 60_000);
}

/** Run one poller under the storage owner lock. SQLite reservations protect task delivery. */
export function startSessionExecutor(onUnavailable: (offline:boolean)=>void = ()=>{}) {
  let stopped = false;
  let active: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let daemon: CodexDaemon | undefined;
  let reschedule = false;
  let nextScan = 0;
  let nextPlanScan = 0;
  let coldQueue: string[] = [];
  const hot = new Map<string, number>();
  const retries = new Map<string, { failures: number; after: number }>();
  let reconnectAt = 0;
  let connectionFailures = 0;
  let lastError = "";
  const report = (error: unknown) => {
    const message = error instanceof Error ? error.message : "执行环境暂不可用";
    if (lastError !== message) console.error("Task pipeline:", message);
    lastError = message;
  };
  async function poll() {
    if (stopped || (!hot.size && !coldQueue.length && Date.now() < Math.min(nextScan,nextPlanScan))) return;
    const app = await ProjectContextApp.create({ initializeProjects: false });
    try {
      const projects = new Map(app.projects.list().map(project => [project.id, project]));
      if(Date.now() >= nextPlanScan){
        nextPlanScan=Date.now()+3500;
        try {
          for(const id of advanceNativePlans(app,report))if(!hot.has(id))hot.set(id,0);
        } catch(error){report(error);}
      }
      if (!coldQueue.length && Date.now() >= nextScan) {
        coldQueue = [...projects.keys()];
        nextScan = Date.now() + 60_000;
      }
      for (const id of coldQueue.splice(0, 4)) {
        if (hot.has(id)) continue;
        try { if (app.sessionExecutorMayHaveJobs(id)) hot.set(id, 0); }
        catch (error) { report(error); }
      }
      if (!hot.size) return;
      let workspaces: Awaited<ReturnType<typeof registeredWorkspaces>> = [];
      try { workspaces = await registeredWorkspaces(); } catch (error) { report(error); }
      const seen = new Set<string>();
      const attempt = async (key: string, run: (rpc: CodexDaemon) => Promise<void>) => {
        seen.add(key);
        const prior = retries.get(key);
        if (Date.now() < reconnectAt || (prior && Date.now() < prior.after)) return;
        if (!daemon) {
          try {
            daemon = await connectCodexDaemon();
            connectionFailures = 0;
            onUnavailable(false);
          } catch (error) {
            report(error);
            onUnavailable(true);
            reconnectAt = Date.now() + retryDelay(error, ++connectionFailures);
            return;
          }
        }
        try {
          await run(daemon);
          retries.delete(key);
        } catch (error) {
          report(error);
          const failures = (prior?.failures ?? 0) + 1;
          retries.set(key, {failures, after:Date.now() + retryDelay(error,failures)});
          // A rejected RPC leaves the transport usable for other sessions.
          if (!(error instanceof CodexRpcError)) { daemon.close(); daemon = undefined; }
        }
      };
      for (const [id, generation] of [...hot]) {
        if (stopped) break;
        const project = projects.get(id);
        if (!project) { hot.delete(id); continue; }
        try {
          const unbound = app.localSessionProvisionList(id);
          for (const taskId of unbound) {
            if (stopped) break;
            await attempt(id + ':new:' + taskId, rpc => provisionLocalThread(app, id, project.rootPath, taskId, rpc));
          }
          let hasWork = unbound.length > 0;
          const targets = workspaces.filter(workspace => pathKey(workspace.path) === pathKey(project.rootPath)).map(workspace => workspace.id);
          for (const target of [LOCAL_EXECUTION_PROJECT_ID, ...targets]) {
            const jobs = app.sessionRunnerDiscover(id, target);
            for (const job of [...jobs.deliveries, ...jobs.pending]) {
              if (stopped) break;
              hasWork = true;
              // Reconciliation takes precedence over a previous send's backoff.
              const key = id + ("deliveryId" in job ? ':receipt:' + job.deliveryId : ':send:' + job.instructionId);
              await attempt(key, rpc => runSessionInstruction(app, id, project.rootPath, target, job, rpc));
            }
          }
          if (!hasWork && hot.get(id) === generation) hot.delete(id);
        } catch (error) {
          report(error);
        }
      }
      for (const key of retries.keys()) if (!seen.has(key)) retries.delete(key);
    } finally {
      if (!hot.size) { daemon?.close(); daemon = undefined; }
      app.close();
    }
  }
  const wake = (id: string) => {
    hot.set(id, (hot.get(id) ?? 0) + 1);
    reschedule = true;
    if (!active) { clearTimeout(timer); timer = setTimeout(tick, 0).unref(); }
  };
  function tick() {
    if (stopped) return;
    reschedule = false;
    active = poll().catch(report).finally(() => {
      active = undefined;
      if (!stopped) timer = setTimeout(tick, reschedule ? 0 : 3500).unref();
    });
  }
  listeners.add(wake);
  timer = setTimeout(tick, 150).unref();
  return async () => { stopped = true; listeners.delete(wake); clearTimeout(timer); await active; daemon?.close(); };
}
