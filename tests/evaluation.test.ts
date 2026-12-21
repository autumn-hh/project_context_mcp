import { describe, expect, it } from "vitest";
import { DEFAULT_THRESHOLDS, passesRetrieval, passesThresholds, runEvaluation } from "../src/evaluation/evaluator.js";
import { summarizeFiles } from "../src/evaluation/file-suite.js";

describe("quality evaluation", () => {
  it("evaluates deterministic retrieval, context, candidate, and performance scenarios", async () => {
    const report = await runEvaluation(5);
    expect(report.schemaVersion).toBe(1);
    expect(report.quality.search.cases).toBeGreaterThanOrEqual(9);
    expect(report.quality.search.recallAt5).toBe(1);
    expect(report.quality.search.mrr).toBeGreaterThanOrEqual(0.8);
    expect(report.quality.context.requiredRecall).toBe(1);
    expect(report.quality.context.budgetRespected).toBe(true);
    expect(report.quality.candidates.expected).toBe(2);
    expect(report.quality.candidates.recall).toBe(1);
    expect(report.performance.files).toBeGreaterThanOrEqual(40);
    expect(report.performance.queryLatencyMs.p95).toBeGreaterThanOrEqual(0);
    expect(report.passed).toBe(true);
    const { files, scopes } = report;
    expect(files.cases).toBeGreaterThanOrEqual(170);
    expect(new Set(files.results.map(row => row.query)).size).toBe(files.cases);
    const development = new Set(files.results.filter(r => r.split === "development").map(r => r.expected));
    expect(files.results.filter(r => r.split === "holdout").every(r => !development.has(r.expected))).toBe(true);
    expect(scopes.cases).toBeGreaterThanOrEqual(14);
    expect(scopes.results.filter(row => row.expected === null).length).toBeGreaterThanOrEqual(6);
    expect(passesRetrieval(files, { ...scopes, passed: scopes.cases - 1 }, DEFAULT_THRESHOLDS)).toBe(false);
    expect(passesRetrieval({ ...files, groups: {} }, scopes, DEFAULT_THRESHOLDS)).toBe(false);
    expect(passesRetrieval({ ...files, splits: {} }, scopes, DEFAULT_THRESHOLDS)).toBe(false);
    expect(passesRetrieval({ ...files, recallAt5: 0.999 }, scopes, DEFAULT_THRESHOLDS)).toBe(false);
  });

  it("counts misses as zero and distinguishes ranks five and six", () => {
    const scores = summarizeFiles([1, 5, 6, null].map(rank => ({ rank })));
    expect(scores.top1).toBe(0.25);
    expect(scores.recallAt5).toBe(0.5);
    expect(scores.mrrAt10).toBeCloseTo((1 + 1/5 + 1/6) / 4);
  });

  it("enforces all quality thresholds", () => {
    const quality = {
      search: { cases: 1, recallAt1: 1, recallAt5: 1, mrr: 1, results: [] },
      context: { requiredRecall: 1, selectedMemoryPrecision: 1, budgetRespected: true },
      candidates: { expected: 1, generated: 1, precision: 1, recall: 1, typeAccuracy: 1 },
    };
    expect(passesThresholds(quality, DEFAULT_THRESHOLDS)).toBe(true);
    expect(passesThresholds(
      { ...quality, search: { ...quality.search, recallAt5: 0 } },
      DEFAULT_THRESHOLDS,
    )).toBe(false);
  });
});
