import { AsyncLocalStorage } from "node:async_hooks";
import * as z from "zod/v4";

const stageNames = ["app", "open", "session", "ready", "semantic", "search", "memory", "relations", "history", "pack",
  "lease", "scan", "finalize", "vcs", "flush", "finish", "serialize"] as const;
type Stage = typeof stageNames[number];
export const feedbackLimit = 256;
const fingerprints = z.array(z.string().regex(/^[0-9a-f]{32}$/)).max(feedbackLimit);
export const traceSchema = z.object({
  feedback: z.object({ files: fingerprints, memories: fingerprints }).optional(),
  stages: z.partialRecord(z.enum(stageNames), z.number().nonnegative()).optional(),
  taskHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  budgetSource: z.enum(["manual", "automatic", "history", "priority", "session", "default"]).optional(),
  requestedTokens: z.int().positive().optional(),
  originalLimit: z.int().positive().optional(),
  adjustedLimit: z.int().positive().optional(),
  omittedRules: z.int().nonnegative().optional(),
  reuseRequested: z.boolean().optional(),
  reuseFiles: z.int().nonnegative().optional(),
  reuseSavedTokens: z.int().optional(),
  recovery: z.boolean().optional(),
  liveFallback: z.enum(['hit','miss']).optional(),
});
export type CallTrace = z.infer<typeof traceSchema>;
interface RetrievalCounts {
  initialFiles: number;
  addedFiles: number;
  scopeRejected: number;
  scopeRecovered: number;
  selectedMemories: number;
}
// Keep opt-in detail separate from the persistent call metrics.
const retrievalDetails = new WeakMap<CallTrace, RetrievalCounts>();
export function recordRetrieval(value: RetrievalCounts) {
  const state = current.getStore();
  if (state) retrievalDetails.set(state.trace, value);
}

export function retrievalDetail(trace: CallTrace) {
  return retrievalDetails.get(trace);
}

const current = new AsyncLocalStorage<{trace: CallTrace, last: number}>();
const openedProjects = new WeakMap<CallTrace, string>();

// Capture even empty scans and warnings dropped by the compact token budget.
// Only the final response determines whether a live match reached the client.
export function recordLiveScan() {
  const state = current.getStore();
  if (state) state.trace.liveFallback = 'miss';
}

export function recordOpenedProject(projectId: string) {
  const state = current.getStore();
  if (state) openedProjects.set(state.trace, projectId);
}

export function openedProject(trace: CallTrace) {
  return openedProjects.get(trace);
}

export function withTrace<T>(trace: CallTrace, invoke: () => T): T {
  return current.run({trace, last: performance.now()}, invoke);
}

export function recordBudget(originalLimit: number, adjustedLimit: number, omittedRules: number, recovery: boolean) {
  const state = current.getStore();
  if (state) Object.assign(state.trace,{originalLimit,adjustedLimit,omittedRules,recovery});
}

// Subtract explicitly timed, sequential substeps from the enclosing stage.
export function markStage(stage: Stage, startedAt?: number) {
  const state = current.getStore();
  if (!state) return;
  const now = performance.now();
  const stages = state.trace.stages ??= {};
  const elapsed = Math.max(0, now - Math.max(state.last, startedAt ?? state.last));
  stages[stage] = (stages[stage] ?? 0) + elapsed;
  state.last += elapsed;
}
