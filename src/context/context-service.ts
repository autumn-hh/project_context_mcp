import type { SqliteDatabase } from "../storage/database.js";
import { markStage, recordRetrieval } from '../monitor/trace.js';
import { recoverScopedHit } from './scoped-recovery.js';
import { fileLimit, retrievalHints } from './retrieval-hints.js';
import type { ProjectRecord } from "../projects/project-service.js";
import { getMemory, type MemoryRecord } from "../memory/memory-service.js";
import { listTasks, type TaskRecord } from "../tasks/task-service.js";
import { rankFiles } from "../search/file-search.js";
import { readSearchRankingSync } from "../search/search-ranking.js";
import { searchProject, type SearchHit } from "../search/search-service.js";
import type { UserMemoryRecord } from "../memory/user-memory-service.js";
import { mentionedTaskIds, taskOverlap, taskTokens as tokens } from "../shared/task-relevance.js";
import { recallMemories } from "../memory/recall-service.js";
import { relatedGraphMemories, type GraphMemoryRecall } from "../memory/graph-service.js";
import { contentMatchesTask, findContentRelations } from "../memory/content-relations.js";
import { recallEntityMemories, type EntityRecallEvidence } from "../memory/knowledge-recall.js";
import { applicationIdentities, applicationTargets, matchedApplications } from './application-scope.js';

type SupportingMemory = Pick<MemoryRecord, "id" | "sourceKind" | "sourceRef" | "confidence">;
type GraphRecallEvidence = Omit<GraphMemoryRecall, "memory"> | {
  fromMemoryId: string;
  viaNodeId: string;
  relation: "content-related";
  sharedTerms: string[];
  excerpts: { source: string; target: string };
  possiblyRelated: true;
};

export interface ContextMemory extends MemoryRecord {
  /** Other active records with exactly the same title, type, conclusion, reason and scope. */
  supportingMemories?: SupportingMemory[];
  graphRecall?: GraphRecallEvidence;
  entityRecall?: EntityRecallEvidence;
  recall?: { matchedTerms: string[]; channels: string[] };
}

export interface ContextSearchHit extends SearchHit {
  reasons?: string[];
  memoryType?: MemoryRecord["type"];
  scope?: string[];
  sourceKind?: string;
  confidence?: number;
  supportingMemories?: SupportingMemory[];
  graphRecall?: GraphRecallEvidence;
  entityRecall?: EntityRecallEvidence;
}

export interface ProjectContext {
  project: Pick<ProjectRecord, "id" | "name" | "rootPath" | "remoteUrl">;
  task: string;
  constraints: ContextMemory[];
  decisions: ContextMemory[];
  lessons: ContextMemory[];
  userMemories: UserMemoryRecord[];
  activeTasks: TaskRecord[];
  relevant: ContextSearchHit[];
  codeRelations: Array<{
    from: string;
    to: string;
    type: string;
    source: string;
    line: number;
  }>;
  warnings: string[];
  budget: { requestedTokens: number; usedTokens: number; truncated: boolean };
}

// Keep implicit MCP/prompt calls bounded while leaving room for task-relevant evidence.
// Callers can still request a larger budget explicitly when they need a full snapshot.
export const DEFAULT_CONTEXT_BUDGET_TOKENS = 3_000;

const MEMORY_CANDIDATE_LIMIT = 64;
const SEARCH_HIT_CANDIDATE_LIMIT = 24;
const TASK_CANDIDATE_LIMIT = 20;
const TASK_CONTEXT_LIMIT = 10;
const CODE_RELATION_SYMBOL_LIMIT = 12;
const CODE_RELATION_LIMIT = 40;

export function buildProjectContext(...args: Parameters<typeof collectProjectContext>): ProjectContext {
  return fitBudget(collectProjectContext(...args).context);
}

