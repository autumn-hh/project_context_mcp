import { createHash } from 'node:crypto';
import type { ProjectContextApp } from '../core/app.js';
import { loadGlobalConfig } from '../config/paths.js';
import { authorizeExistingPath } from '../security/path-policy.js';
import { semanticCodeHits } from '../search/embeddings.js';
import { analyzeQuery } from '../search/query-analyzer.js';
import { taskOverlap, taskTokens } from '../shared/task-relevance.js';
import type { SqliteDatabase } from '../storage/database.js';
import { collectProjectContext, estimateTokens } from './context-service.js';

export const intents = ['auto','locate','modify','debug','impact','develop','explain','resume','release'] as const;
const release = /上线|部署|发布|回滚|迁移|\b(?:deploy(?:ment)?|release|rollback|migrat(?:e|ion))\b/iu;
const resume = /继续|恢复任务|复盘|task_[a-z0-9]+|\b(?:resume|continue|recap)\b/iu;
const preview = (s: string) => s.length > 180 ? s.slice(0,179) + '…' : s;

// A release keyword alone can match every module's deployment directory.
// Prefer topic evidence in a path, then in a bounded excerpt of the best hit.
function rankReleaseFiles(files: ReturnType<typeof collectProjectContext>['files'], task: string) {
  const topics = taskTokens(task.replace(/部署|上线|生产更新|发布包?|前后端|路径|回滚|迁移/gu, ' '))
    .filter(t => !release.test(t) && !/^(word|pdf|docs?|file|files|production|update|path|package)$/i.test(t))
    .slice(0,24);
  const scores = new Map<string,number>();
  for (const file of files) {
    const path = file.path.normalize('NFKC').toLowerCase();
    const excerpt = file.hits[0]?.content.slice(0,1500).toLowerCase() ?? '';
    const pathHits = topics.filter(t => path.includes(t)).length;
    const contentHits = topics.filter(t => excerpt.includes(t)).length;
    const deploy = /部署|上线|发布|回滚|迁移|(?:^|[/_.-])(?:deploy(?:ment)?|release|rollback|migrations?)(?:$|[/_.-])/iu.test(path);
    scores.set(file.path, Math.min(3,pathHits)*4 + Math.min(2,contentHits)*2 + (deploy ? 2 : 0)
      + (deploy && /(?:readme\.md|compose[^/]*\.ya?ml)$/i.test(path) ? 1 : 0));
  }
  files.sort((a,b) => scores.get(b.path)! - scores.get(a.path)!);
}
type Item = { projectId: string; [key: string]: unknown };
type Group = Record<'files'|'warnings'|'evidence', Item[]>;

function completedEvidence(db: SqliteDatabase, projectId: string, task: string, terms: string[], intent: string) {
  if (intent !== 'resume' && intent !== 'release') return [];
  const ids = [...new Set(task.match(/task_[a-z0-9]+/giu) ?? [])].slice(0, 8);
  // Fetch only goals for ranking. Read summaries for selected records only.
  const query = "SELECT id, goal FROM tasks WHERE status = 'completed' ";
  const rows = (ids.length
    ? db.prepare(query + 'AND id IN (SELECT value FROM json_each(?)) ORDER BY updated_at DESC, id').all(JSON.stringify(ids))
    : db.prepare(query + 'ORDER BY updated_at DESC, id LIMIT 60').all()) as {id:string; goal:string}[];
  const summary = db.prepare(
    "SELECT substr(json_extract(checkpoint_json, '$.summary'),1,181) FROM tasks WHERE id = ?",
  ).pluck();
  return rows.map(row => ({ ...row, score:taskOverlap(terms,row.goal) }))
    .filter(row => ids.length || ((row.score || !terms.length) && (intent !== 'release' || release.test(row.goal))))
    .sort((a,b) => b.score - a.score).slice(0,3)
    .map(({id,goal}) => ({ projectId, kind:'completed', id, goal:preview(goal), summary:preview(String(summary.get(id) ?? '')) }));
}

