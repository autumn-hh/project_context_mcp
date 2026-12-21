import { detailSession } from '../src/monitor/details.js';
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { measureCall, trackContextFiles } from "../src/monitor/capture.js";
import { markStage, recordLiveScan, recordOpenedProject, recordRetrieval } from "../src/monitor/trace.js";
import { historyBoost } from '../src/monitor/history.js';
import { monitorReport } from "../src/monitor/report.js";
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

it('counts delivered live hits per successful call, including empty and mixed scans', async () => {
  vi.stubEnv('PROJECT_CONTEXT_HOME', root);
  vi.stubEnv('PROJECT_CONTEXT_MONITOR', '1');
  const send = (tool:string, result:unknown, failed = false) => measureCall(tool,{},()=>{
    recordLiveScan();
    return {structuredContent:{result}, isError:failed};
  });
  try {
    await send('project_search', []);
    await send('project_search_enhanced', {hits:[{status:'partial'}]});
    await send('project_find_files', {files:[{path:'private.ts'}]});
    await send('project_context', {files:[{partial:true}],budget:{truncated:false,shortened:0}});
    await send('project_context', {files:[{path:'indexed.ts'}]});
    await send('project_context', {relevant:[]});
    await send('project_search', [], true);
    await measureCall('project_search',{},()=>({structuredContent:{result:[]}}));
    const report = monitorReport(readCalls(root,0),1,Date.now(),true);
    expect(report.diagnostics.liveFallback).toEqual({calls:6,hits:3,hitRate:0.5});
    expect(report.quality.complete).toBe(0);
    expect(JSON.stringify(report)).not.toContain('private.ts');
  } finally { vi.unstubAllEnvs(); }
});

it('attributes failed opens only after the project is identified', async () => {
  vi.stubEnv('PROJECT_CONTEXT_HOME', root);
  vi.stubEnv('PROJECT_CONTEXT_MONITOR', '1');
  const projectId = 'prj_' + 'b'.repeat(32);
  try {
    await measureCall('project_open', {}, () => { recordOpenedProject(projectId); return {isError:true}; });
    await measureCall('project_open', {}, () => ({isError:true}));
    expect(readCalls(root,0)).toEqual(expect.arrayContaining([
      expect.objectContaining({failed:true,projectId}), expect.objectContaining({failed:true,projectId:null}),
    ]));
  } finally { vi.unstubAllEnvs(); }
});

it('scores logical rankings and follow-up searches without exporting identifiers', async () => {
  vi.stubEnv('PROJECT_CONTEXT_HOME', root);
  vi.stubEnv('PROJECT_CONTEXT_MONITOR', '1');
  const projectId = 'prj_' + 'a'.repeat(32);
  const args = {projectId, taskId:'task_' + 'c'.repeat(32), task:'private question'};
  const send = (tool:string, result:unknown) => measureCall(tool,args,()=>({structuredContent:{result}}));
  try {
    await send('project_context',trackContextFiles({projects:[projectId], files:[], reuse:{order:[1]},
      evidence:[{id:'mem_private'}], budget:{usedTokens:92}}, [{path:'src/private.ts'}]));
    await send('project_search',[{kind:'chunk',source:'extra.ts'},{kind:'memory',source:'new.ts'}]);
    await send('task_complete',{id:args.taskId,status:'completed',checkpoint:{changedFiles:['./src\\private.ts','extra.ts','new.ts']}});
    const rows = readCalls(root,0);
    const report = monitorReport(rows,1,Date.now(),true);
    expect(report.diagnostics.feedback).toMatchObject({tasks:1,changed:3,firstHits:1,laterHits:1,misses:1,memories:1,tokens:92});
    expect(JSON.stringify(rows)).not.toMatch(/private|extra\.ts|new\.ts/);
    expect(JSON.stringify(report)).not.toContain(rows[0]!.trace!.feedback!.files[0]!);
    for (const [i, changedFiles] of [['../invalid'],['valid.ts'],['*.ts']].entries()) {
      args.taskId = 'task_' + String(i).repeat(32);
      await send('project_context',{projects:i===1?[projectId,'second']:[projectId],files:[]});
      await send('task_complete',{id:args.taskId,status:'completed',checkpoint:{changedFiles}});
    }
    expect(monitorReport(readCalls(root,0),1,Date.now(),true).diagnostics.feedback.excluded).toBe(3);
  } finally { vi.unstubAllEnvs(); }
});

