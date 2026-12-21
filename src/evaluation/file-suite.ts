import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ProjectContextApp } from "../core/app.js";
import { modules } from "./retrieval-fixtures.js";

export function summarizeFiles(rows: { rank: number | null }[]) {
  const cases = rows.length;
  const ranks = rows.map(row => row.rank ?? Infinity);
  return {
    cases,
    top1: ranks.filter(rank => rank === 1).length / cases,
    recallAt5: ranks.filter(rank => rank <= 5).length / cases,
    mrrAt10: ranks.reduce((sum, rank) => sum + 1 / rank, 0) / cases,
  };
}

export async function evaluateFiles(app: ProjectContextApp, root: string) {
  const requests: { group: string; query: string; split: string; expected: string }[] = [];
  async function put(path: string, content: string) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  for (const [index, [module, symbol, label, zh, mixed, en]] of modules.entries()) {
    const expected = "src/" + module + ".ts";
    const split = index < 20 ? "development" : "holdout";
    if (index % 3 === 0) {
      requests.push({ group: "docs", query: symbol + " 的说明文档", split, expected: "docs/" + module + ".md" });
      requests.push({ group: "tests", query: "找一下 " + symbol + " 的测试用例", split, expected: "tests/" + module + ".test.ts" });
    }
    await put(expected, "// " + label + "\nexport function " + symbol + "(value: string) { return value.trim(); }\n");
    await put("tests/" + module + ".test.ts", "import { " + symbol + " } from '../../src/" + module + ".js';\n" + symbol + "('sample');\n");
    await put("docs/" + module + ".md", "# " + label + "\nSee " + symbol + " in " + expected + " for details.");
    const path = index % 2 ? expected : expected.replaceAll("/", "\\");
    for (const [group, query] of Object.entries({ zh, mixed, en, symbol: "定位 " + symbol + " 的定义", path: "帮我看一下 " + path + " 里的实现" })) {
      requests.push({ group, query, split, expected });
    }
  }
  const project = await app.openProject(root);
  await app.index(project.id);
  const results = requests.map(item => {
    const top = app.findFiles(project.id, item.query, 10).files.map(file => file.path);
    return { ...item, rank: top.indexOf(item.expected) + 1 || null, top };
  });
  const by = (key: "group" | "split") => Object.fromEntries([...new Set(results.map(row => row[key]))].map(value =>
    [value, summarizeFiles(results.filter(row => row[key] === value))]));
  return { ...summarizeFiles(results), groups: by("group"), splits: by("split"), results };
}
