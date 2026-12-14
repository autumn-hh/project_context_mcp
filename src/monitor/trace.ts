import { AsyncLocalStorage } from "node:async_hooks";
import * as z from "zod/v4";

const stageNames = ["app", "open", "session", "ready", "semantic", "search", "memory", "relations", "history", "pack"] as const;
type Stage = typeof stageNames[number];
export const traceSchema = z.object({
  stages: z.partialRecord(z.enum(stageNames), z.number().nonnegative()).optional(),
  taskHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  budgetSource: z.enum(["manual", "automatic", "history", "session", "default"]).optional(),
  requestedTokens: z.int().positive().optional(),
  originalLimit: z.int().positive().optional(),
  adjustedLimit: z.int().positive().optional(),
  omittedRules: z.int().nonnegative().optional(),
  recovery: z.boolean().optional(),
});
export type CallTrace = z.infer<typeof traceSchema>;
const current = new AsyncLocalStorage<{trace: CallTrace, last: number}>();

export function withTrace<T>(trace: CallTrace, invoke: () => T): T {
  return current.run({trace, last: performance.now()}, invoke);
}

export function recordBudget(originalLimit: number, adjustedLimit: number, omittedRules: number, recovery: boolean) {
  const state = current.getStore();
  if (state) Object.assign(state.trace,{originalLimit,adjustedLimit,omittedRules,recovery});
}

export function markStage(stage: Stage) {
  const state = current.getStore();
  if (!state) return;
  const now = performance.now();
  const stages = state.trace.stages ??= {};
  stages[stage] = (stages[stage] ?? 0) + Math.max(0, now - state.last);
  state.last = now;
}