it('captures only opted-in single-project assemblies and keeps content out of reports', async () => {
  vi.stubEnv('PROJECT_CONTEXT_HOME',root);
  vi.stubEnv('PROJECT_CONTEXT_MONITOR','1');
  const projectId = 'prj_'+'a'.repeat(32);
  const snapshot = vi.fn();
  recordCall(root,event(Date.now()),snapshot);
  expect(snapshot).not.toHaveBeenCalled();
  const args = {projectId,task:'sample question',format:'compact'};
  const result = {files:[{path:'demo.ts',excerpt:'Bearer examplevalue'}],budget:{usedTokens:100},warnings:[]};
  const output = {structuredContent:{result}};
  try {
    detailSession(root,projectId,true);
    const retrieval = {initialFiles:0, addedFiles:3, scopeRejected:2, scopeRecovered:1, selectedMemories:1};
    await measureCall('project_context',args,()=>{ recordRetrieval(retrieval); return output; });
    await measureCall('project_context',{...args,relatedProjectIds:['another']},()=>output);
    await measureCall('project_context',args,()=>({...output,isError:true}));
    const rows = readCalls(root,0);
    const report = monitorReport(rows,1,Date.now(),true);
    expect(JSON.stringify(report)).not.toContain('sample question');
    const ids = report.recent.map(r=>r.detailId).filter(Boolean);
    expect(ids).toHaveLength(1);
    const detail = detailSession(root,projectId,undefined,ids[0]).detail;
    expect(detail.masked).toBe(true);
    expect(detail.snapshot.request.task).toBe(args.task);
    expect(detail.snapshot.retrieval).toEqual(retrieval);
    expect(detail.snapshot.result).not.toHaveProperty('retrieval');
    expect(JSON.stringify(rows)).not.toContain('scopeRecovered');
    expect(JSON.stringify(detail)).not.toContain('examplevalue');
    detailSession(root,'other',true);
    expect(detailSession(root,'other',undefined,ids[0]).detail).toBeNull();
    detailSession(root,projectId,false);
    detailSession(root,projectId,true);
    expect(detailSession(root,projectId,undefined,ids[0]).detail).toBeNull();
  } finally { vi.unstubAllEnvs(); }
});

it('limits detail count, payload size and lifetime independently of metrics', () => {
  const expires = detailSession(root,'one',true).expires!;
  for (let i=0;i<31;i++) recordCall(root,event(Date.now()),()=>i===30 ? 'x'.repeat(262145) : i);
  const rows = readCalls(root,0);
  expect(rows).toHaveLength(31);
  const details = rows.map(row=>detailSession(root,'one',undefined,row.detailId).detail);
  expect(details.filter(Boolean)).toHaveLength(30);
  expect(details).toContainEqual({oversize:true});
  const clock = vi.spyOn(Date,'now').mockReturnValue(expires);
  try { expect(detailSession(root,'one')).toEqual({expires:null,detail:null}); }
  finally { clock.mockRestore(); }
  const db = new Database(join(root,'mcp-calls.sqlite'));
  try { expect(db.prepare('SELECT count(*) FROM context_details').pluck().get()).toBe(0); }
  finally { db.close(); }
});

