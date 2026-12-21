import { createHash } from "node:crypto";
import { loadGlobalConfig } from "../config/paths.js";
import { recordCall, windowSample, type CallEvent } from "./store.js";
import { feedbackLimit, openedProject, retrievalDetail, withTrace, type CallTrace } from "./trace.js";

const retrieval = new Set(["project_context", "project_find_files", "project_search", "project_search_enhanced"]);
export function monitorEnabled() {
  return process.env.PROJECT_CONTEXT_MONITOR !== "0";
}

function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

// Keep logical file rankings available to the monitor without changing the wire payload.
const contextFiles = new WeakMap<object, {files: readonly unknown[]; baseline: number | undefined}>();
export function trackContextFiles<T extends object>(result: T, files: readonly unknown[], baseline?: number): T {
  if (monitorEnabled()) contextFiles.set(result, {files, baseline});
  return result;
}

// Compact call counters, timing and snapshot handles can vary on identical answers.
function digest(tool: string, result: unknown) {
  const data = fields(result);
  const files = contextFiles.get(data)?.files;
  const stable = tool === "project_context" ? {
    ...data, metrics: undefined, budget: undefined, next: undefined, files: files ?? data.files,
    reuse: files ? undefined : fields(data.reuse).order,
  } : result;
  return createHash("sha256").update(JSON.stringify(stable)).digest("hex");
}