export function collectProjectContext(
  db: SqliteDatabase,
  project: ProjectRecord,
  task: string,
  budgetTokens = DEFAULT_CONTEXT_BUDGET_TOKENS,
  userMemories: UserMemoryRecord[] = [],
  semantic: SearchHit[] = [],
  options: {before?: string} = {},
) {
  // Search code and knowledge independently so code hits cannot consume the
  // memory quota. Repository paths require indexed source evidence; explicit
  // external application identities are handled separately below.
  const explicitIds = mentionedTaskIds(task);
  // Imported summaries can have short source references. Only resolve them on explicit review.
  if (!explicitIds.length) {
    const legacy = task.match(/(?:回顾任务|复盘任务|\b(?:review|recap)\s+task)\s*(task_[a-z0-9]+)\b/iu)?.[1];
    if (legacy) explicitIds.push(legacy);
  }
  const recallSummaries = explicitIds.length > 0 || /(?:回顾|复盘|恢复|继续).{0,30}(?:任务|工作)|(?:review|recap|resume|continue)\s+(?:the\s+)?(?:task|work)/iu.test(task);
  const ranking = readSearchRankingSync(project.rootPath);
  const searched = searchProject(db, task, SEARCH_HIT_CANDIDATE_LIMIT, ranking, {
    excludeTaskSummaries: !recallSummaries,
  });
  const codeHits = searched.filter((hit) => hit.kind !== "memory");
  const initialPaths = new Set(codeHits.map(hit => hit.source).filter(Boolean));
  markStage('search');
  const applications=applicationTargets(db,task);
  // Reviewed entity evidence can establish an external application identity,
  // but never bypass a repository file scope. Discover it before lexical filters.
  const entityMatches = recallEntityMemories(db, task, (memory, evidence) => scopeMatches(memory, task, codeHits, evidence));
  const entityEvidence = new Map(entityMatches.items.map(({memory,evidence}) => [memory.id,evidence]));
  for(const {memory,evidence} of entityMatches.items) {
    for(const app of applicationIdentities(memory)) if(app.name===normalizeScopeText(evidence.name)) applications.names.add(app.name);
  }
  const rejected = new Set<string>();
  const recovered = new Map<string, SearchHit>();
  const taskTokens = tokens(task);
  const pending = searched.filter(hit => hit.kind === 'memory')
    .map(hit => getMemory(db, hit.id))
    .filter(memory => memory.type !== 'task-summary' && !applicationIdentities(memory).length &&
      !scopeMatches(memory, task, codeHits, entityEvidence.get(memory.id), applications.names))
    .map(memory => ({memory, overlap: taskOverlap(taskTokens, memory.title)}))
    .sort((a,b) => b.overlap - a.overlap);
  for (const {memory} of pending.slice(0, 3)) {
    const source = recoverScopedHit(db, task, memory);
    if (source && scopeMatches(memory, task, [source], undefined, applications.names)) recovered.set(memory.id, source);
  }
  // Never let a recovered file authorize other memories sharing the same scope.
  const accepts = (memory: MemoryRecord): boolean => {
    if (memory.type === 'task-summary') return recallSummaries && summaryMatches(memory, task, explicitIds);
    if (scopeMatches(memory, task, codeHits, entityEvidence.get(memory.id), applications.names)) return true;
    if (recovered.has(memory.id)) return true;
    rejected.add(memory.id);
    return false;
  };
  const recalled = recallMemories(db, task, { includeTaskSummaries: recallSummaries, accepts });
  const memoryScores = new Map(recalled.map(({ memory, score }) => [memory.id, score]));
  const recallEvidence = new Map(recalled.map(({ memory, matchedTerms, channels }) => [memory.id, {matchedTerms,channels}]));
  // Retain the existing mixed search's fuzzy Latin matches as a fallback.
  for (const hit of searched.filter((item) => item.kind === "memory")) {
    if (!memoryScores.has(hit.id) && accepts(getMemory(db, hit.id))) memoryScores.set(hit.id, hit.score * 0.5);
  }
  const relevantMemoryIds = new Set(memoryScores.keys());
  for(const id of applications.ids) {
    const memory=getMemory(db,id);
    if(accepts(memory)) {
      relevantMemoryIds.add(id);if(!memoryScores.has(id))memoryScores.set(id,0.45);
      const evidence=recallEvidence.get(id);
      recallEvidence.set(id,{matchedTerms:[...new Set([...(evidence?.matchedTerms??[]),...matchedApplications(memory,task)])],
        channels:[...(evidence?.channels??[]),'application-identity']});
    }
  }
  for (const taskId of explicitIds) {
    const ids = db.prepare(`
      SELECT id FROM memories WHERE status = 'active' AND type = 'task-summary' AND source_ref = ?
      ORDER BY updated_at DESC LIMIT 4
    `).all(`task:${taskId}`) as Array<{ id: string }>;
    for (const { id } of ids) {
      relevantMemoryIds.add(id);
      memoryScores.set(id, 1);
    }
  }
  for (const { memory, evidence } of entityMatches.items) {
    relevantMemoryIds.add(memory.id);
    if (!memoryScores.has(memory.id)) memoryScores.set(memory.id, 0.45);
    entityEvidence.set(memory.id, evidence);
  }
  const graphBudget = 4 - entityEvidence.size;
  const graphEvidence = new Map<string, GraphRecallEvidence>();
  const seeds = [...memoryScores.keys()].filter((id) => getMemory(db, id).type !== "task-summary").slice(0, 5);
  const graphMatches = relatedGraphMemories(db, seeds, graphBudget, (memory) => (
    !relevantMemoryIds.has(memory.id) && accepts(memory) && contentMatchesTask(memory, task)
  ));
  for (const { memory, fromMemoryId, viaNodeId, relation } of graphMatches) {
    relevantMemoryIds.add(memory.id);
    memoryScores.set(memory.id, (memoryScores.get(fromMemoryId) ?? 1) * 0.35);
    graphEvidence.set(memory.id, { fromMemoryId, viaNodeId, relation });
  }
  if (graphEvidence.size < graphBudget) {
    const related = findContentRelations(db, seeds, {
      limit: graphBudget - graphEvidence.size, perSeed: 2,
      accepts: (memory) => !relevantMemoryIds.has(memory.id) && accepts(memory) && contentMatchesTask(memory, task),
    });
    for (const relation of related.relations) {
      if (relevantMemoryIds.has(relation.targetMemoryId)) continue;
      relevantMemoryIds.add(relation.targetMemoryId);
      memoryScores.set(relation.targetMemoryId, (memoryScores.get(relation.sourceMemoryId) ?? 1) * 0.2);
      graphEvidence.set(relation.targetMemoryId, {
        fromMemoryId: relation.sourceMemoryId, viaNodeId: `memory:${relation.sourceMemoryId}`,
        relation: "content-related", sharedTerms: relation.sharedTerms,
        excerpts: relation.excerpts, possiblyRelated: true,
      });
    }
  }
  const memories: ContextMemory[] = memoryCandidates(db, relevantMemoryIds, recallSummaries).map((memory) => ({
    ...memory, ...(graphEvidence.has(memory.id) ? { graphRecall: graphEvidence.get(memory.id)! } : {}),
    ...(recallEvidence.has(memory.id) ? { recall:recallEvidence.get(memory.id)! } : {}),
    ...(entityEvidence.has(memory.id) ? { entityRecall: entityEvidence.get(memory.id)! } : {}),
  }));
  // Scope checks and tokenization are invariant for this request. Avoid repeating
  // them in every comparator and again for each category after grouping.
  const scores = new Map<string,number>();
  const scoreAccepted = (memory: MemoryRecord): number => {
    if (memory.type === "task-summary") {
      return recallSummaries && summaryMatches(memory, task, explicitIds) ? 100 : Number.NEGATIVE_INFINITY;
    }
    return (memoryScores.get(memory.id) ?? 0) * 100 + (memory.scope.length ? 1 : 0)
      + taskOverlap(taskTokens, `${memory.title} ${memory.content} ${memory.scope.join(" ")}`);
  };
  const descriptiveQuery = /[一-龥]{4}/.test(task);
  const accepted = memories.filter(memory => {
    if (!accepts(memory)) return false;
    if (!descriptiveQuery || memory.type === 'constraint' || memory.type === 'task-summary'
      || memory.entityRecall || memory.graphRecall || applications.ids.includes(memory.id)) return true;
    // Preserve short queries and scoped evidence. A lone generic term in a
    // global note is weak evidence for a longer conversational request.
    const matched = memory.recall?.matchedTerms ?? [];
    if (!memory.scope.length && taskTokens.length >= 6 && matched.length === 1 &&
        /^(记忆|检索|本地|配置|用户|关联|来源|知识|数据|windows)$/i.test(matched[0]!)) return false;
    return !matched.length || matched.some(term => !/^(web|ui|api|mcp)$/i.test(term));
  });
  for (const memory of accepted) scores.set(memory.id,scoreAccepted(memory));
  const rankMemory = (memory: MemoryRecord) => scores.get(memory.id)!;
  const ranked = groupIdenticalMemories(accepted.sort((a, b) => (
    rankMemory(b) - rankMemory(a) || b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id)
  )));
  const staleCount = count(db, "SELECT COUNT(*) AS count FROM memories WHERE status IN ('stale', 'conflicted')");
  const failedIndexCount = count(db, "SELECT COUNT(*) AS count FROM index_runs WHERE status = 'failed'");
  const warnings: string[] = [];
  const latestRun = db.prepare(
    "SELECT status, errors_json <> '[]' AS partial FROM index_runs ORDER BY started_at DESC, id DESC LIMIT 1",
  ).get() as {status: string; partial: number} | undefined;
  if (latestRun?.status === 'completed' && latestRun.partial) {
    warnings.push('Latest index completed with errors. Check project_health and verify affected files before relying on search results.');
  }
  if (staleCount > 0) warnings.push(`${staleCount} memories are stale or conflicted and require review.`);
  if (staleCount > 0) {
    const review = recallMemories(db, task, {
      limit: 3, needsReview: true, includeTaskSummaries: recallSummaries, accepts,
    });
    if (review.length) warnings.push(`Task-related memories excluded pending review: ${
      review.map(({ memory }) => `${memory.id} (${memory.status})`).join(", ")
    }.`);
  }
  if (failedIndexCount > 0) {
    const latest=db.prepare("SELECT status,started_at FROM index_runs WHERE status IN ('completed','failed') ORDER BY started_at DESC,id DESC LIMIT 1").get() as {status:string;started_at:string}|undefined;
    warnings.push(latest?.status==='completed'
      ? `${failedIndexCount} historical index failures are retained; latest finished run completed (${latest.started_at}). Historical failures alone do not establish current index damage.`
      : `${failedIndexCount} index runs failed; latest finished run failed. Project search may be incomplete.`);
  }
  if(applications.truncated) warnings.push('Application identity inventory reached its limit; specify the application scope or reviewed alias for ambiguous queries.');

  if (entityMatches.truncated) warnings.push("Entity recall reached its bounded inventory or result limit; some confirmed knowledge was omitted. Use the entity graph to inspect it.");
  // Expanded matches inform code navigation only, after all memory scope checks.
  markStage('memory');
  const hints = retrievalHints(db, task, ranked.filter(m => relevantMemoryIds.has(m.id)), options.before);
  const files = rankFiles(db, task, options.before ? codeHits : [...codeHits, ...recovered.values()],
    fileLimit(task,budgetTokens), ranking, semantic, hints).ranked;
  markStage('search');
  const context: ProjectContext = {
    project: { id: project.id, name: project.name, rootPath: project.rootPath, remoteUrl: project.remoteUrl },
    task,
    constraints: ranked.filter((memory) => (
      memory.type === "constraint" && (memory.scope.length === 0 || rankMemory(memory) > 0)
    )).slice(0, 20),
    decisions: ranked.filter((memory) => memory.type === "decision" && rankMemory(memory) > 0).slice(0, 15),
    lessons: ranked.filter(
      (memory) => (memory.type === "lesson" || memory.type === "issue"
        || (memory.type === "task-summary" && recallSummaries && summaryMatches(memory, task, explicitIds)))
        && rankMemory(memory) > 0,
    ).slice(0, 10),
    userMemories: rankUserMemories(userMemories, task).slice(0, 50),
    activeTasks: rankTasks(listTasks(db, "in_progress", TASK_CANDIDATE_LIMIT), taskTokens).slice(0, TASK_CONTEXT_LIMIT),
    relevant: [],
    codeRelations: [],
    warnings,
    budget: { requestedTokens: budgetTokens, usedTokens: 0, truncated: false },
  };
  const selectedIds = new Set([...context.constraints, ...context.decisions, ...context.lessons].map((item) => item.id));
  context.relevant = [
    ...ranked.filter((memory) => rankMemory(memory) > 0 && !selectedIds.has(memory.id)).map((memory): ContextSearchHit => ({
      kind: "memory", id: memory.id, title: memory.title, content: memory.content,
      source: memory.sourceRef, startLine: null, score: memoryScores.get(memory.id) ?? 0,
      status: memory.status, memoryType: memory.type, scope: memory.scope,
      sourceKind: memory.sourceKind, confidence: memory.confidence,
      ...(memory.supportingMemories ? { supportingMemories: memory.supportingMemories } : {}),
      ...(memory.graphRecall ? { graphRecall: memory.graphRecall } : {}),
      ...(memory.entityRecall ? { entityRecall: memory.entityRecall } : {}),
      ...(memory.recall ? { recall: memory.recall } : {}),
    })),
    ...files.flatMap(({ hits, score, reasons }) =>
      hits[0] ? [{ ...hits[0], score, reasons }] : []),
  ].sort((a, b) => b.score - a.score).slice(0, SEARCH_HIT_CANDIDATE_LIMIT);
  markStage('memory');
  context.codeRelations = relatedCode(db, files.flatMap(file => file.hits));
  const selected = [...selectedIds, ...context.relevant.filter(hit => hit.kind === 'memory').map(hit => hit.id)];
  recordRetrieval({initialFiles: initialPaths.size, addedFiles: files.filter(file => !initialPaths.has(file.path)).length,
    scopeRejected: rejected.size, scopeRecovered: selected.filter(id => recovered.has(id)).length,
    selectedMemories: selected.length});
  markStage('relations');
  return { context, files };
}

