import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hasCodeVectors, prepareCodeVectors, searchCodeVectors } from "../src/search/code-vectors.js";
import { openDatabase, type SqliteDatabase } from "../src/storage/database.js";
import { migrateProject } from "../src/storage/schema.js";

describe("indexed code vector cache", () => {
  let db: SqliteDatabase;
  beforeEach(() => {
    db = openDatabase(":memory:");
    migrateProject(db);
    db.exec("INSERT INTO sources VALUES ('s','api.ts','code','',1,1,''),('d','notes.md','document','',1,1,'')");
  });
  afterEach(() => db.close());
  function add(id: string, text: string, source = "s") {
    db.prepare("INSERT INTO chunks SELECT ?,id,path,?,4,4 FROM sources WHERE id=?").run(id, text, source);
  }
  const embed = async (texts: string[]) => texts.map(text => text === "pay()" ? [1, 0] : [0.6, 0.8]);
  const search = () => searchCodeVectors(db, "v1", [1, 0], 5);

  it("encodes only code, deduplicates identical text and reuses content across reindexing", async () => {
    const provider = vi.fn(embed);
    add("x", "pay()"); add("y", "pay()"); add("z", "refund()");
    add("skip", "document", "d"); add("blank", "  ");
    expect(hasCodeVectors(db, "v1")).toBe(false);
    const first = await prepareCodeVectors(db, "v1", 2, provider);
    expect(provider.mock.calls[0]![0].sort()).toEqual(["pay()", "refund()"]);
    expect(search()).toEqual([]);
    first.commit();
    expect(hasCodeVectors(db, "v1")).toBe(true);
    expect(search().map(hit => hit.id)).toEqual(["x", "y", "z"]);
    expect(searchCodeVectors(db, "v1", [0, 1], 1)[0]).toMatchObject({id: "z", source: "api.ts", startLine: 4});
    db.exec("DELETE FROM chunks WHERE source_id='s'");
    expect(hasCodeVectors(db, "v1")).toBe(false);
    add("moved", "pay()"); add("changed", "cancel()");
    const next = await prepareCodeVectors(db, "v1", 2, provider);
    expect(next).toMatchObject({ indexed: 2, reused: 1 });
    expect(provider).toHaveBeenLastCalledWith(["cancel()"]);
    next.commit();
    expect(search().map(hit => hit.id)).toEqual(["moved", "changed"]);
    expect(db.prepare("SELECT count(*) FROM code_embeddings").pluck().get()).toBe(2);
    expect(await prepareCodeVectors(db, "v1", 2, provider)).toMatchObject({ reused: 2 });
    expect(provider).toHaveBeenCalledTimes(2);
  });

  it("rejects stale writes, ignores stale reads and rolls back failed model switches", async () => {
    add("a", "pay()");
    (await prepareCodeVectors(db, "v1", 2, embed)).commit();
    const change = await prepareCodeVectors(db, "v2", 2, embed);
    expect(change.reused).toBe(0);
    expect(() => db.transaction(() => { change.commit(); throw new Error("rollback"); })()).toThrow("rollback");
    expect(search()).toHaveLength(1);
    expect(hasCodeVectors(db, "v2")).toBe(false);
    db.exec("UPDATE chunks SET content='different'");
    expect(search()).toEqual([]);
    expect(() => change.commit()).toThrow(/changed/);
    (await prepareCodeVectors(db, "v2", 2, embed)).commit();
    expect(search()).toEqual([]);
    expect(hasCodeVectors(db, "v2")).toBe(true);
  });

  it("bounds batches and keeps the previous vectors on malformed provider responses", async () => {
    for (let i = 0; i < 33; i++) add(String(i), String(i));
    const provider = vi.fn(embed);
    (await prepareCodeVectors(db, "v1", 2, provider)).commit();
    expect(provider.mock.calls.map(([texts]) => texts.length)).toEqual([32, 1]);
    await expect(prepareCodeVectors(db, "v2", 2, async () => [])).rejects.toThrow(/batch/);
    await expect(prepareCodeVectors(db, "v2", 2, async texts => texts.map(() => [0, 0]))).rejects.toThrow(/vector/);
    expect(search()).toHaveLength(5);
    add("oversize", "a".repeat(64001));
    await expect(prepareCodeVectors(db, "v2", 2, provider)).rejects.toThrow(/64000/);
  });
});
