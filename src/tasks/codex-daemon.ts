import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import type { Socket } from "node:net";
import { Duplex } from "node:stream";
import WebSocket from "ws";

/** Only a response explicitly returned by the daemon constitutes a rejected turn/start. */
export class CodexRpcError extends Error {
  constructor(readonly code: number, message: string) {
    super(message);
    this.name = "CodexRpcError";
  }
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}
export interface CodexDaemon {
  request(method: string, params: Record<string, unknown>): Promise<unknown>;
  close(): void;
}

function proxyCommand(args = ["app-server", "proxy"]) {
  if (process.env.CODEX_CLI_PATH) return { file: process.env.CODEX_CLI_PATH, args };
  if (process.platform !== "win32") return { file: "codex", args };
  for (const raw of (process.env.PATH ?? "").split(delimiter)) {
    const dir = raw.replace(/^"|"$/g, "");
    if (!isAbsolute(dir)) continue;
    const exe = join(dir, "codex.exe");
    if (existsSync(exe)) return { file: exe, args };
    // npm puts a cmd shim on PATH; call its Node entrypoint without a shell.
    const npmBin = join(dir, "node_modules", "@openai", "codex", "bin", "codex.js");
    if (existsSync(join(dir, "codex.cmd")) && existsSync(npmBin)) {
      return { file: process.execPath, args: [npmBin, ...args] };
    }
  }
  throw new Error("找不到 Codex，请先安装 Codex CLI 并将它加入 PATH。");
}

// Only the installed executor calls this, never a read-only MCP client.
export function ensureLocalDaemon(){
  const {file,args}=proxyCommand(['app-server','daemon','start']);
  execFile(file,args,{windowsHide:true,timeout:30000},error=>{
    if(error)console.error('Codex daemon start failed',error.code);
  });
}

// The proxy forwards raw bytes over its two pipes, including the WebSocket HTTP upgrade.
// It exits when its own connection closes and never starts a daemon if the socket is absent.
export async function connectCodexDaemon(): Promise<CodexDaemon> {
  const command = proxyCommand();
  const proxy = spawn(command.file, command.args, { shell: false, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
  const pipe = Duplex.from({ readable: proxy.stdout, writable: proxy.stdin });
  const ws = new WebSocket("ws://localhost/", {
    // ws accepts a Duplex here; @types/ws restricts custom transports to net.Socket.
    createConnection: () => pipe as Socket,
    perMessageDeflate: false,
    maxPayload: 32 * 1024 * 1024,
  });
  const pending = new Map<number, PendingRequest>();
  let nextId = 0;
  let closed = false;
  let rejectOpening: ((error: Error) => void) | undefined;
  function shutdown(error: Error): void {
    if (closed) return;
    closed = true;
    rejectOpening?.(error);
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    pending.clear();
    ws.terminate();
    pipe.destroy();
    proxy.kill();
  }
  const disconnected = () => shutdown(new Error("Codex app-server proxy connection closed."));
  proxy.on("error", () => shutdown(new Error("Codex app-server proxy could not be opened.")));
  proxy.on("close", disconnected);
  pipe.on("error", disconnected);
  ws.on("error", disconnected);
  ws.on("close", disconnected);
  ws.on("message", bytes => {
    let message: unknown;
    try { message = JSON.parse(bytes.toString()); } catch { shutdown(new Error("Invalid JSON in Codex app-server response.")); return; }
    // A server request can legally reuse our request IDs. Never resolve it, forward
    // approvals, or respond on behalf of the active user.
    if (!message || typeof message !== "object" || "method" in message || !("id" in message) || typeof message.id !== "number") return;
    const call = pending.get(message.id);
    if (!call) return;
    const error = "error" in message ? message.error : null;
    if (error && typeof error === "object" && "code" in error && typeof error.code === "number"
        && "message" in error && typeof error.message === "string") {
      clearTimeout(call.timer);
      pending.delete(message.id);
      call.reject(new CodexRpcError(error.code, error.message));
    } else if ("result" in message) {
      clearTimeout(call.timer);
      pending.delete(message.id);
      call.resolve(message.result);
    }
  });
  function request(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (closed || ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error("Codex app-server proxy is disconnected."));
    const id = ++nextId;
    const payload = JSON.stringify({ id, method, params });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => shutdown(new Error("Codex app-server request timed out.")), 30_000);
      pending.set(id, { resolve, reject, timer });
      ws.send(payload, error => { if (error) disconnected(); });
    });
  }
  const openTimer = setTimeout(() => shutdown(new Error("Codex app-server proxy handshake timed out.")), 10_000);
  try {
    await new Promise<void>((resolve, reject) => { rejectOpening = reject; ws.once("open", resolve); });
    clearTimeout(openTimer);
    rejectOpening = undefined;
    await request("initialize", { clientInfo: { name: "project_context_pipeline", title: "Project Context", version: "1" },
      capabilities: { experimentalApi: true } });
    ws.send(JSON.stringify({ method: "initialized" }));
    return { request, close: disconnected };
  } catch (error) {
    shutdown(new Error("Codex app-server initialization failed."));
    throw error;
  } finally {
    clearTimeout(openTimer);
  }
}
