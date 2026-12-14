import * as z from "zod/v4";

const sessionIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Only persist a share link, never a launch token or terminal input. */
export const taskSessionUrlSchema = z.string().trim().min(1).max(2048).transform((value, ctx) => {
  const url = URL.canParse(value) ? new URL(value) : null;
  const params = url?.searchParams;
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password
      || value.includes("#") || !params || params.size !== 2
      || !sessionIdPattern.test(params.get("projectId") ?? "")
      || !sessionIdPattern.test(params.get("sessionId") ?? "")) {
    ctx.addIssue({ code: "custom", message: "请粘贴 CodeTerminal 复制的会话链接，仅包含项目和会话 ID。" });
    return z.NEVER;
  }
  return url.href;
});
