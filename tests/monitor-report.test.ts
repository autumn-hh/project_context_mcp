import { describe, expect, it } from "vitest";
import { monitorReport } from "../src/monitor/report.js";
import type { CallEvent } from "../src/monitor/store.js";

const now = 10_000_000;
const start = now - 3_600_000;
function call(at: number, fields: Partial<CallEvent> = {}): CallEvent {
  return {
    at, tool: "project_search", projectId: "a", failed: false, ms: 10, fingerprint: "private-digest",
    compact: null, tokens: null, truncated: null, returned: 2, ...fields,
  };
}

describe("monitorReport", () => {
  it("groups observed budgets and linked tasks without exposing hashes or treating legacy calls as timed", () => {
    const taskHash = "c".repeat(64);
    const trace = { taskHash, budgetSource: "manual" as const, requestedTokens: 600, stages: { ready: 12.5, pack: 45 } };
    const ctx = { tool: "project_context", truncated: true, tokens: 500, trace, ms: 60 };
    const report = monitorReport([
      call(start - 1, { ...ctx, ms: 700 }), call(start, ctx), call(start + 1, { ...ctx, truncated: false }),
      call(start + 2, { ...ctx, failed: true, trace: { taskHash: "d".repeat(64) } }),
      call(start + 3, { trace: { taskHash } }), call(now, { tool: "project_context", ms: 800, truncated: true }),
    ], 1, now, true);
    expect(report.diagnostics).toEqual({ omittedRules: 0, timedCalls: 2, linkedQueries: 4, linkedTasks: 2, contextTasks: 1,
      feedback: { tasks: 0, excluded: 0, changed: 0, firstHits: 0, laterHits: 0, misses: 0,
        exclusions: { missingCompletion: 0, emptyChanges: 0, missingContext: 0, incompleteRetrieval: 0 }, unlinkedCompletions: 0,
        zeroHitTasks: 0, firstCoverage: null, cumulativeCoverage: null, recallAt5: null, recallAt10: null, mrr: null, tokensPerHit: null,
        contexts: 0, repeats: 0, tokens: 0, memories: 0, samples: [] },
      slowest: { tool: "project_context", ms: 60, phase: { stage: "pack", ms: 45 } },
      budgets: [{ source: "manual", calls: 2, cuts: 1 }] });
    expect(report.efficiency).toMatchObject({ budgetTotal: 1200, budgetUsed: 1000, cuts: 2 });
    expect(report.recent[0]).toMatchObject({ phase: null, budgetSource: null });
    expect(report.recent.at(-1)).toMatchObject({ taskLinked: true, budgetSource: "manual" });
    expect(JSON.stringify(report)).not.toContain(taskHash);
  });
  it('uses fresh compact requests and full follow-up windows, isolating projects and counting one retry', () => {
    const ctx = {tool:'project_context',compact:true,truncated:true,shortened:0,tokens:500,resultDigest:'abc'};
    const rows = [call(start,ctx),call(start+1,{...ctx,projectId:'b',truncated:false}),
      call(start+2,{...ctx,failed:true}),call(start+3,ctx),call(start+4,ctx),
      call(start+5,{...ctx,projectId:'c',truncated:false,shortened:1}),
      call(start+6,{...ctx,projectId:'d',shortened:null}),
      call(start+300005,ctx),call(now-100,ctx),call(now,{...ctx,resultDigest:'new'})];
    expect(monitorReport(rows,1,now,true).quality).toEqual({first:5,complete:1,observedTruncated:2,
      rechecked:1,sameContexts:1,sameTokens:500});
  });
  it("uses pre-window calls only for rolling repeat detection and isolates projects and tools", () => {
    const report = monitorReport([
      call(start - 300_000), call(start), call(start + 1, { projectId: "b" }),
      call(start + 2, { tool: "project_find_files" }), call(start + 300_000), call(start + 600_001),
      call(now, { failed: true }), call(now + 1),
    ], 1, now, true);
    expect(report.summary).toMatchObject({ calls: 6, queries: 6, repeats: 2, failed: 1 });
    expect(report.recent.map(row => row.repeat)).toEqual([false, false, true, false, false, true]);
    expect(report.trend).toHaveLength(24);
    expect(report.trend[0]).toEqual({ at: start, calls: 3, failed: 0, repeats: 1, p95: 10, queries: 3, contexts: 0, tokens: 0,
      first: 0, complete: 0, tokenSamples: 0, same: 0 });
    expect(report.trend.at(-1)).toMatchObject({ calls: 1, failed: 1 });
    expect(JSON.stringify(report)).not.toMatch(/fingerprint|private-digest/);
  });

  it("separates successful contexts and empty results from errors and non-search calls", () => {
    const context = { tool: "project_context", tokens: 100, compact: true, truncated: true, returned: 0 };
    const report = monitorReport([
      call(now, context), call(now, { ...context, failed: true }),
      call(now, { ...context, compact: false, returned: 3, truncated: false, ms: 30, fingerprint: "full" }),
      call(now, { tool: "storage_status", fingerprint: null, returned: 0, ms: 1 }),
    ], 24, now, true);
    expect(report.summary).toEqual({ calls: 4, queries: 3, contexts: 2, compact: 1, tokens: 200, truncated: 1,
      empty: 1, failed: 1, repeats: 1, p50: 10, p95: 30, same: 0, changed: 0, unknown: 1,
      detailed: 0, omittedFiles: 0, omittedWarnings: 0, omittedEvidence: 0, shortened: 0 });
    expect(report.tools[0]).toEqual({ tool: "project_context", calls: 3, failed: 1, repeats: 1, p50: 10, p95: 30 });
    expect(report.trend.at(-1)).toMatchObject({ calls: 4, queries: 3, failed: 1, repeats: 1, p95: 30, contexts: 2, tokens: 200 });
  });

  it("compares successive answers without exposing hashes or counting missing details as zero samples", () => {
    const context = {tool: "project_context", compact: true, resultDigest: "secret-a", omittedFiles: 1,
      omittedWarnings: 0, omittedEvidence: 3, shortened: 2};
    const report = monitorReport([call(start - 1, context), call(start, context),
      call(start + 1, {...context, resultDigest: "secret-b"}), call(start + 2, {tool:"project_context", compact:true}),
      call(start + 3, {...context,failed:true})], 1, now, true);
    expect(report.summary).toMatchObject({repeats:4,same:1,changed:1,unknown:2,detailed:2,
      omittedFiles:2,omittedWarnings:0,omittedEvidence:6,shortened:4});
    expect(report.recent.map(r=>r.comparison)).toEqual(["unknown","unknown","changed","same"]);
    expect(JSON.stringify(report)).not.toMatch(/secret-|resultDigest/);
  });

  it('weights matched budgets and keeps missing values separate from observed zeroes', () => {
    const sample = {source:'client' as const, sampledAt:now, windowTokens:5000, usedTokens:1000,
      remainingTokens:4000, originalLimit:3000, adjustedLimit:3000, requestedTokens:1000};
    const ctx = {tool:'project_context',compact:true,shortened:0,truncated:false,tokens:500,resultDigest:'same',sample};
    const report = monitorReport([
      call(start-1,ctx),call(start,ctx),call(start+1,{...ctx,failed:true}),call(start+2,{...ctx,tool:'project_search'}),
      call(start+3,{...ctx,tokens:null,truncated:null}),
      call(now-3,{...ctx,tokens:0,truncated:true,sample:{...sample,requestedTokens:2000}}),
      call(now-2,{tool:'project_context',tokens:200}),
      call(now-1,{...ctx,tokens:-1,projectId:'b'}),
      call(now,{...ctx,tokens:100,sample:{...sample,requestedTokens:0},projectId:'c',shortened:1}),
    ],1,now,true);
    expect(report.efficiency).toEqual({tokenSamples:4,budgetSamples:2,budgetUsed:500,budgetTotal:3000,cutSamples:4,cuts:1});
    expect(report.summary.tokens).toBe(800);
    expect(report.trend[0]).toMatchObject({first:0,complete:0,same:1,tokenSamples:1,tokens:500});
    expect(report.trend.at(-1)).toMatchObject({first:3,complete:1,same:0,tokenSamples:3,tokens:300});
  });

  it("bounds recent activity without discarding percentile samples", () => {
    const report = monitorReport(Array.from({ length: 100 }, (_, i) => call(start + i, { ms: 100 - i })), 168, now, true);
    expect(report.recent).toHaveLength(50);
    expect(report.recent[0]?.at).toBe(start + 99);
    expect(report.summary).toMatchObject({ calls: 100, p50: 50, p95: 95 });
    expect(report.trend.at(-1)?.p95).toBe(95);
  });

  it("preserves disabled status and zeroes on a clean installation", () => {
    const report = monitorReport([], 1, now, false);
    expect(report.enabled).toBe(false);
    expect(Object.values(report.summary).every(value => value === 0)).toBe(true);
    expect(report.tools).toEqual([]);
    expect(report.recent).toEqual([]);
    expect(Object.values(report.efficiency).every(value => value === 0)).toBe(true);
    expect(report.trend[0]).toEqual({ at: start, calls: 0, failed: 0, repeats: 0, p95: 0, queries: 0, contexts: 0, tokens: 0,
      first: 0, complete: 0, tokenSamples: 0, same: 0 });
  });
});