it("isolates concurrent stages and hashes task links separately from query fingerprints", async () => {
  vi.stubEnv("PROJECT_CONTEXT_HOME", root);
  vi.stubEnv("PROJECT_CONTEXT_MONITOR", "1");
  const input = {projectId: "prj_" + "a".repeat(32), taskId: "task_" + "b".repeat(32), query: "private-query"};
  const tool = "project_search";
  try {
    const first = measureCall(tool, input, async () => {
      markStage("app");
      await Promise.resolve();
      markStage("search");
      return {structuredContent: {result: []}};
    });
    const second = measureCall(tool, {...input, taskId: "task_" + "c".repeat(32)}, () => {
      markStage("ready");
      throw new Error("private-error");
    });
    await expect(second).rejects.toThrow("private-error");
    await first;
    await measureCall(tool, input, () => ({}));
    vi.stubEnv("PROJECT_CONTEXT_MONITOR", "0");
    await measureCall(tool, input, () => markStage("pack"));
    const rows = readCalls(root, 0);
    expect(rows).toHaveLength(3);
    const failed = rows.find(r => r.failed)!;
    const ok = rows.find(r => r.resultDigest)!;
    expect(failed.trace?.stages).toEqual({ready: expect.any(Number)});
    expect(ok.trace?.stages).toEqual({app: expect.any(Number), search: expect.any(Number)});
    expect(ok.trace?.taskHash).toMatch(/^[a-f0-9]{64}$/);
    expect(failed.trace?.taskHash).not.toBe(ok.trace?.taskHash);
    expect(rows.at(-1)?.trace).toEqual({taskHash: ok.trace?.taskHash});
    expect(new Set(rows.map(r => r.fingerprint)).size).toBe(1);
    expect(JSON.stringify(rows)).not.toMatch(/private-|task_/);
  } finally { vi.unstubAllEnvs(); }
});

