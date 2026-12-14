import { readFile } from "node:fs/promises";
import { z } from "zod/v4";
import { ProjectContextError } from "../shared/errors.js";
import { sameWorkspace } from "./local-codex.js";

const registry = z.object({ projects: z.array(z.object({ id: z.uuid(), path: z.string() })) });

function browserOrigin(registryOrigin: URL): URL {
  const configured = process.env.CODE_TERMINAL_PUBLIC_ORIGIN?.trim();
  if (configured) {
    const url = URL.canParse(configured) ? new URL(configured) : null;
    if (!url || url.protocol !== "https:" || url.href !== url.origin + "/"
        || /^(?:localhost|.*\.localhost|127\.[\d.]+|0\.0\.0\.0|\[::1?\])\.?$/i.test(url.hostname)) {
      throw new ProjectContextError("WORKBENCH_ADDRESS_INVALID", "请将 CODE_TERMINAL_PUBLIC_ORIGIN 设置为用户可访问的 Workbench HTTPS 站点源地址，仅包含协议、主机和可选端口。");
    }
    return url;
  }
  // Local cookies are shared across ports. Keep Workbench separate from the pipeline on 127.0.0.1.
  const url = new URL(registryOrigin);
  if (url.hostname === "127.0.0.1") url.hostname = "localhost";
  return url;
}

/** Resolve against the running Web instance. Desktop project IDs can differ for the same directory. */
export async function workbenchSessionUrl(root: string, sessionId: string): Promise<URL> {
  const address = (process.env.CODE_TERMINAL_ADDR || "127.0.0.1:8787").trim();
  const match = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|\[::\]):(\d{1,5})$/i.exec(address);
  if (!match || Number(match[2]) < 1 || Number(match[2]) > 65535) {
    throw new ProjectContextError("WORKBENCH_ADDRESS_INVALID", "请将流水线的 CODE_TERMINAL_ADDR 设置为本机 Workbench 网页版的监听地址。");
  }
  const ipv6 = match[1]!.startsWith("[");
  const origin = new URL(`http://${ipv6 ? "[::1]" : "127.0.0.1"}:${match[2]}`);
  let state: unknown;
  try {
    const response = await fetch(new URL("/api/load_state", origin), { redirect: "error", signal: AbortSignal.timeout(3000) });
    if (response.status === 401 || response.status === 403) {
      if (!process.env.CODE_TERMINAL_STATE) {
        throw new ProjectContextError("WORKBENCH_REGISTRY_REQUIRED", "此 Workbench 需要登录。请为流水线设置与 Workbench 网页版相同的 CODE_TERMINAL_STATE，再打开会话。");
      }
      state = JSON.parse(await readFile(process.env.CODE_TERMINAL_STATE, "utf8"));
    } else {
      if (!response.ok) throw new Error();
      state = await response.json();
    }
  } catch (error) {
    if (error instanceof ProjectContextError) throw error;
    throw new ProjectContextError("WORKBENCH_UNAVAILABLE", "无法读取本机 Workbench 网页版的项目列表。请确认网页版已启动，并检查 CODE_TERMINAL_ADDR 和 CODE_TERMINAL_STATE。");
  }
  const parsed = registry.safeParse(state);
  if (!parsed.success) throw new ProjectContextError("WORKBENCH_UNAVAILABLE", "这个地址未返回 Workbench 网页版的项目列表，请检查 CODE_TERMINAL_ADDR。");
  for (const project of parsed.data.projects) {
    if (!await sameWorkspace(root, project.path)) continue;
    const destination = browserOrigin(origin);
    destination.searchParams.set("projectId", project.id);
    destination.searchParams.set("sessionId", sessionId);
    return destination;
  }
  throw new ProjectContextError("WORKBENCH_PROJECT_NOT_FOUND", "请先在 Workbench 网页版添加此任务的项目目录，再回来打开会话。");
}
