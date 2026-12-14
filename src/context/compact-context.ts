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
type Group = Record<'files'|'warnings'|'evidence', Item[]> & { notes?: Set<Item> };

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

export async function compactContext(app: ProjectContextApp, ids: string[], task: string, requestedTokens: number | undefined,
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
        notes: new Set(notes),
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
  return packCompact(groups, projects.map(p=>p.id), intent, requestedTokens, calls, start);
}

// Keep the first edge in its original shape. Additional [target, line] pairs
// inherit only projectId, source, from and type from that edge.
export function packCompact(groups: Group[], projects: string[], intent: string, explicitTokens?: number,
  calls = 1, start = performance.now()) {
  const automatic = explicitTokens === undefined;
  // Single-project ceilings depend on intent. Only repositories with hits add headroom.
  const base = intent === 'locate' ? 3000 : ['explain','modify','develop'].includes(intent) ? 4500 : 6000;
  const sources = groups.filter(g => g.files.length || g.evidence.length || g.warnings.length).length;
  const ceiling = explicitTokens ?? Math.min(10000, base + 1500 * Math.max(0, sources-1));
  type Field = 'files'|'warnings'|'evidence';
  const count = (field: Field) => groups.reduce((n,g) => n + g[field].length, 0);
  const candidates = count('files') + count('warnings') + count('evidence');
  const next = intent === 'release' ? 'Read files and verify Git revision, backup and rollback' : 'Read listed files at indicated lines';
  function pack(groupEdges: boolean, limit: number) {
    const omitted = {files:count('files'), warnings:count('warnings'), evidence:count('evidence')};
    const requestedTokens = explicitTokens ?? 1000;
    const budget = {requestedTokens, usedTokens:requestedTokens, truncated:false, omitted, shortened:0,
      ...(automatic ? {automatic:true} : {})};
    const metrics = {calls, elapsedMs:0, candidates, returned:0};
    const result = {files:[] as Item[], warningCount:omitted.warnings, warnings:[] as Item[],
      intent, projects, next, evidence:[] as Item[], budget, metrics};

    // The omitted counters only decrease. Reserve digits for elapsed, returned and shortened.
    let remaining = requestedTokens - estimateTokens(JSON.stringify(result)) - 6;
    // Expand only for content we can actually include, without rerunning retrieval.
    function fits(cost: number) {
      if (cost <= remaining) return true;
      const extra = Math.ceil((cost - remaining) / 500) * 500;
      if (budget.requestedTokens + extra > ceiling) return false;
      budget.requestedTokens += extra;
      remaining += extra;
      return true;
    }
    const edges = new Map<string, Item>();
    function add(field: Field, item: Item, note: boolean) {
      const key = groupEdges && item.kind === 'relation'
        ? JSON.stringify([item.projectId,item.source,item.from,item.type]) : undefined;
      const first = key && edges.get(key);
      if (first) {
        const pair = [item.to,item.line];
        const also = first.also as unknown[][] | undefined;
        const cost = estimateTokens(also ? ',' + JSON.stringify(pair) : ',"also":[' + JSON.stringify(pair) + ']');
        if (!fits(cost)) return;
        if (also) also.push(pair);
        else first.also = [pair];
        remaining -= cost;
      } else {
        let entry = item;
        // Keep warning text, rules and task history intact. Shorten lower priority
        // memory excerpts only when fitting the full previews failed.
        if (note && typeof item.preview === 'string' && item.kind !== 'constraint' && item.kind !== 'preference'
            && item.preview.length > limit) {
          entry = {...item, preview:Array.from(item.preview).slice(0,limit-1).join('') + '…'};
        }
        const cost = estimateTokens(JSON.stringify(entry) + ',');
        if (!fits(cost)) return;
        if (entry !== item) budget.shortened++;
        if (key) { entry = {...entry}; edges.set(key,entry); }
        result[field].push(entry);
        remaining -= cost;
      }
      omitted[field]--;
      metrics.returned++;
    }
    function include(field: Field, from = 0, end = Math.max(...groups.map(g=>g[field].length))) {
      for (let i=from;i<end;i++) for (const group of groups) {
        const item = group[field][i];
        if (item) add(field,item,group.notes?.has(item) ?? false);
      }
    }
    include('files',0,1);
    include('warnings');
    include('evidence',0,3);
    include('files',1);
    include('evidence',3);
    if (!result.files.length) result.next = 'project_find_files';
    budget.truncated = metrics.returned < candidates;

    return result;
  }
  let best = pack(automatic,180);
  for (const limit of automatic ? [100,64,40] : [180,100,64,40]) {
    if (!best.budget.truncated) break;
    const attempt = pack(true,limit);
    if (attempt.files.length >= best.files.length && attempt.warnings.length >= best.warnings.length
        && attempt.metrics.returned > best.metrics.returned) best = attempt;
  }
  best.metrics.elapsedMs = Math.round(performance.now()-start);
  const size = () => estimateTokens(JSON.stringify(best));
  while (best.budget.usedTokens !== size()) best.budget.usedTokens = size();
  return best;
}
