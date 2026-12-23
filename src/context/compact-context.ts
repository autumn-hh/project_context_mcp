import { attachExcerpts, batchExcerpts } from './batch-excerpts.js';
import { rankGoals } from './multi-goal.js';
import { createHash } from 'node:crypto';
import { sessionLimit, type WindowSample } from './session-window.js';
import { historyBoost } from '../monitor/history.js';
import { markStage, recordBudget } from '../monitor/trace.js';
import { getTask } from '../tasks/task-service.js';
import { ProjectContextError } from '../shared/errors.js';
import type { ProjectContextApp } from '../core/app.js';
import { loadGlobalConfig } from '../config/paths.js';
import { authorizeExistingPath } from '../security/path-policy.js';
import { semanticCodeHits } from '../search/embeddings.js';
import { analyzeQuery } from '../search/query-analyzer.js';
import { mentionedTaskIds, taskOverlap, taskTokens } from '../shared/task-relevance.js';
import type { SqliteDatabase } from '../storage/database.js';
import { collectProjectContext, estimateTokens } from './context-service.js';
import { partialFiles, partialWarning, retrievalReady } from './retrieval-readiness.js';

export const intents = ['auto','locate','modify','debug','impact','develop','explain','resume','release'] as const;
const release = /上线|部署|发布|回滚|迁移|\b(?:deploy(?:ment)?|release|rollback|migrat(?:e|ion))\b/iu;
const resume = /继续|恢复任务|复盘|\b(?:resume|continue|recap)\b/iu;
const genericResume = /^(?:继续(?:推进|昨天的任务|任务)?|恢复(?:任务)?|resume|continue)(?:一下)?[。！!]?$/iu;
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
type Group = Record<'files'|'warnings'|'evidence', Item[]> & { notes?: Set<Item>; excerpts?: ReturnType<typeof batchExcerpts>; rules?: Set<Item> };

// Only the informational notice emitted after a successful later run is exempt.
// batchExcerpts still verifies every candidate against the current file.
function historicalOnly(message:unknown) {
  return typeof message==='string' && /^\d+ historical index failures are retained; latest finished run completed \([\dT:.Z+-]+\)\. Historical failures alone do not establish current index damage\.$/.test(message);
}

