import type { SqliteDatabase } from '../storage/database.js';
import type { MemoryRecord } from '../memory/memory-service.js';
import { taskTokens } from '../shared/task-relevance.js';
import { fileFacets } from '../search/file-facets.js';

export function fileLimit(task: string, budget: number) {
  const wide = fileFacets(task).multiple || /跨模块|影响范围|全链路|\bimpact\b/i.test(task);
  const precise = /^(?:[\w.-]+[\\/])+[\w.-]+\.\w+$/u.test(task.trim());
  return Math.min(wide ? 36 : precise ? 8 : 24, Math.max(8, Math.floor(budget / 80)));
}

const terms = (text: string) => taskTokens(text.slice(0, 1024).replace(/后台|前台|页面|布局|优化|检查|修复|更新|调整|继续|任务|功能|问题|测试/g, ' '))
  .filter(t => !/^(?:the|update|layout|page|test|add|src|ts|js|html|css|\d+)$/i.test(t));

// Input memories have already passed scope checks. Never feed these paths back
// into scope resolution or read an arbitrary path from a task checkpoint.
export function retrievalHints(db: SqliteDatabase, task: string,
  memories: Pick<MemoryRecord, 'title'|'scope'|'type'|'status'>[], before?: string) {
  const hints = new Map<string, string>();
  const query = terms(task);
  const ids = new Set(task.match(/\btask_[a-z0-9]+\b/gi));
  if (!query.length && !ids.size) return hints;
  const facets = fileFacets(task);
  function strength(text: string) {
    const other = new Set(terms(text));
    const common = query.filter(t => other.has(t));
    if (common.length < 3 && !common.some(t => /^[a-z][\w-]{6,}$/i.test(t))) return 0;
    const similarity = 2 * common.length / (query.length + other.size);
    return similarity >= 0.5 ? similarity : 0;
  }
  const indexed = db.prepare('SELECT 1 FROM sources WHERE path=?');
  function add(paths: unknown, reason: string) {
    if (!Array.isArray(paths)) return;
    for (const value of paths.slice(0, 6)) {
      if (hints.size >= 12 || typeof value !== 'string') continue;
      const path = value.replaceAll('\\','/').replace(/^\.\//,'');
      if (!hints.has(path) && !facets.match(path,'').conflict && indexed.get(path)) hints.set(path,reason);
    }
  }
  if (!before) {
    for (const m of memories.filter(m => m.status === 'active' && m.type !== 'task-summary' && strength(m.title)).slice(0, 3)) {
      add(m.scope, '相关记忆作用域');
    }
  }
  const rows = db.prepare<[string], {id:string;goal:string}>(
    "SELECT id,goal FROM tasks WHERE status='completed' AND completed_at < ? ORDER BY completed_at DESC,id LIMIT 64"
  ).all(before ?? '9999');
  const paths = db.prepare<[string], {files:string|null}>(
    "SELECT CASE WHEN json_valid(checkpoint_json) THEN json_extract(checkpoint_json,'$.changedFiles') END AS files FROM tasks WHERE id=?"
  );
  const related = rows.map(row => ({id:row.id, score: ids.size ? Number(ids.has(row.id)) : strength(row.goal)}))
    .filter(r => r.score).sort((a,b) => b.score-a.score).slice(0,2);
  for (const {id} of related) {
    const files = paths.get(id)?.files;
    if (typeof files === 'string' && files.startsWith('[')) {
      try { add(JSON.parse(files), '相关历史任务'); } catch { /* Ignore malformed legacy lists. */ }
    }
  }
  return hints;
}