function fitBudget(context: ProjectContext): ProjectContext {
  const copy: ProjectContext = structuredClone(context);
  // Personal rules must not consume the budget reserved for project knowledge.
  const userBudget = Math.floor(copy.budget.requestedTokens * 0.2);
  const selectedUserMemories: UserMemoryRecord[] = [];
  for (const memory of copy.userMemories) {
    if (estimateTokens(JSON.stringify([...selectedUserMemories, memory])) <= userBudget) {
      selectedUserMemories.push(memory);
    } else {
      copy.budget.truncated = true;
    }
  }
  copy.userMemories = selectedUserMemories;
  copy.budget.usedTokens = estimateTokens(JSON.stringify(copy));
  if (copy.budget.usedTokens <= copy.budget.requestedTokens) return copy;
  copy.budget.truncated = true;
  // Keep the representative's source intact; extra duplicate provenance is
  // optional under a tight budget, just like other omitted context records.
  for (const item of [...copy.constraints, ...copy.decisions, ...copy.lessons, ...copy.relevant]) {
    while (copy.budget.usedTokens > copy.budget.requestedTokens && item.supportingMemories?.length) {
      item.supportingMemories.pop();
      if (!item.supportingMemories.length) delete item.supportingMemories;
      copy.budget.usedTokens = estimateTokens(JSON.stringify(copy));
    }
  }
  const groups = [
    { items: copy.activeTasks, reserve: 0 },
    { items: copy.userMemories, reserve: 0 },
    { items: copy.lessons, reserve: 1 },
    { items: copy.relevant, reserve: 2 },
    { items: copy.codeRelations, reserve: 2 },
    { items: copy.decisions, reserve: 2 },
    { items: copy.constraints, reserve: 2 },
  ];
  for (const { items, reserve } of groups) {
    while (copy.budget.usedTokens > copy.budget.requestedTokens && items.length > reserve) {
      items.pop();
      copy.budget.usedTokens = estimateTokens(JSON.stringify(copy));
    }
  }
  while (copy.budget.usedTokens > copy.budget.requestedTokens) {
    const target = longestTruncatableString(copy);
    if (!target || target.value.length <= 32) break;
    target.set(`${target.value.slice(0, Math.max(16, Math.floor(target.value.length * 0.7)))}...`);
    copy.budget.usedTokens = estimateTokens(JSON.stringify(copy));
  }
  // Tiny explicit budgets can be smaller than record metadata alone. Keep project
  // decisions/constraints until other categories have been exhausted.
  for (const { items } of groups) {
    while (copy.budget.usedTokens > copy.budget.requestedTokens && items.length) {
      items.pop();
      copy.budget.usedTokens = estimateTokens(JSON.stringify(copy));
    }
  }
  return copy;
}