function completedEvidence(db: SqliteDatabase, projectId: string, ids: string[], terms: string[], intent: string) {
  if (intent !== 'resume' && intent !== 'release') return [];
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

export type Experiment = 'A'|'B'|'C'|'D';
export async function compactContext(app: ProjectContextApp, ids: string[], task: string, requestedTokens: number | undefined,
  mode: typeof intents[number], recent: Map<string, number>, usage?: WindowSample, bookmark?: string,
    versions?: Map<object,string>, experiment: Experiment = 'A', stats?: {checked:number; rejected:number}) {
  const start = performance.now();
  const detected = analyzeQuery(task).intent;
  const explicit = mentionedTaskIds(task).slice(0,8);
  const generic = genericResume.test(task.trim()) && (mode === 'auto' || mode === 'resume');
  const intent = mode !== 'auto' ? mode : generic || explicit.length || resume.test(task) ? 'resume'
    : detected === 'debug' || detected === 'impact' ? detected : release.test(task) ? 'release' : detected;
  const projects = [...new Set(ids)].map(id => app.projects.get(id));
  const { allowedProjectRoots, storageRoot } = await loadGlobalConfig();
  for (const project of projects) {
    if (project.archivedAt) throw new Error('Archived project: ' + project.id);
    await authorizeExistingPath(project.rootPath, allowedProjectRoots, 'PROJECT_ROOT_NOT_AUTHORIZED', 'Project root');
  }
  const terms = taskTokens(task).filter(term => !release.test(term) && !resume.test(term));
  const seen = new Set<string>();
  const groups: Group[] = [];
  const anchors = new Map<Item, number[]>();
  for (const project of projects) {
    const projectId = project.id;
    const watch = await retrievalReady(app, projectId, Math.max(0,1500 - (performance.now()-start)));
    if (watch === undefined) {
      const live = await partialFiles(app,projectId,task,12);
      groups.push({
        files: live.map(({path,line,excerpt}) => ({projectId,path,line,partial:true,
          excerpt:{startLine:line,endLine:line,content:excerpt}})),
        warnings: [{projectId,message:partialWarning}], evidence: [],
      });
      continue;
    }
    const semantic = await semanticCodeHits(app, projectId, task);
    markStage('semantic');
    const db = app.projects.projectDatabase(projectId);
    try {
      const { context: c, files: baseline } = collectProjectContext(db, project, task, requestedTokens,
        app.userMemoryService.applicable(project, task), semantic);
      const files = experiment === 'C' && intent !== 'release' && intent !== 'resume'
        ? rankGoals(db,project.rootPath,task,baseline) : baseline;
      if (!watch || watch.lastError) c.warnings.unshift('Tracking unavailable or degraded. Verify index freshness with project_open.');
      if (intent === 'release' && !files.some(f => f.reasons.some(r => r.startsWith('分项覆盖 ')))) rankReleaseFiles(files,task);
      const history = completedEvidence(db, projectId, explicit, terms, intent);
      const selected = generic && projectId === ids[0] && bookmark ? [bookmark] : explicit;
      const eligible = (id:string) => db.prepare("SELECT 1 FROM tasks WHERE id=? AND status='in_progress' AND json_extract(checkpoint_json,'$.stage') IN ('executing','acceptance')").get(id);
      let tasks = selected.filter(eligible).map(id=>getTask(db,id));
      if (!tasks.length && !explicit.length) {
        tasks = generic ? (db.prepare("SELECT id FROM tasks WHERE status='in_progress' AND json_extract(checkpoint_json,'$.stage') IN ('executing','acceptance') ORDER BY updated_at DESC,id LIMIT 3").pluck().all() as string[]).map(id=>getTask(db,id))
          : c.activeTasks.filter(t => taskOverlap(terms,t.goal) > 0 && (intent !== 'resume' || eligible(t.id)));
      }
      const active = tasks.map(({id,goal,checkpoint:p}) => ({projectId, kind:'active', id, goal:preview(goal), stage:p.stage,
        ...((intent === 'resume' || (usage && usage.usedTokens > usage.windowTokens*.95)) && p.summary ? {summary:preview(p.summary)} : {}),
        ...(intent === 'resume' && !(usage && usage.usedTokens > usage.windowTokens*.95) ? {
          next:p.next.slice(0,2).map(x=>preview(x)), blockers:p.blockers.slice(0,2).map(x=>preview(x)),
          changedFiles:p.changedFiles.slice(0,3).map(x=>preview(x)),
          verification:p.verification.slice(-2).map(v=>({command:preview(v.command),status:preview(v.status)})),
        } : {})}));
      const relations = c.codeRelations.map(r => ({projectId, kind:'relation', ...r}));
      const personal = c.userMemories.filter(m => !seen.has(m.id) && seen.add(m.id));
      const rules = [...c.constraints,...personal]
        .map(m => ({projectId, kind:m.type, id:m.id, preview:preview(m.content)}));
      const notes = [...c.decisions,...c.lessons,...c.relevant.filter(h => h.kind === 'memory')]
        .map(m => ({projectId, kind:'type' in m ? m.type : m.memoryType, id:m.id, preview:preview(m.content)}));
      const ranked = files.map(f => ({projectId, path:f.path, line:f.hits[0]?.startLine ?? null}));
      if (requestedTokens === undefined && !['resume','release'].includes(intent)) {
        for (const [index,item] of ranked.slice(0,3).entries()) {
          if (!item.line) continue;
          const lines = [item.line];
          for (const {startLine} of files[index]!.hits.slice(1,8)) {
            // Nearby hits normally fit in the same short read.
            if (startLine && startLine > 0 && lines.every(n => Math.abs(n-startLine) >= 24)) lines.push(startLine);
            if (lines.length === 3) break;
          }
          if (lines.length > 1) anchors.set(item,lines.slice(1));
        }
      }
      if (versions) {
        const source = db.prepare('SELECT content_hash FROM sources WHERE path=?');
        for (const item of ranked.slice(0,128)) {
          const row = source.get(item.path) as {content_hash:string} | undefined;
          if (row) versions.set(item,row.content_hash);
        }
      }
      groups.push({
        ...(requestedTokens === undefined && c.warnings.every(historicalOnly) && (!usage || usage.usedTokens <= usage.windowTokens*.8)
          ? {excerpts:batchExcerpts(db,files,intent,project.rootPath,stats)} : {}),
        rules: new Set(rules),
        notes: new Set(notes),
        files: ranked,
        warnings: c.warnings.map(message => ({projectId,message:preview(message)})),
        evidence: intent === 'resume' ? [...rules.slice(0,2),...active,...history,...rules.slice(2),...notes,...relations] : [...rules.slice(0,2), ...history, ...rules.slice(2),
          ...(intent === 'impact' || intent === 'debug' ? [...relations,...active,...notes] : [...active,...notes,...relations])],
      });
    } finally { db.close(); }
    markStage('history');
  }
  const key = createHash('sha256').update(JSON.stringify([ids,task,intent,requestedTokens])).digest('hex');
  const calls = (recent.get(key) ?? 0) + 1;
  recent.delete(key);
  recent.set(key,calls);
  if (recent.size > 128) recent.delete(recent.keys().next().value!);
  const boost = requestedTokens === undefined && projects.length === 1 && usage && usage.usedTokens <= usage.windowTokens*.6
    && usage.windowTokens-usage.usedTokens >= 6500 + Math.min(2048,Math.ceil(usage.windowTokens*.05))
    ? Math.min(historyBoost(storageRoot,projects[0]!.id,intent),
      usage.windowTokens-usage.usedTokens >= 7000 + Math.min(2048,Math.ceil(usage.windowTokens*.05)) ? 1000 : 500) : 0;
  markStage('history');
  const result = packCompact(groups, projects.map(p=>p.id), intent, requestedTokens, calls, start, usage, boost, anchors, experiment);
  markStage('pack');
  return result;
}

// Suggested 1-based inclusive windows. Match the 24-line spacing used for
// secondary hits and never bridge an excerpt already included in this response.
function missingRanges(file: Item) {
  const extra = Array.isArray(file.alsoLines) ? file.alsoLines : [];
  const hits = [file.line, ...extra]
    .filter((n): n is number => Number.isSafeInteger(n) && n > 0).sort((a,b)=>a-b);
  const excerpt = file.excerpt as {startLine:number;endLine:number} | undefined;
  const ranges: [number,number][] = [];
  for (const line of hits) {
    let start = Math.max(1,line-5), end = line+18;
    if (excerpt) {
      if (line < excerpt.startLine) end = Math.min(end,excerpt.startLine-1);
      else if (line > excerpt.endLine) start = Math.max(start,excerpt.endLine+1);
      else continue;
    }
    const last = ranges.at(-1);
    if (last && start <= last[1]+1) last[1] = Math.max(last[1],end);
    else ranges.push([start,end]);
  }
  return ranges;
}

// Keep the first edge in its original shape. Additional [target, line] pairs
// inherit only projectId, source, from and type from that edge.
export function packCompact(groups: Group[], projects: string[], intent: string, explicitTokens?: number,
  calls = 1, start = performance.now(), usage?: WindowSample, boost = 0, anchors?: Map<Item,number[]>, experiment: Experiment = 'A') {
  const automatic = explicitTokens === undefined;
  // Single-project ceilings depend on intent. Only repositories with hits add headroom.
  const base = intent === 'locate' ? 3000 : ['explain','modify','develop'].includes(intent) ? 4500 : 6000;
  const sources = groups.filter(g => g.files.length || g.evidence.length || g.warnings.length).length;
  const original = Math.min(10000, base + boost + (experiment === 'B' ? 1000 : 0) + 1500 * Math.max(0, sources-1));
  const initial = automatic && usage ? sessionLimit(usage, original) : undefined;
  const recovery = initial && (initial.remainingTokens < initial.windowTokens * .05 || initial.adjustedLimit < 500);
  type Field = 'files'|'warnings'|'evidence';
  const count = (field: Field) => groups.reduce((n,g) => n + g[field].length, 0);
  const candidates = count('files') + count('warnings') + count('evidence');
  const next = intent === 'resume' ? 'Confirm task via task_query and task_history'
    : intent === 'release' ? 'Read files and verify Git revision, backup and rollback'
    : intent === 'debug' ? 'Read hits. Use project_search for missing error symbols'
    : ['modify','develop','impact'].includes(intent) ? 'Read hits and check callers and tests before editing'
    : 'Read listed files at indicated lines';
  const isRule = (g: Group, e: Item) => g.rules?.has(e) || e.kind === 'constraint' || e.kind === 'preference';
  const rules = groups.flatMap(g => g.evidence.filter(e => isRule(g,e)));
  // Preserve the top hit's direct edges for debugging, and task state for resumes.
  const priority = new Set<Item>();
  for (const g of groups) for (const item of g.evidence) {
    if (isRule(g,item)) continue;
    if ((intent === 'debug' || intent === 'impact') && item.kind === 'relation' && g.files.length && item.source === g.files[0]?.path
      || (intent === 'resume' || intent === 'release') && (item.kind === 'active' || item.kind === 'completed')) priority.add(item);
  }
  function pack(groupEdges: boolean, limit: number, session = initial) {
    const ceiling = explicitTokens ?? session?.adjustedLimit ?? original;
    const omitted = {files:count('files'), warnings:count('warnings'), evidence:count('evidence')};
    const requestedTokens = explicitTokens ?? Math.min(1000,ceiling);
    const budget = {requestedTokens, usedTokens:requestedTokens, truncated:false, omitted, shortened:0,
      ...(ceiling > original && automatic ? {priorityBoost:ceiling-original} : {}),
      ...(automatic ? {automatic:true} : {}), ...(boost ? {historyBoost:boost} : {}), ...(session ? {session} : {})};
    const metrics = {calls, elapsedMs:0, candidates, returned:0};
    const result = {files:[] as Item[], warningCount:omitted.warnings, warnings:[] as Item[],
      intent, projects, next:recovery ? 'task_checkpoint' : next, evidence:[] as Item[], budget, metrics};

    // The omitted counters only decrease. Reserve digits for elapsed, returned and shortened.
    let remaining = requestedTokens - estimateTokens(JSON.stringify(result)) - 6;
    if (remaining < 0 && recovery) throw new ProjectContextError('CONTEXT_WINDOW_EXHAUSTED','Resume after compaction.');
    // Expand only for content we can actually include, without rerunning retrieval.
    function fits(cost: number) {
      if (cost <= remaining) return true;
      const extra = Math.min(ceiling-budget.requestedTokens,Math.ceil((cost - remaining) / 500) * 500);
      if (remaining + extra < cost) return false;
      budget.requestedTokens += extra;
      remaining += extra;
      return true;
    }
    const edges = new Map<string, Item>();
    let priorityMisses = priority.size;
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
      if (priority.has(item)) priorityMisses--;
      metrics.returned++;
    }
    function include(field: Field, from = 0, end = Math.max(...groups.map(g=>g[field].length)),
      accept?: (group:Group, item:Item) => boolean) {
      for (let i=from;i<end;i++) for (const group of groups) {
        const item = group[field][i];
        if (item && (!accept || accept(group,item))) add(field,item,group.notes?.has(item) ?? false);
      }
    }
    if (recovery) {
      for (const g of groups) for (const e of g.evidence) {
        if (isRule(g,e)) add('evidence',e,false);
      }
      include('warnings');
    }
    if (recovery) for (const kind of ['active','completed']) for (const g of groups) {
      for (const e of g.evidence) if (e.kind === kind) {
        const brief = {...e};
        for (const field of ['goal','summary']) {
          const value = brief[field];
          if (typeof value === 'string' && value.length > 72) brief[field] = Array.from(value).slice(0,71).join('') + '…';
        }
        const before = metrics.returned;
        add('evidence',brief,false);
        if (metrics.returned > before && (brief.goal !== e.goal || brief.summary !== e.summary)) budget.shortened++;
      }
    }
    include('files',0,1);
    if (!recovery) {
      include('warnings');
      include('evidence',0,undefined,isRule);
      if (priority.size) include('evidence',0,undefined,(_,item)=>priority.has(item));
      const ordinary = (g:Group,e:Item) => !isRule(g,e) && !priority.has(e);
      include('evidence',0,3,ordinary);
      include('files',1);
      include('evidence',3,undefined,ordinary);
      if (!result.files.length && intent !== 'resume' && intent !== 'release') {
        result.next = intent === 'debug' ? 'project_search with error symbol' : 'project_find_files';
      } else if (intent !== 'resume' && intent !== 'release' && !result.warningCount) {
        const editing = ['modify','develop','impact'].includes(intent);
        if (omitted.files) result.next = editing ? 'Use project_find_files and check callers and tests' : 'project_find_files for missing paths';
        else if (omitted.evidence || budget.shortened) result.next = editing ? 'Use project_search and check callers and tests' : 'project_search for missing excerpts';
        else if (calls > 1 && (intent === 'locate' || intent === 'explain')) result.next = 'Read hits before another lookup';
      }
      if (omitted.warnings || rules.some(e => !result.evidence.includes(e))) result.next = 'Narrow scope to review safeguards';
    }
    budget.truncated = metrics.returned < candidates;

    const omittedRules = rules.filter(e => !result.evidence.includes(e)).length;
    return {result, omittedRules, priorityMisses};
  }
  let packed = pack(automatic,180);
  // Retry only in memory, only when extra room actually recovers high-value evidence.
  if (initial && usage && projects.length === 1 && initial.remainingTokens >= initial.windowTokens * .4
      && (packed.omittedRules || packed.result.budget.omitted.warnings || packed.priorityMisses)) {
    const expanded = sessionLimit(usage, Math.min(10000,original+1000));
    if (expanded.adjustedLimit > original) {
      const retry = pack(true,180,expanded);
      const misses = (p:typeof packed) => p.omittedRules + p.result.budget.omitted.warnings + p.priorityMisses;
      if (misses(retry) < misses(packed) && retry.omittedRules <= packed.omittedRules
          && retry.result.warnings.length >= packed.result.warnings.length) packed = retry;
    }
  }
  let best = packed.result;
  const session = best.budget.session;
  const ceiling = explicitTokens ?? session?.adjustedLimit ?? original;
  for (const limit of recovery ? [] : automatic ? [100,64,40] : [180,100,64,40]) {
    if (!best.budget.truncated) break;
    if (limit < 180 && !groups.some(g => g.evidence.some(e => g.notes?.has(e)
        && !isRule(g,e) && typeof e.preview === 'string' && e.preview.length > limit))) continue;
    const attempt = pack(true,limit,session).result;
    if (attempt.files.length >= best.files.length && attempt.warnings.length >= best.warnings.length
        && attempt.metrics.returned > best.metrics.returned) best = attempt;
  }

  recordBudget(explicitTokens ?? session?.originalLimit ?? original, ceiling, rules.filter(e => !best.evidence.includes(e)).length, !!recovery);
  const size = () => estimateTokens(JSON.stringify(best));
  // Spend only unused space after packing. Preserve object identity for FileReuse.
  if (automatic && anchors?.size && !recovery && !best.warningCount) {
    for (const file of best.files) {
      const lines = anchors.get(file);
      if (!lines) continue;
      file.alsoLines = lines;
      if (size() > best.budget.requestedTokens) delete file.alsoLines;
    }
  }
  best.metrics.elapsedMs = Math.round(performance.now()-start);
  const safeForExcerpts = !best.warningCount || (!best.budget.omitted.warnings && groups.every(g=>g.warnings.every(w=>historicalOnly(w.message))));
  if (automatic && !recovery && safeForExcerpts &&
      (experiment === 'D' || (!best.budget.truncated && !best.budget.shortened))) {
    attachExcerpts(best.files,intent,file => groups[projects.indexOf(file.projectId)]?.excerpts?.get(String(file.path)),
      best.budget,ceiling,size);
  }
  // Optional guidance cannot evict evidence, increase the budget or override a
  // recovery, safeguard or targeted search action.
  if (automatic && !recovery && best.files.length && !['resume','release'].includes(intent)
      && best.next === next && !best.budget.truncated && !best.budget.shortened) {
    const follow = intent === 'debug' ? ' Search missing error symbols with project_search.'
      : ['modify','develop','impact'].includes(intent) ? ' Check callers and tests before editing.' : '';
    best.next = (best.warningCount ? 'Check warnings. Batch needed reads from current files at hits.'
      : 'Use excerpts first. Batch only missing reads at hits.') + follow;
    if (size()+2 > best.budget.requestedTokens) best.next = next;
    if (safeForExcerpts && (!usage || usage.usedTokens <= usage.windowTokens*.8)) {
      const fallback = best.next;
      best.next = 'Use excerpts first. Batch needed readRanges [first,last] (1-based inclusive).' + follow;
      const top = best.files.slice(0,3);
      for (const file of top) {
        const ranges = missingRanges(file);
        if (!ranges.length) continue;
        file.readRanges = ranges;
        if (size()+2 > best.budget.requestedTokens) delete file.readRanges;
      }
      if (!top.some(file=>file.readRanges)) best.next = fallback;
    }
  }
  while (best.budget.usedTokens !== size()) best.budget.usedTokens = size();
  if (session && best.budget.usedTokens > ceiling) throw new ProjectContextError('CONTEXT_WINDOW_EXHAUSTED','Resume after compaction.');
  return best;
}
