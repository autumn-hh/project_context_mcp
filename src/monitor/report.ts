import type { CallEvent } from "./store.js";

export const REPEAT_WINDOW_MS = 5 * 60_000;
const BUCKETS = 24;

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
  }));
  const latest = new Map<string, CallEvent>();
  const pending = new Map<string, number>();
  const quality = { first:0, complete:0, observedTruncated:0, rechecked:0, sameContexts:0, sameTokens:0 };
  let latestCompact: CallEvent | undefined;
  const overall = accumulator();
  const byTool = new Map<string, ReturnType<typeof accumulator>>();
  const counts = { queries: 0, contexts: 0, compact: 0, tokens: 0, truncated: 0, empty: 0,
    same: 0, changed: 0, unknown: 0, detailed: 0, omittedFiles: 0, omittedWarnings: 0, omittedEvidence: 0, shortened: 0 };
  type Comparison = "same" | "changed" | "unknown" | null;
  const recent: (Omit<CallEvent, "fingerprint" | "resultDigest"> & { repeat: boolean; comparison: Comparison })[] = [];

  for (const event of events) {
    const { at, tool, projectId, fingerprint, failed, ms, compact, tokens, truncated, returned } = event;
    if (at > now) break;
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
      if (at >= start && !failed && tool === 'project_context') {
        if (comparison === 'same' && tokens !== null) {
          quality.sameContexts++;
          quality.sameTokens += tokens;
        }
        if (compact && !comparison && truncated != null && event.shortened != null) {
          quality.first++;
          if (!truncated && event.shortened === 0) quality.complete++;
          // Only include first calls with a full five-minute observation window.
          if (truncated && at <= now - REPEAT_WINDOW_MS) {
            quality.observedTruncated++;
            pending.set(key,at);
          }
        }
      }
      latest.set(key, event);
    }
    if (at < start) continue;
    const repeat = comparison !== null;
    if (comparison) counts[comparison]++;

    const bucket = buckets[Math.min(BUCKETS - 1, Math.floor((at - start) / width))]!;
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
      counts.tokens += tokens ?? 0;
      bucket.contexts++;
      bucket.tokens += tokens ?? 0;
      if (compact) {
        counts.compact++;
        latestCompact = event;
      }
      if (truncated) counts.truncated++;
      if (compact && omittedFiles != null && omittedWarnings != null && omittedEvidence != null && shortened != null) {
        counts.detailed++;
        counts.omittedFiles += omittedFiles;
        counts.omittedWarnings += omittedWarnings;
        counts.omittedEvidence += omittedEvidence;
        counts.shortened += shortened;
      }
    }
    recent.push({ at, tool, projectId, ms, failed, repeat, comparison, compact, tokens, truncated, returned,
      omittedFiles: omittedFiles ?? null, omittedWarnings: omittedWarnings ?? null,
      omittedEvidence: omittedEvidence ?? null, shortened: shortened ?? null });
  }
  const trend = buckets.map(bucket => {
    const { at, queries, contexts, tokens } = bucket;
    const { calls, failed, repeats, p95 } = summarize(bucket);
    return { at, calls, failed, repeats, p95, queries, contexts, tokens };
  });
  const tools = Array.from(byTool, ([tool, stats]) => ({ tool, ...summarize(stats) }))
    .sort((a, b) => b.calls - a.calls || a.tool.localeCompare(b.tool));
  const session = latestCompact?.sample ? { ...latestCompact.sample, tokens: latestCompact.tokens,
    projectId: latestCompact.projectId, at: latestCompact.at } : null;
  return { now, enabled, session, quality, summary: { ...summarize(overall), ...counts }, trend, tools, recent: recent.slice(-50).reverse() };
}