export function estimateTokens(value: string): number {
  let cjk = 0;
  for (const character of value) {
    if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(character)) cjk += 1;
  }
  return Math.ceil(cjk + (value.length - cjk) / 4);
}

function longestTruncatableString(context: ProjectContext): {
  value: string;
  set: (value: string) => void;
} | null {
  const candidates: Array<{ value: string; set: (value: string) => void }> = [];
  for (const hit of context.relevant) {
    candidates.push({ value: hit.content, set: (value) => { hit.content = value; } });
  }
  for (const memory of [...context.constraints, ...context.decisions, ...context.lessons]) {
    candidates.push({ value: memory.content, set: (value) => { memory.content = value; } });
    if (memory.reason) candidates.push({ value: memory.reason, set: (value) => { memory.reason = value; } });
  }
  for (const memory of context.userMemories) {
    candidates.push({ value: memory.content, set: (value) => { memory.content = value; } });
    if (memory.reason) candidates.push({ value: memory.reason, set: (value) => { memory.reason = value; } });
  }
  for (const task of context.activeTasks) {
    candidates.push({ value: task.goal, set: (value) => { task.goal = value; } });
    if (task.checkpoint.summary) {
      candidates.push({ value: task.checkpoint.summary, set: (value) => { task.checkpoint.summary = value; } });
    }
    for (const values of [
      task.checkpoint.completed, task.checkpoint.next, task.checkpoint.changedFiles,
      task.checkpoint.blockers, task.checkpoint.risks,
    ]) {
      values.forEach((value, index) => candidates.push({ value, set: (next) => { values[index] = next; } }));
    }
  }
  return candidates.sort((a, b) => b.value.length - a.value.length)[0] ?? null;
}

