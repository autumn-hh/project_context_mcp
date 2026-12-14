import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { indexProject } from "../src/indexing/indexer.js";
import { proposeMemoryKnowledge, reviewMemoryKnowledge } from "../src/memory/knowledge-service.js";
import { remember } from "../src/memory/memory-service.js";
import { projectTerms } from "../src/search/project-terms.js";
import { openDatabase, type SqliteDatabase } from "../src/storage/database.js";
import { migrateProject } from "../src/storage/schema.js";

describe("project business hints", () => {
  let rootPath: string;
  let db: SqliteDatabase;
  beforeEach(async () => {
    rootPath = await mkdtemp(join(tmpdir(), "business-hints-"));
    db = openDatabase(":memory:");
    migrateProject(db);
  });
  afterEach(async () => {
    db.close();
    await rm(rootPath, { recursive: true, force: true });
  });
  const refresh = () => indexProject(db, { id: "fixture", name: "fixture", rootPath, remoteUrl: null,
    createdAt: "", updatedAt: "", lastOpenedAt: "", archivedAt: null });

  it("tracks Vue model changes and deletions without crossing unrelated fields", async () => {
    const path = join(rootPath, "orders.vue");
    const form = (field: string) => ["<template>", '<el-form-item label="支付时间">',
      '<input v-model="filters.' + field + '" />', '</el-form-item>',
      '<el-form-item label="单号"><input v-model="filters.no" /></el-form-item>', '</template>'].join("\n");
    await writeFile(path, form("settledOn"));
    await refresh();
    expect(projectTerms(db, "订单支付时间筛选")).toEqual([{ term: "支付时间", identifier: "settledOn", source: "orders.vue", line: 2 }]);
    await writeFile(path, form("newTimestamp"));
    await refresh();
    expect(projectTerms(db, "支付时间").map(h => h.identifier)).toEqual(["newTimestamp"]);
    await rm(path);
    await refresh();
    expect(projectTerms(db, "支付时间")).toEqual([]);
  });

  it("ignores dynamic labels and ambiguous groups", async () => {
    await writeFile(join(rootPath, "form.vue"), [
      '<el-form-item :label="发票号码"><input v-model="form.code" /></el-form-item>',
      '<el-form-item label="发票号码"></el-form-item>',
      '<el-form-item label="开票日期"><input v-model="form.date" /></el-form-item>',
      '<el-form-item label="发票号码"><input v-model="form.one" /><input v-model="form.two" /></el-form-item>',
    ].join("\n"));
    await refresh();
    expect(projectTerms(db, "发票号码")).toEqual([]);
  });

  it("reads anchored field comments and ignores prose", async () => {
    await writeFile(join(rootPath, "dto.ts"), "interface Row {\n  receivedOn?: string; // 到账时间\n}\n// other 到账时间");
    await writeFile(join(rootPath, "Row.java"), "private Date postedAt; // 到账时间");
    await writeFile(join(rootPath, "schema.sql"), "posted_at DATETIME COMMENT '到账时间',");
    await refresh();
    expect(projectTerms(db, "到账时间").map(h => h.identifier).sort()).toEqual(["postedAt", "posted_at", "receivedOn"]);
    expect(projectTerms(db, "到账时间.ts")).toEqual([]);
  });

  it("requires accepted unscoped knowledge before reusing an alias", () => {
    const content = "SettlementView 对应结算页面";
    const memory = remember(db, { title: "映射", type: "fact", content, sourceKind: "user" });
    const proposal = proposeMemoryKnowledge(db, memory.id, { entities: [{ key: "view", name: "SettlementView",
      type: "module", aliases: ["结算页面"], evidence: content }], relations: [] });
    expect(projectTerms(db, "修改结算页面")).toEqual([]);
    reviewMemoryKnowledge(db, { id: proposal.id, action: "accept", expectedVersion: proposal.version });
    expect(projectTerms(db, "修改结算页面")).toEqual([{ term: "结算页面", identifier: "SettlementView", source: "memory:" + memory.id, line: null }]);
  });
});
