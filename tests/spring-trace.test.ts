import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { indexProject } from "../src/indexing/indexer.js";
import { springTrace } from "../src/search/spring-trace.js";
import { openDatabase, type SqliteDatabase } from "../src/storage/database.js";
import { migrateProject } from "../src/storage/schema.js";

describe("Spring route evidence", () => {
  let rootPath: string;
  let db: SqliteDatabase;
  beforeEach(async () => {
    rootPath = await mkdtemp(join(tmpdir(), "spring-trace-"));
    db = openDatabase(":memory:");
    migrateProject(db);
  });
  afterEach(async () => {
    db.close();
    await rm(rootPath, { recursive: true, force: true });
  });
  const refresh = () => indexProject(db, { id: "fixture", name: "fixture", rootPath, remoteUrl: null,
    createdAt: "", updatedAt: "", lastOpenedAt: "", archivedAt: null });
  const put = (name: string, code: string) => writeFile(join(rootPath, name), code);

  it("traces typed calls, arguments and exact MyBatis namespace and statement", async () => {
    await put("Api.java", '@RequestMapping("/orders")\nclass Api { OrderService service;\n@PostMapping(path = "/list")\nvoid list(@RequestBody Filter q){service.fetch(q);} }');
    await put("Filter.java", 'record Filter(String paidAt) {}');
    await put("OrderService.java", 'class OrderService { OrderMapper mapper; void fetch(Filter q){ mapper.selectOrders(q); fetch(q); } }');
    await put("OrderMapper.java", 'interface OrderMapper { void selectOrders(Filter q); }');
    await put("OrderMapper.xml", '<mapper namespace="OrderMapper">\n<select id="selectOrders">select 1</select></mapper>');
    await put("Other.xml", '<mapper namespace="other.OrderMapper"><select id="selectOrders">select 0</select></mapper>');
    await refresh();
    const steps = springTrace(db, "POST", "/orders/list");
    expect(steps.map(s => [s.source, s.line])).toEqual([["Api.java", 3], ["Filter.java", 1], ["OrderService.java", 1], ["OrderMapper.java", 1], ["OrderMapper.xml", 2]]);
    expect(springTrace(db, "GET", "/orders/list")).toEqual([]);
    expect(springTrace(db, "POST", "/list")).toEqual([]);
  });

  it("only suggests a unique indexed interface implementation", async () => {
    await put("Api.java", 'class Api { Service service; @GetMapping("/orders") void list(){service.fetch();} }');
    await put("Service.java", 'interface Service { void fetch(); }');
    await put("Orders.java", 'class Orders implements Service { public void fetch(){} }');
    await refresh();
    const paths = () => springTrace(db, "GET", "/orders").map(s => s.source);
    expect(paths()).toEqual(["Api.java", "Service.java", "Orders.java"]);
    await put("Other.java", 'class Other implements Service { public void fetch(){} }');
    await refresh();
    expect(paths()).toEqual(["Api.java", "Service.java"]);
  });

  it("skips ambiguous endpoints, dynamic prefixes, and unknown receivers", async () => {
    await put("Api.java", '@RequestMapping("/orders") class Api { @GetMapping void list(){unknown.fetch();} }');
    await put("Other.java", '@RequestMapping(BASE) class Other { @GetMapping("/orders") void fetch(){} }');
    await refresh();
    expect(springTrace(db, "GET", "/orders").map(s => s.source)).toEqual(["Api.java"]);
    await put("Other.java", 'class Other { @RequestMapping(value="/orders",method=RequestMethod.GET) void fetch(){} }');
    await refresh();
    expect(springTrace(db, "GET", "/orders")).toEqual([]);
  });
});