function relatedCode(db: SqliteDatabase, hits: SearchHit[]): ProjectContext["codeRelations"] {
  const symbolIds = hits.filter((hit) => hit.kind === "symbol").map((hit) => hit.id).slice(0, CODE_RELATION_SYMBOL_LIMIT);
  if (symbolIds.length === 0) return [];
  const placeholders = symbolIds.map(() => "?").join(", ");
  return db.prepare(`
    SELECT r.from_name, r.to_name, r.relation_type, r.source_path, r.start_line
    FROM relations r WHERE r.from_symbol_id IN (${placeholders})
    UNION ALL
    SELECT r.from_name, r.to_name, r.relation_type, r.source_path, r.start_line
    FROM relations r JOIN relation_targets t ON t.relation_id=r.id
    WHERE t.to_symbol_id IN (${placeholders}) AND r.from_symbol_id NOT IN (${placeholders})
    ORDER BY source_path, start_line LIMIT ${CODE_RELATION_LIMIT}
  `).all(...symbolIds,...symbolIds,...symbolIds).map((row) => {
    const item = row as {
      from_name: string; to_name: string; relation_type: string; source_path: string; start_line: number;
    };
    return {
      from: item.from_name, to: item.to_name, type: item.relation_type,
      source: item.source_path, line: item.start_line,
    };
  });
}