it("compares logical rankings across snapshots without persisting reuse handles", async () => {
  vi.stubEnv("PROJECT_CONTEXT_HOME", root);
  vi.stubEnv("PROJECT_CONTEXT_MONITOR", "1");
  const files = [{path:"a"},{path:"b"}];
  const capture = async (result: object, reuse?: string) => {
    await measureCall("project_context", {task:"same",reuse}, () => ({structuredContent:{result}}));
    return readCalls(root,0).at(-1)!;
  };
  try {
    const full = await capture({files});
    const start = await capture(trackContextFiles({files,budget:{usedTokens:111},reuse:{id:"private-1"}},files,100),"start");
    const repeat = await capture(trackContextFiles({files:[],budget:{usedTokens:70},reuse:{id:"private-2",order:[1,2]}},files,100),"private-1");
    const changed = await capture(trackContextFiles({files:[],reuse:{id:"private-3",order:[2,1]}},[...files].reverse()),"private-2");
    expect(full.resultDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(start.resultDigest).toBe(full.resultDigest);
    expect(repeat.resultDigest).toBe(full.resultDigest);
    expect(changed.resultDigest).not.toBe(full.resultDigest);
    const rows = readCalls(root,0);
    expect(rows.map(r => r.returned)).toEqual([2,2,2,2]);
    expect(new Set(rows.map(r => r.fingerprint)).size).toBe(1);
    expect(JSON.stringify(rows)).not.toContain("private-");
    expect(monitorReport(rows,1,Date.now(),true).diagnostics.reuse).toEqual({samples:2, requests:1, hits:1, files:2, savedTokens:19});
  } finally { vi.unstubAllEnvs(); }
});

it("records manual, automatic, history and default budgets even without a session sample", async () => {
  vi.stubEnv("PROJECT_CONTEXT_HOME", root);
  vi.stubEnv("PROJECT_CONTEXT_MONITOR", "1");
  try {
    for (const source of ["manual", "automatic", "history", "priority", "default"]) {
      const args = source === "manual" ? {budgetTokens: 1200} : {};
      const budget = {requestedTokens: 1200, automatic: source === "automatic" || source === "history",
        priorityBoost: source === "priority" ? 1000 : 0,
        historyBoost: source === "history" || source === "priority" ? 500 : 0};
      await measureCall("project_context", args, () => ({structuredContent: {result: {files: [], budget}}}));
      expect(readCalls(root, 0).at(-1)?.trace).toEqual({budgetSource: source, requestedTokens: 1200});
    }
  } finally { vi.unstubAllEnvs(); }
});

it("whitelists stored trace fields and tolerates corrupt traces", () => {
  const trace = {stages: {search: 3}, threadId: "private-id"};
  recordCall(root, {...event(Date.now()), trace});
  const db = new Database(join(root, "mcp-calls.sqlite"));
  try {
    expect(JSON.parse(db.prepare("SELECT traceJson FROM calls").pluck().get() as string)).toEqual({stages: {search: 3}});
    for (const value of ["{", JSON.stringify({stages: {secret: 1}}), JSON.stringify({taskHash: "private"})]) {
      db.prepare("UPDATE calls SET traceJson = ?").run(value);
      expect(readCalls(root, 0)[0]?.trace).toBeUndefined();
    }
  } finally { db.close(); }
});

it('boosts only repeated omissions on different automatic requests with sufficient headroom',async()=>{
  vi.stubEnv('PROJECT_CONTEXT_HOME',root);
  vi.stubEnv('PROJECT_CONTEXT_MONITOR','1');
  const projectId = 'prj_'+'a'.repeat(32);
  const boost = () => historyBoost(root,projectId,'debug');
  const capture = (task:string,remainingTokens=8000,automatic=true,omissions=3) =>
    measureCall('project_context',{projectId,task},()=>({structuredContent:{result:{
      intent:'debug',projects:[projectId],files:[],budget:{automatic,omitted:{evidence:omissions},requestedTokens:6000,
        session:{source:'codex',sampledAt:Date.now(),windowTokens:10000,usedTokens:10000-remainingTokens,
          remainingTokens,originalLimit:6000,adjustedLimit:6000}},
    }}}));
  try {
    expect(boost()).toBe(0);
    await capture('one'); await capture('one'); await capture('two');
    await capture('low',3000); await capture('manual',8000,false);
    expect(boost()).toBe(0);
    await capture('three');
    expect(boost()).toBe(500);
    expect(historyBoost(root,projectId,'modify')).toBe(0);
    expect(historyBoost(root,'other','debug')).toBe(0);
    vi.stubEnv('PROJECT_CONTEXT_MONITOR','0');
    expect(boost()).toBe(0);
    vi.stubEnv('PROJECT_CONTEXT_MONITOR','1');
    await capture('three',8000,true,0);
    expect(boost()).toBe(0);
    for (const name of ['a','b','c','d','e']) await capture(name);
    expect(boost()).toBe(1000);
    await capture('e',8000,true,0);
    expect(boost()).toBe(500);
  } finally { vi.unstubAllEnvs(); }
});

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

it("retains only whitelisted session counters and never reuses a previous compact snapshot", async () => {
  vi.stubEnv("PROJECT_CONTEXT_HOME", root);
  vi.stubEnv("PROJECT_CONTEXT_MONITOR", "1");
  try {
    const sample = {source:"client", sampledAt:Date.now(), windowTokens:10000, usedTokens:9000,
      remainingTokens:1000, originalLimit:6000, adjustedLimit:1500};
    const capture = (session?: unknown) => measureCall("project_context", {}, () => ({structuredContent: {result: {
      files: [], budget: {session, requestedTokens:1000, usedTokens:700},
    }}}));
    await capture({...sample, threadId:"private-id"});
    expect(readCalls(root, 0)[0]?.trace).toEqual({budgetSource:"session", requestedTokens:1000});
    const report = () => monitorReport(readCalls(root, 0), 1, Date.now(), true);
    expect(report().session).toMatchObject({...sample, requestedTokens:1000, tokens:700});
    const db = new Database(join(root, "mcp-calls.sqlite"));
    try {
      expect(db.prepare("SELECT windowJson FROM calls").pluck().get()).not.toContain("private-id");
      db.exec("UPDATE calls SET windowJson = '{'");
      expect(report().session).toBeNull();
    } finally { db.close(); }
    await capture(sample);
    await capture();
    expect(report().session).toBeNull();
    expect(report().summary.compact).toBe(3);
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
