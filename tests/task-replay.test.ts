import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { replayTasks } from "../src/evaluation/task-replay.js";

describe("offline file replay", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE tasks(id INTEGER PRIMARY KEY, goal, status, checkpoint_json, completed_at); CREATE TABLE sources(path TEXT UNIQUE); INSERT INTO sources VALUES ('src/a'), ('src/b'), ('src/c')");
  const insert = db.prepare("INSERT INTO tasks(goal,status,checkpoint_json,completed_at) VALUES(?,?,?,?)");
  function add(goal: string, changedFiles: unknown, at = 1, status = "completed") {
    insert.run(goal, status, JSON.stringify({ changedFiles, summary: "private summary" }), at);
  }
  afterEach(() => { db.exec("DELETE FROM tasks"); });

  it("sends only goals and distinguishes file recall from task hit rate", () => {
    add("first", ["./src/a", "src\\a", "src/b", "gone"]);
    add("second", ["src/c"], 2);
    add("unfinished", ["src/b"], 3, "in_progress");
    const retrieve = vi.fn((goal: string) => ({ files: (goal === "first"
      ? ["x", "src/a", "src/a", "y", "z", "src/b"] : [...Array(10).fill("x"), "src/c"]).map(path => ({ path })) }));
    const report = replayTasks(db, 2, retrieve);
    expect(retrieve.mock.calls).toEqual([["second"], ["first"]]);
    expect(report).toMatchObject({ scanned: 2, cases: 2, unindexed: 1, indexedChangedFiles: 3,
      recallAt5: 1 / 3, recallAt10: 2 / 3, top1: 0, hitRateAt10: .5, mrrAt10: .25 });
    expect(report.meanEstimatedResultTokens).toBeGreaterThan(0);
    expect(JSON.stringify(report)).not.toMatch(/first|second|private|src\//);
  });

  it("reports missing labels separately and never treats an empty sample as zero recall", () => {
    add("old", ["src/a"], 0);
    add("gone", ["missing"]);
    add("bad", ["../outside"]);
    add("empty", []);
    add("wrong type", "[bad");
    insert.run("broken", "completed", "{", 3);
    const retrieve = vi.fn(() => ({ files: [] }));
    expect(replayTasks(db, 5, retrieve)).toMatchObject({ cases: 0, scanned: 5, excluded: { invalid: 4, noIndexedFiles: 1 },
      recallAt10: null, mrrAt10: null, meanEstimatedResultTokens: null });
    expect(retrieve).not.toHaveBeenCalled();
    for (const invalid of [0, 1.5, 1001]) expect(() => replayTasks(db, invalid, retrieve)).toThrow(/limit/);
  });
});