function memoryCandidates(db: SqliteDatabase, relevantMemoryIds: Set<string>, recallSummaries: boolean): MemoryRecord[] {
  const candidates = new Map<string, MemoryRecord>();
  for (const memoryId of relevantMemoryIds) {
    try {
      const memory = getMemory(db, memoryId);
      if (memory.status === "active" && (memory.type !== "task-summary" || recallSummaries)) {
        candidates.set(memoryId, memory);
      }
    } catch {
      // A concurrent status update can remove a search hit before it is read.
    }
  }
  // Reserve candidates by type before LIMIT so recent execution summaries cannot
  // hide older project-wide decisions or constraints. Search fills relevant gaps.
  for (const [types, limit] of [
    [["constraint"], 16], [["decision"], 16], [["lesson", "issue"], 8],
  ] as const) {
    const ids = db.prepare(`
      SELECT id FROM memories WHERE status = 'active'
        AND type IN (${types.map(() => "?").join(", ")})
      ORDER BY updated_at DESC, id LIMIT ?
    `).all(...types, limit) as Array<{ id: string }>;
    for (const { id } of ids) {
      if (candidates.size >= MEMORY_CANDIDATE_LIMIT) break;
      candidates.set(id, getMemory(db, id));
    }
  }
  return [...candidates.values()];
}

