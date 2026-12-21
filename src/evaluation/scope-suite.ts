import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ProjectContextApp } from "../core/app.js";
import { fixtures, cases } from "./retrieval-fixtures.js";

export async function evaluateScopes(app: ProjectContextApp, root: string) {
  for (const [path, evidence] of Object.values(fixtures)) {
    const file = join(root, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, evidence);
  }
  const project = await app.openProject(root);
  await app.index(project.id);
  const keys = new Map<string, string>();
  for (const [key, [path, , title]] of Object.entries(fixtures)) {
    const scope = key === "recall" || key === "shipping" ? dirname(path).replaceAll("\\", "/") : path;
    const memory = app.remember(project.id, { type: "decision", title, content: title, scope: [scope], sourceKind: "user" });
    keys.set(memory.id, key);
  }
  const results = cases.map(([query, expected]) => {
    const context = app.context(project.id, query, 3_000);
    const actual = context.decisions.map(memory => keys.get(memory.id) ?? "unknown");
    const evidenceRequired = expected !== null && !query.includes("/");
    const evidenceFound = evidenceRequired && context.relevant.some(hit => hit.source === fixtures[expected][0]);
    const passed = expected === null ? actual.length === 0
      : actual.length === 1 && actual[0] === expected && (!evidenceRequired || evidenceFound);
    return { query, expected, actual, evidenceRequired, evidenceFound, passed };
  });
  return { cases: results.length, passed: results.filter(item => item.passed).length, results };
}
