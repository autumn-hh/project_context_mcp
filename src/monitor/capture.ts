import { createHash } from "node:crypto";
import { loadGlobalConfig } from "../config/paths.js";
import { recordCall, windowSample, type CallEvent } from "./store.js";

const retrieval = new Set(["project_context", "project_find_files", "project_search", "project_search_enhanced"]);
export function monitorEnabled() {
  return process.env.PROJECT_CONTEXT_MONITOR !== "0";
}

function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

// Hash the returned payload only. Compact call counters and timing can vary on identical answers.
function digest(tool: string, result: unknown) {
  const data = fields(result);
  const stable = tool === "project_context" ? { ...data, metrics: undefined, budget: undefined } : result;
  return createHash("sha256").update(JSON.stringify(stable)).digest("hex");
}

function count(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function eventFor(tool: string, input: unknown, output: unknown, start: number): CallEvent {
  const at = Date.now();
  const ms = Math.round(performance.now() - start);
  const args = fields(input);
  const response = fields(output);
  const failed = !output || response.isError === true;
  const result = fields(response.structuredContent).result;
  const data = fields(result);
  const id = tool === "project_open" ? data.id : args.projectId;
  const context = !failed && tool === "project_context";
  const budget = fields(data.budget);
  const compact = context && Array.isArray(data.files);
  const sample = compact && budget.session != null && windowSample.safeParse({
    ...fields(budget.session), requestedTokens: budget.requestedTokens,
  });
  const omitted = fields(budget.omitted);
  // Train only on single-project automatic requests with observed headroom. Missing
  // telemetry, session pressure and user-provided limits must not inflate the cap.
  const historyIntent = sample && sample.success && budget.automatic === true && args.budgetTokens == null &&
    sample.data.remainingTokens >= sample.data.windowTokens * .4 && sample.data.adjustedLimit === sample.data.originalLimit &&
    Array.isArray(data.projects) && data.projects.length === 1 && data.projects[0] === id &&
    typeof data.intent === 'string' && /^(locate|modify|develop|explain|impact|debug|resume|release)$/.test(data.intent)
    ? data.intent : null;
  const items = tool === "project_search" ? result : tool === "project_search_enhanced" ? data.hits : data.files ?? data.relevant;
  const query = retrieval.has(tool);
  return {
    at, ms, tool, failed,
    projectId: typeof id === "string" && /^prj_[a-f0-9]{32}$/.test(id) ? id : null,
    fingerprint: query ? createHash("sha256").update(JSON.stringify(args, Object.keys(args).sort())).digest("hex") : null,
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
  let output: unknown;
  try {
    const result = await invoke();
    output = result;
    return result;
  } finally {
    try {
      const event = eventFor(tool, input, output, start);
      recordCall((await loadGlobalConfig()).storageRoot, event);
    } catch {
      // Monitoring must never replace a tool result or mask its exception.
    }
  }
}