export function scopeMatches(memory: MemoryRecord, task: string, relevant: SearchHit[], entity?: EntityRecallEvidence, targetApplications: ReadonlySet<string> = new Set()): boolean {
  if (memory.scope.length === 0) return true;
  const identities=applicationIdentities(memory);
  if(identities.length && targetApplications.size && !identities.some(app=>targetApplications.has(app.name))) return false;
  const normalizedTask = normalizeScopeText(task);
  const taskTokens = tokens(task);
  const explicitPaths = normalizedTask.match(/(?:[a-z]:\/|\/)?(?:[\p{L}\p{N}_@.$~+-]+\/)+[\p{L}\p{N}_@.$~+-]+/gu) ?? [];
  return memory.scope.some((scope) => {
    const normalizedScope = normalizeScopeText(scope);
    if (!normalizedScope) return false;
    if (normalizedScope.startsWith('external-local-app:')) {
      if (explicitPaths.length) return false;
      return matchedApplications(memory,task).length>0
        || !!entity && identities.some(app=>normalizeScopeText(entity.name)===app.name);
    }
    // An explicit file/directory target takes precedence over fuzzy word matches
    // and incidental search hits. "src/storagex" is not inside "src/storage".
    if (explicitPaths.length && (normalizedScope.includes('/') || /\.[a-z0-9]+$/u.test(normalizedScope)
        || relevant.some(hit => hit.kind !== 'memory' && hit.source && normalizeScopeText(hit.source).startsWith(normalizedScope + '/')))) {
      return explicitPaths.some(path => pathMatchesScope(path, normalizedScope));
    }
    if (!normalizedScope.includes("/") && taskTokens.includes(normalizedScope)) return true;
    const identifier=normalizedScope.split('/').at(-1)!;
    if(identifier.includes('_') && /^[a-z0-9_]+$/u.test(identifier)) return taskTokens.includes(identifier);
    const scopeTokens = [...normalizedScope.split(/[\\/._-]+/u), ...tokens(normalizedScope)].filter((token) => (
      token.length >= 3 && !SCOPE_STOP_WORDS.has(token)
    ));
    if (scopeTokens.some((scopeToken) => taskTokens.some((taskToken) => (
      taskToken === scopeToken
      || taskToken.startsWith(scopeToken)
      || scopeToken.startsWith(taskToken)
    )))) return true;
    return relevant.some((hit) => {
      if (hit.kind === "memory" || !hit.source) return false;
      const source = normalizeScopeText(hit.source);
      return pathMatchesScope(source, normalizedScope);
    });
  });
}

