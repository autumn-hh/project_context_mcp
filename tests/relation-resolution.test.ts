import { afterEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { indexProject } from "../src/indexing/indexer.js";
import { rebuildRelationTargets } from "../src/code-intelligence/relation-targets.js";
import { openDatabase, type SqliteDatabase } from "../src/storage/database.js";
import { migrateProject } from "../src/storage/schema.js";
import type { ProjectRecord } from "../src/projects/project-service.js";

const roots: string[] = [];
const databases: SqliteDatabase[] = [];

afterEach(async () => {
  for (const db of databases.splice(0)) db.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function indexed(files: Record<string, string>): Promise<SqliteDatabase> {
  const root = await mkdtemp(join(tmpdir(), "context-relations-"));
  roots.push(root);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content, "utf8");
  }
  const db = openDatabase(":memory:");
  databases.push(db);
  migrateProject(db);
  await indexProject(db, { id: "prj_relations", rootPath: root } as ProjectRecord);
  return db;
}

/** Each relation of a type as `to_name -> target`, where the target is a qualified symbol name or a path. */
function targets(db: SqliteDatabase, sourcePath: string, type: string): Record<string, string | null> {
  const rows = db.prepare(`
    SELECT r.to_name AS name, COALESCE(s.qualified_name, t.to_source_path) AS target
    FROM relations r LEFT JOIN relation_targets t ON t.relation_id = r.id LEFT JOIN symbols s ON s.id = t.to_symbol_id
    WHERE r.source_path = ? AND r.relation_type = ?`).all(sourcePath, type) as Array<{ name: string; target: string | null }>;
  return Object.fromEntries(rows.map((row) => [row.name, row.target]));
}

describe("cross-file relation targets", () => {
  it("matches a forced rebuild after line shifts, changed calls, aliases and declaration changes", async () => {
    const db = await indexed({
      'lib.ts':'export function one(){return 1}\nexport function two(){return one()}',
      'main.ts':"import {one as fn} from './lib'; export function run(){return fn()}",
      'other.ts':"import {run} from './main'; run()",
    });
    const rootPath = roots.at(-1)!;
    const snapshot = () => db.prepare('SELECT * FROM relation_targets ORDER BY relation_id').all();
    expect(snapshot().length).toBeGreaterThanOrEqual(5);
    for (const [path,content,local] of [
      ['lib.ts','// heading\nexport function one(){return 2}\nexport function two(){return one()}',true],
      ['main.ts',"import {two as fn} from './lib'; export function run(){return fn()}",true],
      ['main.ts',"import {two as fn} from './lib'; export function run(){return one() + fn()}",true],
      ['main.ts','export function run(){return missing()}',true],
      ['lib.ts','export function renamed(){return 3}',false],
    ] as const) {
      if (local) db.exec("CREATE TEMP TRIGGER no_reset BEFORE DELETE ON metadata WHEN OLD.key='relation_targets_version' BEGIN SELECT RAISE(ABORT,'unexpected rebuild'); END");
      await writeFile(join(rootPath,path),content);
      const result = await indexProject(db,{id:'prj_relations',rootPath} as ProjectRecord,{changedPaths:[path]});
      expect(result).toMatchObject({indexed:1,errors:[]});
      db.exec('DROP TRIGGER IF EXISTS no_reset');
      const delta = snapshot();
      await rebuildRelationTargets(db,true);
      expect(delta).toEqual(snapshot());
      expect(db.pragma('foreign_key_check')).toEqual([]);
    }
  });

  it('rechecks inherited calls across files when a base class changes', async () => {
    const db = await indexed({
      'base.ts': 'export class A { run() {} } export class B { run() {} }',
      'child.ts': "import { A, B } from './base'; export class Child extends A {}",
    });
    const rootPath = roots.at(-1)!;
    expect(targets(db, 'child.ts', 'EXTENDS')).toEqual({ A: 'base.ts#A' });
    await writeFile(join(rootPath, 'child.ts'), "import { A, B } from './base'; export class Child extends B {}");
    const result = await indexProject(db, { id: 'prj_relations', rootPath } as ProjectRecord, { changedPaths: ['child.ts'] });
    expect(result.errors).toEqual([]);
    expect(targets(db, 'child.ts', 'EXTENDS')).toEqual({ B: 'base.ts#B' });
    expect(db.pragma('foreign_key_check')).toEqual([]);
  });

  it('keeps independent document additions and removals local but resolves explicit imports', async () => {
    const db = await indexed({'main.ts':"import './manual.md'; export function run(){return 2}"});
    const rootPath = roots.at(-1)!;
    for (const path of ['notes.md','manual.md']) {
      if (path === 'notes.md') db.exec("CREATE TEMP TRIGGER no_reset BEFORE DELETE ON metadata WHEN OLD.key='relation_targets_version' BEGIN SELECT RAISE(ABORT,'unexpected rebuild'); END");
      for (const add of [true,false]) {
        if (add) await writeFile(join(rootPath,path),'hello');
        else await rm(join(rootPath,path));
        const r = await indexProject(db,{id:'prj_relations',rootPath} as ProjectRecord,{changedPaths:[path]});
        expect(r).toMatchObject({indexed:add?1:0,removed:add?0:1,errors:[]});
        expect(targets(db,'main.ts','IMPORTS')).toEqual({'./manual.md':add && path==='manual.md' ? path : null});
      }
      db.exec('DROP TRIGGER IF EXISTS no_reset');
    }
  });
  it("resolves Java calls through imports, packages, field types, supertypes and overloads", async () => {
    const base = "src/main/java/com/app";
    const db = await indexed({
      [`${base}/base/BaseService.java`]: "package com.app.base;\npublic interface BaseService<T> { T queryByKey(String id); }\n",
      [`${base}/service/UserService.java`]: "package com.app.service;\nimport com.app.base.BaseService;\npublic interface UserService extends BaseService<Object> { void lock(String id); void lock(int id); }\n",
      [`${base}/dao/UserMapper.java`]: "package com.app.dao;\npublic interface UserMapper { int insertSelective(Object row); }\n",
      [`${base}/web/BaseController.java`]: "package com.app.web;\npublic class BaseController { protected void render() {} }\n",
      [`${base}/web/Helper.java`]: "package com.app.web;\npublic class Helper { static String label(String s) { return s; } }\n",
      [`${base}/web/UserController.java`]: [
        "package com.app.web;",
        "import com.app.service.UserService;",
        "import com.app.dao.*;",
        "import java.util.List;",
        "public class UserController extends BaseController {",
        "  private UserService userService;",
        "  private UserMapper userMapper;",
        "  public void handle(String id) {",
        "    userService.queryByKey(id); this.userService.lock(id); userMapper.insertSelective(id);",
        "    render(); Helper.label(id); new Helper();",
        "  }",
        "}",
      ].join("\n"),
    });
    const controller = `${base}/web/UserController.java`;
    expect(targets(db, controller, "CALLS")).toEqual({
      "UserService.queryByKey": `${base}/base/BaseService.java#BaseService#queryByKey`,
      "UserService.lock": `${base}/service/UserService.java#UserService#lock`,
      "UserMapper.insertSelective": `${base}/dao/UserMapper.java#UserMapper#insertSelective`,
      render: `${base}/web/BaseController.java#BaseController#render`,
      "Helper.label": `${base}/web/Helper.java#Helper#label`,
      "new Helper": `${base}/web/Helper.java#Helper`,
    });
    expect(targets(db, controller, "IMPORTS")).toEqual({
      "com.app.service.UserService": `${base}/service/UserService.java`, "com.app.dao.*": null, "java.util.List": null,
    });
    expect(targets(db, controller, "EXTENDS")).toEqual({ BaseController: `${base}/web/BaseController.java#BaseController` });
  });

  it("resolves PHP use clauses and includes and C quoted includes, leaving system headers alone", async () => {
    const db = await indexed({
      "lib/db.php": "<?php\nfunction db_connect() {}\n",
      "app/Models/User.php": "<?php\nnamespace App\\Models;\nclass User { public static function find($id) {} }\n",
      "index.php": "<?php\nrequire_once __DIR__ . '/lib/db.php';\nuse App\\Models\\User;\ndb_connect();\nUser::find(1);\n",
      "src/util.h": "int add(int a, int b);\n",
      "src/util.c": "#include \"util.h\"\nint add(int a, int b) { return a + b; }\n",
      "src/main.c": "#include \"util.h\"\n#include <stdio.h>\nint main(void) { return add(1, 2); }\n",
    });
    expect(targets(db, "index.php", "IMPORTS")).toEqual({ "/lib/db.php": "lib/db.php", "App\\Models\\User": "app/Models/User.php" });
    expect(targets(db, "index.php", "CALLS")).toEqual({ db_connect: "lib/db.php#db_connect", "User.find": "app/Models/User.php#User#find" });
    expect(targets(db, "src/main.c", "IMPORTS")).toEqual({ "util.h": "src/util.h", "stdio.h": null });
    expect(targets(db, "src/main.c", "CALLS")).toEqual({ add: "src/util.c#add" });
  });
});
