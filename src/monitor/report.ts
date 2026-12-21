import type { CallEvent } from "./store.js";
import type { CallTrace } from "./trace.js";
import { taskFeedback } from "./feedback.js";

export const REPEAT_WINDOW_MS = 5 * 60_000;
const BUCKETS = 24;

function longestStage(stages: CallTrace["stages"]) {
  let longest: { stage: string; ms: number } | null = null;
  for (const [stage, ms] of Object.entries(stages ?? {})) {
    if (!longest || ms > longest.ms) longest = { stage, ms };
  }
  return longest;
}

function accumulator() {
  return { durations: [] as number[], failed: 0, repeats: 0 };
}

function summarize({ durations, failed, repeats }: ReturnType<typeof accumulator>) {
  durations.sort((a, b) => a - b);
  const calls = durations.length;
  const percentile = (fraction: number) => durations[Math.ceil(calls * fraction) - 1] ?? 0;
  return { calls, failed, repeats, p50: percentile(0.5), p95: percentile(0.95) };
}

// Read chronologically, including one repeat window before the requested range.
export function monitorReport(events: CallEvent[], hours: number, now: number, enabled: boolean) {
  const span = hours * 3_600_000;
  const start = now - span;
  const width = span / BUCKETS;
  const buckets = Array.from({ length: BUCKETS }, (_, index) => ({
    at: start + index * width, ...accumulator(), queries: 0, contexts: 0, tokens: 0,
    tokenSamples: 0, first: 0, complete: 0, same: 0,
  }));
  const latest = new Map<string, CallEvent>();
  const pending = new Map<string, number>();
  const quality = { first:0, complete:0, observedTruncated:0, rechecked:0, sameContexts:0, sameTokens:0 };
  const efficiency = { tokenSamples: 0, budgetUsed: 0, budgetTotal: 0, budgetSamples: 0, cutSamples: 0, cuts: 0 };
  let latestCompact: CallEvent | undefined;
  const overall = accumulator();
  const byTool = new Map<string, ReturnType<typeof accumulator>>();
  const counts = { queries: 0, contexts: 0, compact: 0, tokens: 0, truncated: 0, empty: 0,
    same: 0, changed: 0, unknown: 0, detailed: 0, omittedFiles: 0, omittedWarnings: 0, omittedEvidence: 0, shortened: 0 };
  type Comparison = "same" | "changed" | "unknown" | null;
  type Phase = ReturnType<typeof longestStage>;
  const recent: (Omit<CallEvent, "fingerprint" | "resultDigest" | "trace"> & {
    repeat: boolean; comparison: Comparison; phase: Phase; budgetSource: string | null; taskLinked: boolean;
  })[] = [];
  const linkedTasks = new Set<string>();
  const contextTasks = new Set<string>();
  let linkedQueries = 0, timedCalls = 0;
  let omittedRules = 0;
  const reuse = {samples:0, requests:0, hits:0, files:0, savedTokens:0};
  const liveFallback = {calls:0, hits:0};
  let slowest: { tool: string; ms: number; phase: NonNullable<Phase> } | null = null;
  const budgets = new Map<string, { source: string; calls: number; cuts: number }>();

  for (const event of events) {
    const { at, tool, projectId, fingerprint, failed, ms, compact, tokens, truncated, returned } = event;
    if (at > now) break;
    const bucket = at < start ? undefined : buckets[Math.min(BUCKETS - 1, Math.floor((at - start) / width))];
    const hasTokens = tokens !== null && Number.isSafeInteger(tokens) && tokens >= 0;
    let comparison: Comparison = null;
    if (fingerprint !== null) {
      const key = JSON.stringify([projectId, tool, fingerprint]);
      const priorCut = pending.get(key);
      if (priorCut !== undefined && !failed) {
        if (at - priorCut <= REPEAT_WINDOW_MS) quality.rechecked++;
        pending.delete(key);
      }
      const previous = latest.get(key);
      if (previous && at - previous.at <= REPEAT_WINDOW_MS) {
        comparison = failed || previous.failed || !event.resultDigest || !previous.resultDigest ? "unknown"
          : event.resultDigest === previous.resultDigest ? "same" : "changed";
      }
      if (bucket && !failed && tool === 'project_context') {
        if (comparison === 'same' && hasTokens) {
          quality.sameContexts++;
          quality.sameTokens += tokens;
        }
        if (compact && !comparison && truncated != null && event.shortened != null) {
          quality.first++;
          bucket.first++;
          if (!truncated && event.shortened === 0 && !event.trace?.liveFallback) {
            quality.complete++;
            bucket.complete++;
          }
          // Only include first calls with a full five-minute observation window.
          if (truncated && at <= now - REPEAT_WINDOW_MS) {
            quality.observedTruncated++;
            pending.set(key,at);
          }
        }
      }
      latest.set(key, event);
    }
    if (!bucket) continue;
    if (!failed && event.trace?.liveFallback) {
      liveFallback.calls++;
      if (event.trace.liveFallback === 'hit') liveFallback.hits++;
    }
    const { taskHash, budgetSource, stages } = event.trace ?? {};
    const phase = longestStage(stages);
    if (phase) {
      timedCalls++;
      if (!slowest || ms > slowest.ms) slowest = { tool, ms, phase };
    }
    const taskLinked = fingerprint !== null && !!taskHash;
    if (taskLinked) {
      linkedQueries++;
      linkedTasks.add(taskHash);
      if (tool === "project_context" && !failed) contextTasks.add(taskHash);
    }
    const repeat = comparison !== null;
    if (comparison) counts[comparison]++;

    if (comparison === 'same') bucket.same++;
    const group = byTool.get(tool) ?? accumulator();
    byTool.set(tool, group);
    for (const stats of [group, overall, bucket]) {
      stats.durations.push(ms);
      if (failed) stats.failed++;
      if (repeat) stats.repeats++;
    }
    if (fingerprint !== null) {
      counts.queries++;
      bucket.queries++;
      if (!failed && returned === 0) counts.empty++;
    }
    const { omittedFiles, omittedWarnings, omittedEvidence, shortened } = event;
    if (tool === "project_context" && !failed) {
      counts.contexts++;
      bucket.contexts++;
      if (hasTokens) {
        counts.tokens += tokens;
        bucket.tokens += tokens;
        efficiency.tokenSamples++;
        bucket.tokenSamples++;
        // Use matched pairs only. Legacy records can lack a window sample.
        const requested = event.trace?.requestedTokens ?? event.sample?.requestedTokens;
        if (requested !== undefined && Number.isSafeInteger(requested) && requested > 0) {
          efficiency.budgetUsed += tokens;
          efficiency.budgetTotal += requested;
          efficiency.budgetSamples++;
        }
      }
      if (compact) {
        const trace = event.trace;
        if (trace?.reuseSavedTokens != null && trace.reuseRequested != null && trace.reuseFiles != null) {
          reuse.samples++;
          reuse.savedTokens += trace.reuseSavedTokens;
          if (trace.reuseRequested) {
            reuse.requests++;
            if (trace.reuseFiles > 0) reuse.hits++;
            reuse.files += trace.reuseFiles;
          }
        }
        omittedRules += event.trace?.omittedRules ?? 0;
        counts.compact++;
        latestCompact = event;
      }
      if (typeof truncated === 'boolean') {
        efficiency.cutSamples++;
        if (truncated) counts.truncated++;
        if (budgetSource) {
          const group = budgets.get(budgetSource) ?? { source: budgetSource, calls: 0, cuts: 0 };
          group.calls++;
          if (truncated) group.cuts++;
          budgets.set(budgetSource, group);
        }
      }
      if (compact && omittedFiles != null && omittedWarnings != null && omittedEvidence != null && shortened != null) {
        counts.detailed++;
        counts.omittedFiles += omittedFiles;
        counts.omittedWarnings += omittedWarnings;
        counts.omittedEvidence += omittedEvidence;
        counts.shortened += shortened;
      }
    }
    recent.push({ at, tool, projectId, ms, failed, repeat, comparison, compact, tokens, truncated, returned,
      ...(event.detailId ? {detailId:event.detailId} : {}),
      phase, budgetSource: budgetSource ?? null, taskLinked,
      omittedFiles: omittedFiles ?? null, omittedWarnings: omittedWarnings ?? null,
      omittedEvidence: omittedEvidence ?? null, shortened: shortened ?? null });
  }
  const trend = buckets.map(bucket => {
    const { at, queries, contexts, tokens, tokenSamples, first, complete, same } = bucket;
    const { calls, failed, repeats, p95 } = summarize(bucket);
    return { at, calls, failed, repeats, p95, queries, contexts, tokens, tokenSamples, first, complete, same };
  });
  const tools = Array.from(byTool, ([tool, stats]) => ({ tool, ...summarize(stats) }))
    .sort((a, b) => b.calls - a.calls || a.tool.localeCompare(b.tool));
  const session = latestCompact?.sample ? { ...latestCompact.sample, tokens: latestCompact.tokens,
    projectId: latestCompact.projectId, at: latestCompact.at } : null;
  efficiency.cuts = counts.truncated;
  const diagnostics = { omittedRules, timedCalls, slowest, linkedQueries, linkedTasks: linkedTasks.size, contextTasks: contextTasks.size,
    feedback: taskFeedback(events.filter(event => event.at >= start && event.at <= now)),
    ...(reuse.samples ? {reuse} : {}),
    ...(liveFallback.calls ? { liveFallback: {...liveFallback, hitRate:liveFallback.hits/liveFallback.calls} } : {}),
    budgets: [...budgets.values()].sort((a, b) => b.cuts - a.cuts || b.calls - a.calls) };
  return { now, enabled, session, quality, efficiency, diagnostics, summary: { ...summarize(overall), ...counts }, trend, tools, recent: recent.slice(-50).reverse() };
}