function pathMatchesScope(path: string, scope: string): boolean {
  const source = path.replace(/^\.\//u, "").replace(/\/+$/u, "");
  const target = scope.replace(/^\.\//u, "").replace(/\/+$/u, "");
  if (!source || !target) return false;
  return source === target || source.startsWith(`${target}/`)
    || (/^(?:[a-z]:)?\//u.test(source) && (source.endsWith(`/${target}`) || source.includes(`/${target}/`)))
    || (/^(?:[a-z]:)?\//u.test(target) && target.endsWith(`/${source}`));
}

function groupIdenticalMemories(memories: ContextMemory[]): ContextMemory[] {
  const groups = new Map<string, ContextMemory>();
  for (const memory of memories) {
    // Deliberately exact: do not normalize case, punctuation, numbers, negation,
    // code whitespace or reasons. Different scopes and types remain distinct.
    // Task summaries describe separate executions and must not be consolidated.
    const key = memory.type === "task-summary" ? memory.id
      : JSON.stringify([memory.type, memory.title, memory.content, memory.reason, [...new Set(memory.scope)].sort()]);
    const existing = groups.get(key);
    if (!existing) groups.set(key, { ...memory });
    else {
      (existing.supportingMemories ??= []).push({
        id: memory.id, sourceKind: memory.sourceKind, sourceRef: memory.sourceRef, confidence: memory.confidence,
      });
    }
  }
  return [...groups.values()];
}

function normalizeScopeText(value: string): string {
  return value.normalize("NFKC").replaceAll("\\", "/").toLowerCase().trim();
}

const SCOPE_STOP_WORDS = new Set([
  "src", "lib", "app", "test", "tests", "docs", "dist", "build",
  "ts", "tsx", "js", "jsx", "mjs", "cjs",
]);

function rankTasks(tasks: TaskRecord[], taskTokens: string[]): TaskRecord[] {
  const score = (task: TaskRecord): number => {
    const text = JSON.stringify(task).toLowerCase();
    return taskTokens.filter((token) => text.includes(token)).length;
  };
  return tasks.sort((a, b) => score(b) - score(a) || b.updatedAt.localeCompare(a.updatedAt));
}

function summaryMatches(memory: MemoryRecord, task: string, explicitIds: string[]): boolean {
  if (explicitIds.length) return explicitIds.some((id) => memory.sourceRef === `task:${id}`);
  const title = memory.title.replace(/^Review task-summary from task:\s*/iu, "").toLowerCase();
  if (title.length >= 12 && task.toLowerCase().includes(title)) return true;
  const text = `${memory.title} ${memory.content}`.toLowerCase();
  return taskOverlap(tokens(task), text) >= 2;
}

function rankUserMemories(memories: UserMemoryRecord[], task: string): UserMemoryRecord[] {
  const taskTokens = tokens(task);
  const score = (memory: UserMemoryRecord): number => {
    const text = `${memory.title} ${memory.content} ${memory.scopeRef ?? ""}`.toLowerCase();
    const relevance = taskOverlap(taskTokens, text);
    const scopeWeight = memory.scopeLevel === "user" ? 1 : 10;
    const constraintWeight = memory.type === "constraint" ? 5 : 0;
    return relevance * 100 + scopeWeight + constraintWeight;
  };
  return memories.filter((memory) => {
    const text = `${memory.title} ${memory.content} ${memory.scopeRef ?? ""}`.normalize("NFKC").toLowerCase();
    return memory.status === "active" && memory.type !== "task-summary"
      && taskOverlap(taskTokens, text) > 0;
  }).sort((a, b) => score(b) - score(a));
}

function count(db: SqliteDatabase, sql: string): number {
  return (db.prepare(sql).get() as { count: number }).count;
}
