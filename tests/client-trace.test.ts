import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { indexProject } from "../src/indexing/indexer.js";
import { clientTrace } from "../src/search/client-trace.js";
import { openDatabase, type SqliteDatabase } from "../src/storage/database.js";
import { migrateProject } from "../src/storage/schema.js";

describe("frontend API traversal", () => {
  let rootPath: string;
  let db: SqliteDatabase;
  beforeEach(async () => {
    rootPath = await mkdtemp(join(tmpdir(), "client-trace-"));
    await mkdir(join(rootPath, "src"));
    db = openDatabase(":memory:");
    migrateProject(db);
  });
  afterEach(async () => {
    db.close();
    await rm(rootPath, { recursive: true, force: true });
  });
  const refresh = () => indexProject(db, { id: "fixture", name: "fixture", rootPath, remoteUrl: null,
    createdAt: "", updatedAt: "", lastOpenedAt: "", archivedAt: null });

  it.each(["./api", "@/api"])("follows only called exports via %s and drops deleted targets", async path => {
    await writeFile(join(rootPath, "src/page.vue"), ["<template>Orders</template>", "<script setup>",
      "import { load as search, save } from '" + path + "'", "search(filters)", "</script>"].join("\n"));
    await writeFile(join(rootPath, "src/api.ts"), ["export const load = params => request({",
      "  method: 'post', url: '/orders/search', params", "})", "export function save() { return axios.put('/orders') }"].join("\n"));
    await refresh();
    expect(clientTrace(db, "src/page.vue", 1)).toEqual([{ source: "src/api.ts", line: 1, method: "POST",
      path: "/orders/search", reason: expect.stringContaining("src/page.vue#L4") }]);
    await rm(join(rootPath, "src/api.ts"));
    await refresh();
    expect(clientTrace(db, "src/page.vue", 1)).toEqual([]);
  });

  it("requires a namespace binding even for a globally unique name", async () => {
    await writeFile(join(rootPath, "src/page.ts"), "import * as backend from './api'; backend.load(); save();");
    await writeFile(join(rootPath, "src/api.ts"), ["export function load() { return axios.get('/orders') }",
      "export function save() { return axios.put('/orders') }"].join("\n"));
    await refresh();
    expect(clientTrace(db, "src/page.ts", 1)).toMatchObject([{ path: "/orders", method: "GET", line: 1 }]);
  });

  it("respects the matched function and literal method", async () => {
    await writeFile(join(rootPath, "src/api.ts"), ["export function load() { return axios.get('/orders?x=1') }",
      "export const edit = () => fetch('/orders', { method: 'patch' })"].join("\n"));
    await refresh();
    expect(clientTrace(db, "src/api.ts", 1)).toMatchObject([{ path: "/orders", method: "GET", line: 1 }]);
    expect(clientTrace(db, "src/api.ts", 2)).toMatchObject([{ path: "/orders", method: "PATCH", line: 2 }]);
  });

  it("ignores dynamic, ambiguous, commented and external requests", async () => {
    await writeFile(join(rootPath, "src/api.ts"), ["// fetch('/orders')", "request({url:'/orders', method})",
      "fetch('/orders', options)", "axios.post('//example.org/orders')", "request({url:'/orders', ...config})",
      "axios.get('/orders/' + id)", "fetch(`/orders/$\{id}`)"].join("\n"));
    await refresh();
    expect(clientTrace(db, "src/api.ts", 1)).toEqual([]);
  });
});
