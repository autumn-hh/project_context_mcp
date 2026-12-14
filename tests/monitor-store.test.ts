import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { measureCall } from "../src/monitor/capture.js";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readCalls, recordCall, type CallEvent } from "../src/monitor/store.js";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "monitor-store-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function event(at: number): CallEvent {
  return { at, tool: "project_context", projectId: "one", ms: 5.1, failed: false,
    fingerprint: "digest", compact: true, tokens: 80, truncated: false, returned: 1,
    resultDigest: null, omittedFiles: null, omittedWarnings: null, omittedEvidence: null, shortened: null };
}

it("reads legacy rows before and after upgrading and hashes only stable result content", async () => {
  const db = new Database(join(root, "mcp-calls.sqlite"));
  db.exec(`CREATE TABLE calls (id INTEGER PRIMARY KEY, at INTEGER, tool TEXT, projectId TEXT, ms REAL,
    failed INTEGER, fingerprint TEXT, compact INTEGER, tokens INTEGER, truncated INTEGER, returned INTEGER)`);
  db.prepare("INSERT INTO calls (at, tool, ms, failed) VALUES (?, 'project_context', 1, 0)").run(Date.now() - 100);
  db.close();
  expect(readCalls(root, 0)).toHaveLength(1);
  vi.stubEnv("PROJECT_CONTEXT_HOME", root);
  vi.stubEnv("PROJECT_CONTEXT_MONITOR", "1");
  try {
    for (const [calls, line] of [1, 1, 2].entries()) {
      await measureCall("project_context", {task: "private-query"}, () => ({structuredContent: {result: {
        files: [{path: "private-path", line}], metrics: {calls, elapsedMs: calls},
        budget: {usedTokens: 500 + calls, omitted: {files: 1, warnings: 0, evidence: 3}, shortened: 2},
      }}}));
    }
    const rows = readCalls(root, 0);
    expect(rows).toHaveLength(4);
    expect(rows[0]?.resultDigest).toBeNull();
    expect(rows[1]).toMatchObject({omittedFiles: 1, omittedWarnings: 0, omittedEvidence: 3, shortened: 2});
    expect(rows[1]?.resultDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(rows[2]?.resultDigest).toBe(rows[1]?.resultDigest);
    expect(rows[3]?.resultDigest).not.toBe(rows[1]?.resultDigest);
    expect(JSON.stringify(rows)).not.toMatch(/private-query|private-path/);
  } finally { vi.unstubAllEnvs(); }
});

it("filters by project and inclusive timestamp while preserving nulls and booleans", () => {
  const now = Date.now();
  expect(readCalls(root, 0)).toEqual([]);
  new Database(join(root, "mcp-calls.sqlite")).close();
  expect(readCalls(root, 0)).toEqual([]);
  const first = event(now - 50);
  const last = { ...event(now), tool: "storage_status", projectId: null, failed: true,
    fingerprint: null, compact: null, tokens: null, truncated: null, returned: null };
  recordCall(root, last);
  recordCall(root, first);
  expect(readCalls(root, 0)).toEqual([first, last]);
  expect(readCalls(root, now)).toEqual([last]);
  expect(readCalls(root, 0, "one")).toEqual([first]);
  expect(readCalls(root, 0, "other")).toEqual([]);
});

it("expires stale samples and bounds storage across writers even with timestamp ties", () => {
  const now = Date.now();
  recordCall(root, event(now - 8 * 86400000));
  const db = new Database(join(root, "mcp-calls.sqlite"));
  try {
    expect(db.prepare("SELECT count(*) FROM calls").pluck().get()).toBe(0);
    db.prepare(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<10000)
      INSERT INTO calls(at,tool,ms,failed) SELECT ?, 'storage_status', i, 0 FROM seq`).run(now);
    recordCall(root, event(now));
    const rows = readCalls(root, 0);
    expect(rows).toHaveLength(10000);
    expect(rows[0]?.ms).toBe(2);
    expect(rows.at(-1)).toEqual(event(now));
  } finally { db.close(); }
});

it("skips unwritable storage or a busy writer and recovers on the next sample", () => {
  const file = join(root, "file");
  writeFileSync(file, "");
  const sample = event(Date.now());
  expect(() => recordCall(file, sample)).not.toThrow();
  recordCall(root, sample);
  const db = new Database(join(root, "mcp-calls.sqlite"));
  try {
    db.exec("BEGIN IMMEDIATE");
    recordCall(root, sample);
    expect(readCalls(root, 0)).toEqual([sample]);
  } finally { db.close(); }
  recordCall(root, sample);
  expect(readCalls(root, 0)).toHaveLength(2);
});
