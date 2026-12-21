import type { SqliteDatabase } from "../storage/database.js";
import { estimateTokens } from "../context/context-service.js";
import { findFiles } from "../search/file-search.js";
import { readSearchRankingSync } from "../search/search-ranking.js";
import { ProjectContextApp } from "../core/app.js";
import { loadGlobalConfig } from "../config/paths.js";
import { authorizeExistingPath } from "../security/path-policy.js";

export function relativePath(value: unknown) {
  if (typeof value !== "string") return;
  const path = value.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");
  if (!path.trim() || /^[a-z]:|[*?]/i.test(path) || path.split("/").some(part => !part || part === "." || part === "..")) return;
  return path;
}

// The current index may contain code written after the task. This measures
// reproducible file discovery today, not the original compact-context result.
export function replayTasks(db: SqliteDatabase, limit: number, retrieve: (goal: string) => { files: { path: string }[] }) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error("--limit must be an integer between 1 and 1000.");
  const tasks = db.prepare<[number], {goal: string; paths: string | null}>(
    "SELECT goal, CASE WHEN NOT json_valid(checkpoint_json) THEN NULL WHEN json_type(checkpoint_json, '$.changedFiles') = 'array' " +
    "THEN json_extract(checkpoint_json, '$.changedFiles') END AS paths " +
    "FROM tasks WHERE status='completed' ORDER BY completed_at DESC,id LIMIT ?",
  ).all(limit);
  const indexed = db.prepare("SELECT 1 FROM sources WHERE path = ?");
  const excluded = { invalid: 0, noIndexedFiles: 0 };
  let cases = 0, changed = 0, unindexed = 0, top1 = 0, hit = 0, hits5 = 0, hits10 = 0, reciprocal = 0, tokens = 0;
  for (const { goal, paths } of tasks) {
    const values = (JSON.parse(paths ?? "[]") as unknown[]).map(relativePath);
    if (!goal.trim() || !values.length || values.includes(undefined)) {
      excluded.invalid++;
      continue;
    }
    const expected = new Set(values);
    for (const path of expected) if (!indexed.get(path)) {
      expected.delete(path);
      unindexed++;
    }
    if (!expected.size) {
      excluded.noIndexedFiles++;
      continue;
    }
    const result = retrieve(goal);
    tokens += estimateTokens(JSON.stringify(result));
    cases++;
    changed += expected.size;
    let first = true;
    for (const [i, file] of result.files.slice(0, 10).entries()) {
      if (!expected.delete(relativePath(file.path) ?? "")) continue;
      if (first) {
        first = false;
        hit++;
        reciprocal += 1 / (i + 1);
        if (!i) top1++;
      }
      if (i < 5) hits5++;
      hits10++;
    }
  }
  return {
    mode: "current-index-find-files", approximate: true, scanned: tasks.length, cases, excluded, unindexed,
    indexedChangedFiles: changed, hits5, hits10,
    recallAt5: changed ? hits5 / changed : null, recallAt10: changed ? hits10 / changed : null,
    top1: cases ? top1 / cases : null, hitRateAt10: cases ? hit / cases : null,
    mrrAt10: cases ? reciprocal / cases : null, meanEstimatedResultTokens: cases ? tokens / cases : null,
  };
}

export async function replayProject(projectId: string, limit = 50) {
  const app = await ProjectContextApp.create({ initializeProjects: false });
  try {
    const project = app.projects.get(projectId);
    if (project.archivedAt) throw new Error("Cannot replay an archived project.");
    await authorizeExistingPath(project.rootPath, (await loadGlobalConfig()).allowedProjectRoots, "PROJECT_ROOT_NOT_AUTHORIZED", "Project root");
    const ranking = readSearchRankingSync(project.rootPath);
    const db = app.projects.projectDatabase(projectId, { readonly: true });
    try {
      return db.transaction(() => replayTasks(db, limit, goal => findFiles(db, goal, 10, ranking)))();
    } finally { db.close(); }
  } finally { app.close(); }
}
