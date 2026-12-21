import type { SqliteDatabase } from '../storage/database.js';
import { rankFiles } from '../search/file-search.js';
import { readSearchRankingSync } from '../search/search-ranking.js';
import { searchProject } from '../search/search-service.js';
import type { collectProjectContext } from './context-service.js';

type Files = ReturnType<typeof collectProjectContext>['files'];

// Require separate actions. Lists of modules are already handled by fileFacets.
const action = /^(?:请|帮我|同时|再|然后|并且|并|还要|需要|另外|也)*\s*(?:修复|调整|增加|新增|添加|实现|更新|优化|修改|支持|补充|完善|重构|排查|检查|验证|删除|移除|同步|改进|清理|(?:fix|add|update|implement|refactor|remove|improve|check|verify|debug|optimize)\b)/iu;

export function splitGoals(task: string): string[] {
  if (task.length > 4096 || /\x60{3}/.test(task)) return [];
  const clauses = task.split(/[，,；;。\n]|并且|同时|以及|然后|并(?=修复|添加|新增|更新|调整|修改|优化|实现)|\s+(?:and|then)\s+/iu);
  const unique = new Map<string, string>();
  for (const clause of clauses) {
    const goal = clause.trim().replace(/^(?:[-*]|\d{1,2}[.、)）])\s*/u, '');
    const verb = action.exec(goal);
    if (!verb || goal.length > 256) continue;
    const subject = goal.slice(verb[0].length).trim().toLowerCase();
    if (!/[\p{L}\p{N}]{2}/u.test(subject) || /^(?:测试|文档|一下|代码|tests?|docs?)$/i.test(subject)) continue;
    if (!unique.has(subject)) unique.set(subject, goal);
    if (unique.size === 3) break;
  }
  return unique.size > 1 ? [...unique.values()] : [];
}

export function rankGoals(db: SqliteDatabase, root: string, task: string, files: Files): Files {
  const goals = splitGoals(task);
  if (!goals.length || files.length <= 3) return files;
  const ranking = readSearchRankingSync(root);
  const head = files.slice(0, 3);
  const selected = new Set(head.map(file => file.path));
  const existing = new Map(files.map(file => [file.path, file]));
  for (const goal of goals) {
    if (head.length >= files.length) break;
    // Same search as findFiles, before it coalesces original hits into line ranges.
    const hits = searchProject(db, goal, 40, ranking, {excludeTaskSummaries: true});
    const best = rankFiles(db, goal, hits, 1, ranking).ranked[0];
    if (!best?.hits[0]?.startLine || selected.has(best.path)) continue;
    selected.add(best.path);
    head.push(existing.get(best.path) ?? best);
  }
  if (head.length === 3) return files;
  // Scores are normalized independently per search. Preserve the baseline score curve.
  return [...head, ...files.filter(file => !selected.has(file.path))].slice(0, files.length)
    .map((file, i) => i < 3 ? file : {...file, score: files[i]!.score});
}