export async function compactContext(app: ProjectContextApp, ids: string[], task: string, requestedTokens: number,
  mode: typeof intents[number], recent: Map<string, number>) {
  const start = performance.now();
  const detected = analyzeQuery(task).intent;
  const intent = mode !== 'auto' ? mode : resume.test(task) ? 'resume'
    : detected === 'debug' || detected === 'impact' ? detected : release.test(task) ? 'release' : detected;
  const projects = [...new Set(ids)].map(id => app.projects.get(id));
  const { allowedProjectRoots } = await loadGlobalConfig();
  for (const project of projects) {
    if (project.archivedAt) throw new Error('Archived project: ' + project.id);
    await authorizeExistingPath(project.rootPath, allowedProjectRoots, 'PROJECT_ROOT_NOT_AUTHORIZED', 'Project root');
  }
  const terms = taskTokens(task).filter(term => !release.test(term) && !resume.test(term));
  const seen = new Set<string>();
  const groups: Group[] = [];
  for (const project of projects) {
    const projectId = project.id;
    const watch = await app.ensureProjectReady(projectId);
    const semantic = await semanticCodeHits(app, projectId, task);
    const db = app.projects.projectDatabase(projectId);
    try {
      const { context: c, files } = collectProjectContext(db, project, task, requestedTokens,
        app.userMemoryService.applicable(project, task), semantic);
      if (!watch || watch.lastError) c.warnings.unshift('Tracking unavailable or degraded. Verify index freshness with project_open.');
      if (intent === 'release') rankReleaseFiles(files,task);
      const history = completedEvidence(db, projectId, task, terms, intent);
      const active = c.activeTasks.filter(t => task.includes(t.id) || taskOverlap(terms,t.goal) > 0)
        .map(t => ({projectId, kind:'active', id:t.id, goal:preview(t.goal), stage:t.checkpoint.stage}));
      const relations = c.codeRelations.map(r => ({projectId, kind:'relation', ...r}));
      const personal = c.userMemories.filter(m => !seen.has(m.id) && seen.add(m.id));
      const rules = [...c.constraints,...personal]
        .map(m => ({projectId, kind:m.type, id:m.id, preview:preview(m.content)}));
      const notes = [...c.decisions,...c.lessons,...c.relevant.filter(h => h.kind === 'memory')]
        .map(m => ({projectId, kind:'type' in m ? m.type : m.memoryType, id:m.id, preview:preview(m.content)}));
      groups.push({
        files: files.map(f => ({projectId, path:f.path, line:f.hits[0]?.startLine ?? null})),
        warnings: c.warnings.map(message => ({projectId,message:preview(message)})),
        evidence: [...rules.slice(0,2), ...history, ...rules.slice(2),
          ...(intent === 'impact' || intent === 'debug' ? [...relations,...active,...notes] : [...active,...notes,...relations])],
      });
    } finally { db.close(); }
  }
  const key = createHash('sha256').update(JSON.stringify([ids,task,intent,requestedTokens])).digest('hex');
  const calls = (recent.get(key) ?? 0) + 1;
  recent.delete(key);
  recent.set(key,calls);
  if (recent.size > 128) recent.delete(recent.keys().next().value!);
  const budget = {requestedTokens, usedTokens:requestedTokens, truncated:false};
  const metrics = {calls, elapsedMs:0, candidates:groups.reduce((n,g) => n+g.files.length+g.warnings.length+g.evidence.length,0), returned:0};
  const result = {files:[] as Item[], warningCount:groups.reduce((n,g)=>n+g.warnings.length,0),
    warnings:[] as Item[], intent, projects:projects.map(p=>p.id),
    next:'project_find_files', evidence:[] as Item[], budget, metrics};
  const size = () => estimateTokens(JSON.stringify(result));
  let remaining = requestedTokens - size() - 24;
  // Round-robin across repositories before spending the budget on lower ranked hits.
  function include(field: keyof Group, from = 0, end = Math.max(...groups.map(g=>g[field].length))) {
    for (let i=from;i<end;i++) for (const group of groups) {
      const item = group[field][i];
      if (!item) continue;
      const cost = estimateTokens(JSON.stringify(item) + ',');
      if (cost > remaining) { budget.truncated = true; continue; }
      remaining -= cost;
      result[field].push(item);
      metrics.returned++;
    }
  }
  include('files',0,1);
  include('warnings');
  include('evidence',0,3);
  include('files',1);
  include('evidence',3);
  if (result.files.length) result.next = intent === 'release' ? 'Read files and verify Git revision, backup and rollback' : 'Read listed files at indicated lines';
  metrics.elapsedMs = Math.round(performance.now()-start);
  // Include the size of the counter itself.
  while (budget.usedTokens !== size()) budget.usedTokens = size();
  return result;
}
