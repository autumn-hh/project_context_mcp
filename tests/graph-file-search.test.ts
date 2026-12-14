import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it } from "vitest";
import { graphSearch } from "../src/code-intelligence/graph-service.js";

let db: Database.Database;
beforeEach(() => {
  db = new Database(":memory:");
  db.exec(`
    CREATE TABLE sources(path, kind, size_bytes, indexed_at);
    CREATE TABLE symbols(id, source_path, name, qualified_name, kind, signature, start_line, end_line);
    INSERT INTO sources(path) VALUES ('a/run.ts.bak'), ('src/run.ts'), ('src/run_test.ts');
  `);
  const insert = db.prepare("INSERT INTO symbols(id, source_path, name, qualified_name) VALUES (?, 'src/run.ts', ?, ?)");
  for (let id = 0; id < 25; id++) insert.run(id, id ? 'runner' + id : 'run', 'src/run.ts#' + id);
});
afterEach(() => { db.close(); });

it("keeps the exact symbol and reserves a file slot even with many symbol matches", () => {
  const { results } = graphSearch(db, "run", 2);
  expect(results).toMatchObject([{ nodeType: "symbol", label: "run" }, { nodeType: "file" }]);
});

it("ranks exact file names and Windows paths ahead of qualified symbol matches", () => {
  for (const query of ["run.ts", "src\\run.ts"]) {
    expect(graphSearch(db, query, 1).results).toMatchObject([{ nodeType: "file", path: "src/run.ts" }]);
  }
});

it("matches literal wildcard characters and handles empty searches", () => {
  expect(graphSearch(db, "_").results).toMatchObject([{ path: "src/run_test.ts" }]);
  expect(graphSearch(db, "%").results).toEqual([]);
  expect(graphSearch(db, "  ").results).toEqual([]);
});