function count(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function feedbackFor(hash: string, tool: string, items: unknown, evidence: unknown, projectId: string) {
  if (!Array.isArray(items) || items.length > feedbackLimit) return;
  const key = (kind: string, value: string) => createHash("sha256")
    .update(JSON.stringify([hash, kind, value])).digest("hex").slice(0, 32);
  const files = new Set<string>();
  const search = tool === "project_search" || tool === "project_search_enhanced";
  for (const item of items) {
    const row = fields(item);
    if (row.projectId != null && row.projectId !== projectId) return;
    if (search && row.kind === "memory") continue;
    const raw = tool === "task_complete" ? item : search ? row.source : row.path;
    if (typeof raw !== "string") return;
    const path = raw.replaceAll(String.fromCharCode(92), "/").replace(/^(?:\.\/)+/, "");
    if (!path.trim() || /^[a-z]:|[*?]/i.test(path) || path.split("/").some(part => !part || part === "." || part === "..")) return;
    files.add(key("file", path));
  }
  const memories = new Set<string>();
  if (Array.isArray(evidence)) {
    if (evidence.length > feedbackLimit) return;
    for (const item of evidence) {
      const id = fields(item).id;
      if (typeof id === "string" && id.startsWith("mem_")) memories.add(key("memory", id));
    }
  }
  return { files: [...files], memories: [...memories] };
}

function eventFor(tool: string, input: unknown, output: unknown, start: number, trace: CallTrace): CallEvent {
  const at = Date.now();
  const ms = Math.round(performance.now() - start);
  const args = fields(input);
  const response = fields(output);
  const failed = !output || response.isError === true;
  const result = fields(response.structuredContent).result;
  const data = fields(result);
  const id = tool === "project_open" ? data.id ?? openedProject(trace) : args.projectId;
  const context = !failed && tool === "project_context";
  const budget = fields(data.budget);
  const compact = context && Array.isArray(data.files);
  const sample = compact && budget.session != null && windowSample.safeParse({
    ...fields(budget.session), requestedTokens: budget.requestedTokens,
  });
  const omitted = fields(budget.omitted);
  // Train only on single-project automatic requests with observed headroom. Missing
  // telemetry, session pressure and user-provided limits must not inflate the cap.
  const historyIntent = !trace.liveFallback && sample && sample.success && budget.automatic === true && args.budgetTokens == null &&
    sample.data.remainingTokens >= sample.data.windowTokens * .4 && sample.data.adjustedLimit === sample.data.originalLimit &&
    Array.isArray(data.projects) && data.projects.length === 1 && data.projects[0] === id &&
    typeof data.intent === 'string' && /^(locate|modify|develop|explain|impact|debug|resume|release)$/.test(data.intent)
    ? data.intent : null;
  const order = compact && fields(data.reuse).order;
  if (compact && typeof args.reuse === 'string') {
    const baseline = count(contextFiles.get(data)?.baseline);
    const actual = count(budget.usedTokens);
    if (baseline !== null && actual !== null) {
      // A baseline has overhead but isn't a lookup. Include its signed cost in the net total.
      trace.reuseRequested = args.reuse !== 'start';
      trace.reuseFiles = Array.isArray(order) ? order.filter(n => n > 0).length : 0;
      trace.reuseSavedTokens = baseline - actual;
    }
  }
  const items = tool === "project_search" ? result : tool === "project_search_enhanced" ? data.hits
    : Array.isArray(order) ? order : data.files ?? data.relevant;
  const query = retrieval.has(tool);
  if (trace.liveFallback && !failed) {
    const delivered = contextFiles.get(data)?.files ?? items;
    // A linked project may have ordinary indexed hits alongside an empty live scan.
    if (Array.isArray(delivered) && delivered.some(item => !compact || fields(item).partial === true)) {
      trace.liveFallback = 'hit';
    }
  }
  const projectId = typeof id === "string" && /^prj_[a-f0-9]{32}$/.test(id) ? id : null;
  const { taskId, ...queryArgs } = args;
  if (tool === "project_context") delete queryArgs.reuse;
  if ((query || ["task_complete", "task_cancel", "task_reopen"].includes(tool)) && projectId && typeof taskId === "string" && /^task_[a-f0-9]{32}$/.test(taskId)) {
    trace.taskHash = createHash("sha256").update(JSON.stringify([projectId, taskId])).digest("hex");
    const single = compact && Array.isArray(data.projects) && data.projects.length === 1 && data.projects[0] === projectId
      && !(Array.isArray(args.relatedProjectIds) && args.relatedProjectIds.length);
    const rows = context ? single ? contextFiles.get(data)?.files ?? (Array.isArray(order) ? undefined : data.files) : undefined
      : query ? items : tool === "task_complete" && data.id === taskId && data.status === "completed"
        ? fields(data.checkpoint).changedFiles : undefined;
    const feedback = !failed && feedbackFor(trace.taskHash, tool, rows, context ? data.evidence : undefined, projectId);
    if (feedback) trace.feedback = feedback;
  }
  if (context) {
    const requested = count(budget.requestedTokens);
    if (requested) trace.requestedTokens = requested;
    trace.budgetSource = args.budgetTokens != null ? "manual"
      : sample && sample.success && sample.data.adjustedLimit < sample.data.originalLimit ? "session"
      : count(budget.priorityBoost) ? "priority" : count(budget.historyBoost) ? "history"
      : budget.automatic === true ? "automatic" : "default";
  }
  return {
    at, ms, tool, failed,
    projectId,
    ...(Object.keys(trace).length ? {trace} : {}),
    fingerprint: query ? createHash("sha256").update(JSON.stringify(queryArgs, Object.keys(queryArgs).sort())).digest("hex") : null,
    resultDigest: query && !failed && result != null ? digest(tool, result) : null,
    compact: context ? compact : null,
    historyIntent,
    ...(sample && sample.success ? { sample: sample.data } : {}),
    omittedFiles: compact ? count(omitted.files) : null,
    omittedWarnings: compact ? count(omitted.warnings) : null,
    omittedEvidence: compact ? count(omitted.evidence) : null,
    shortened: compact ? count(budget.shortened) : null,
    tokens: context && typeof budget.usedTokens === "number" ? budget.usedTokens : null,
    truncated: context && typeof budget.truncated === "boolean" ? budget.truncated : null,
    returned: query && !failed && Array.isArray(items) ? items.length : null,
  };
}

// Keep the SDK callback's argument list intact, including tools without an input schema.
export async function measureCall<T>(tool: string, input: unknown, invoke: () => T): Promise<Awaited<T>> {
  if (!monitorEnabled()) return await invoke();
  const start = performance.now();
  const trace: CallTrace = {};
  let output: unknown;
  try {
    const timed = retrieval.has(tool) || ['project_open', 'project_index', 'task_complete', 'task_cancel'].includes(tool);
    const result = await (timed ? withTrace(trace, invoke) : invoke());
    output = result;
    return result;
  } finally {
    try {
      const event = eventFor(tool, input, output, start, trace);
      const args = fields(input);
      const result = fields(fields(output).structuredContent).result;
      const multi = Array.isArray(args.relatedProjectIds) && args.relatedProjectIds.length > 0;
      recordCall((await loadGlobalConfig()).storageRoot, event,
        tool === 'project_context' && !event.failed && !multi && result ? () => ({
          request: args, result, retrieval: retrievalDetail(trace),
          rankedFiles: Array.isArray(fields(fields(result).reuse).order)
            ? contextFiles.get(fields(result))?.files : undefined,
        }) : undefined);
    } catch {
      // Monitoring must never replace a tool result or mask its exception.
    }
  }
}
