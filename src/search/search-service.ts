import type { SqliteDatabase } from "../storage/database.js";
import { matchingNgramItems, type SearchItemKind } from "./ngram-index.js";
import { rrfMerge, type FusedItem } from "./rank-fusion.js";
import { DEFAULT_SEARCH_RANKING, type SearchRankingSettings } from "./search-ranking.js";
import { recallMemories } from '../memory/recall-service.js';

export interface SearchHit {
  kind: "chunk" | "memory" | "symbol";
  id: string;
  title: string;
  content: string;
  source: string | null;
  startLine: number | null;
  score: number;
  status: string | null;
  recall?: { matchedTerms: string[]; channels: string[] };
  related?: boolean;
  matchType?: 'approximate';
}

export interface SearchOptions {
  excludeTaskSummaries?: boolean;
  codeOnly?: boolean;
}

interface ScoredHit {
  hit: SearchHit;
  score: number;
}

const SYMBOL_FUSION_WEIGHT = 1.25;
const GRAPH_MAX_HOP = 2;
const GRAPH_DECAY = 0.65;
const GRAPH_MIN_SCORE = 0.12;
const GRAPH_MAX_NODES = 200;
const MAX_RELATED_RESULTS = 4;
const GRAPH_RELATION_WEIGHTS: Record<string, number> = {
  CALLS: 1,
  IMPORTS: 0.85,
  EXTENDS: 0.75,
  IMPLEMENTS: 0.75,
};

export function searchProject(
  db: SqliteDatabase,
  query: string,
  limit = 20,
  ranking: SearchRankingSettings = DEFAULT_SEARCH_RANKING,
  options: SearchOptions = {},
): SearchHit[] {
  if (!Number.isFinite(limit) || limit <= 0) return [];
  const ftsQuery = toFtsQuery(query);
  if (!ftsQuery) return [];
  const copy = copyPathMatcher(query);
  const perKind = Math.max(limit * 3, 20);
  const chunks = db.prepare(`
    SELECT c.id, c.source_path, c.content, c.start_line, bm25(chunks_fts, 0, 2, 1) AS rank
    FROM chunks_fts
    JOIN chunks c ON c.id = chunks_fts.chunk_id
    WHERE chunks_fts MATCH ?
    ORDER BY rank, c.id LIMIT ?
  `).all(ftsQuery, perKind) as Array<{
    id: string; source_path: string; content: string; start_line: number; rank: number;
  }>;
  const memories = options.codeOnly ? [] : db.prepare(`
    SELECT m.id, m.title, m.content, m.source_ref, m.status, bm25(memories_fts, 0, 2, 1, 0.5) AS rank
    FROM memories_fts
    JOIN memories m ON m.id = memories_fts.memory_id
    WHERE memories_fts MATCH ? AND m.status = 'active'
      ${options.excludeTaskSummaries ? "AND m.type <> 'task-summary'" : ""}
    ORDER BY rank, m.id LIMIT ?
  `).all(ftsQuery, perKind) as Array<{
    id: string; title: string; content: string; source_ref: string | null; status: string; rank: number;
  }>;
  const symbols = db.prepare(`
    SELECT s.id, s.name, s.qualified_name, s.kind, s.signature, s.source_path, s.start_line,
           bm25(symbols_fts, 0, 5, 2, 1) AS rank
    FROM symbols_fts
    JOIN symbols s ON s.id = symbols_fts.symbol_id
    WHERE symbols_fts MATCH ?
    ORDER BY rank, s.id LIMIT ?
  `).all(ftsQuery, perKind) as Array<{
    id: string; name: string; qualified_name: string; kind: string; signature: string | null;
    source_path: string; start_line: number; rank: number;
  }>;

  const exact = [
    ...symbols.map((row): SearchHit => ({
      kind: "symbol", id: row.id, title: `${row.kind} ${row.qualified_name}`,
      content: row.signature ?? row.name, source: row.source_path, startLine: row.start_line,
      score: normalizeRank(row.rank) + 0.25, status: null,
    })),
    ...chunks.map((row): SearchHit => ({
      kind: "chunk", id: row.id, title: row.source_path, content: row.content,
      source: row.source_path, startLine: row.start_line, score: normalizeRank(row.rank), status: null,
    })),
    ...memories.map((row): SearchHit => ({
      kind: "memory", id: row.id, title: row.title, content: row.content,
      source: row.source_ref, startLine: null, score: normalizeRank(row.rank), status: row.status,
    })),
  ].sort((a, b) => b.score - a.score);
  const fuzzy = matchingNgramItems(db, query, Math.max(limit * 4, 20), options)
    .map((item) => ngramHit(db, item.kind, item.id, item.coverage, query))
    .filter((hit): hit is SearchHit => hit !== null);
  const symbolExact = exact.filter((hit) => isExactSymbolMatch(hit, query));
  const knowledge = options.codeOnly ? [] : recallMemories(db, query, { limit: Math.min(64, perKind), includeTaskSummaries: !options.excludeTaskSummaries })
    .map(({memory, score, matchedTerms, channels}): SearchHit => ({ kind:'memory', id:memory.id, title:memory.title,
      content:memory.content, source:memory.sourceRef, startLine:null, status:memory.status, score, recall:{matchedTerms,channels} }));
  const knowledgeById = new Map(knowledge.map(hit => [hit.id, hit]));
  const fused = rrfMerge(
    [
      { items: exact },
      { items: fuzzy },
      { items: symbolExact, weight: SYMBOL_FUSION_WEIGHT },
      { items: knowledge, weight: 1.5 },
    ],
    (hit) => hit.id,
  ).map(({ item, score }) => ({
    item: knowledgeById.get(item.id) ?? item,
    score: score * relevanceWeight(item, ranking) * (item.kind !== "memory" && copy(item.source) ? 0.25 : 1),
  })).sort((a, b) => b.score - a.score || a.item.id.localeCompare(b.item.id));
  const direct = normalizeFusionScores(fused);
  const directIds = new Set(direct.map(({ hit }) => hit.id));
  const related = graphRelatedHits(db, direct.slice(0, 20), ranking, copy)
    .filter(({ hit }) => !directIds.has(hit.id));
  const relatedLimit = Math.min(MAX_RELATED_RESULTS, Math.floor(limit / 4));
  const selectedRelated = related.slice(0, relatedLimit);
  const directLimit = Math.max(0, limit - selectedRelated.length);
  const exactIds = options.codeOnly ? new Set(exact.map(hit => hit.id)) : undefined;
  return [
    ...direct.slice(0, directLimit).map(({ hit }) => exactIds && !exactIds.has(hit.id)
      ? { ...hit, matchType: 'approximate' as const } : hit),
    ...selectedRelated.map(({ hit, score }) => ({ ...hit, score, ...(options.codeOnly && { related: true }) })),
  ];
}

function normalizeFusionScores(fused: Array<FusedItem<SearchHit>>): ScoredHit[] {
  const maximum = fused[0]?.score ?? 1;
  return fused.map(({ item, score }) => ({
    hit: { ...item, score: score / maximum },
    score: score / maximum,
  }));
}

function graphRelatedHits(db: SqliteDatabase, seeds: ScoredHit[], ranking: SearchRankingSettings, copy: ReturnType<typeof copyPathMatcher>): ScoredHit[] {
  const symbolSeeds = seeds
    .filter(({ hit }) => hit.kind === "symbol")
    .map(({ hit, score }) => ({ id: hit.id, score }))
    .slice(0, 20);
  if (symbolSeeds.length === 0) return [];

  const seedIds = new Set(symbolSeeds.map((seed) => seed.id));
  const best = new Map<string, { score: number; hop: number }>();
  for (const seed of symbolSeeds) best.set(seed.id, { score: seed.score, hop: 0 });

  let frontier = symbolSeeds;
  for (let hop = 1; hop <= GRAPH_MAX_HOP && frontier.length > 0; hop += 1) {
    const rows = graphNeighbors(db, frontier.map((item) => item.id));
    const frontierScores = new Map(frontier.map((item) => [item.id, item.score]));
    const next: Array<{ id: string; score: number }> = [];
    for (const row of rows) {
      if (seedIds.has(row.id)) continue;
      const weight = GRAPH_RELATION_WEIGHTS[row.relationType] ?? 0.5;
      const parentScore = Math.max(frontierScores.get(row.fromId) ?? 0, frontierScores.get(row.toId) ?? 0);
      if (parentScore === 0) continue;
      const score = parentScore * GRAPH_DECAY * weight;
      if (score < GRAPH_MIN_SCORE) continue;
      const previous = best.get(row.id);
      if (previous && previous.score >= score) continue;
      if (!previous && best.size >= GRAPH_MAX_NODES) break;
      best.set(row.id, { score, hop });
      if (best.size < GRAPH_MAX_NODES) next.push({ id: row.id, score });
    }
    frontier = next;
    if (best.size >= GRAPH_MAX_NODES) break;
  }

  return [...best.entries()]
    .filter(([id]) => !seedIds.has(id))
    .map(([id, info]) => ({ hit: ngramHit(db, "symbol", id, 0, ""), score: info.score }))
    .filter((item): item is { hit: SearchHit; score: number } => item.hit !== null)
    .map(({ hit, score }) => {
      const adjustedScore = score * relevanceWeight(hit, ranking) * (copy(hit.source) ? 0.25 : 1);
      return { hit: { ...hit, score: adjustedScore }, score: adjustedScore };
    })
    .sort((a, b) => b.score - a.score || a.hit.id.localeCompare(b.hit.id));
}

interface GraphNeighbor {
  id: string;
  relationType: string;
  fromId: string;
  toId: string;
}

function graphNeighbors(db: SqliteDatabase, symbolIds: string[]): GraphNeighbor[] {
  if (symbolIds.length === 0) return [];
  const placeholders = symbolIds.map(() => "?").join(", ");
  const direct = db.prepare(`
    SELECT target.to_symbol_id AS id, relation.relation_type AS relationType,
           relation.from_symbol_id AS fromId, target.to_symbol_id AS toId
    FROM relations relation
    JOIN relation_targets target ON target.relation_id = relation.id
    WHERE relation.from_symbol_id IN (${placeholders}) AND target.to_symbol_id IS NOT NULL
    UNION ALL
    SELECT relation.from_symbol_id AS id, relation.relation_type AS relationType,
           relation.from_symbol_id AS fromId, target.to_symbol_id AS toId
    FROM relation_targets target
    JOIN relations relation ON relation.id = target.relation_id
    WHERE target.to_symbol_id IN (${placeholders}) AND relation.from_symbol_id IS NOT NULL
    ORDER BY id, relationType, fromId, toId LIMIT ${GRAPH_MAX_NODES * 4}
  `).all(...symbolIds, ...symbolIds) as GraphNeighbor[];

  // IMPORTS connects file-level scopes. Start from frontier IDs in both directions
  // so indexed source/target lookups never materialize the whole symbol graph.
  const imports = db.prepare(`
    SELECT target.id AS id, 'IMPORTS' AS relationType, source.id AS fromId, target.id AS toId
    FROM symbols source
    JOIN relations relation ON relation.source_path = source.source_path AND relation.relation_type = 'IMPORTS'
    JOIN relation_targets resolved ON resolved.relation_id = relation.id
    JOIN symbols target ON target.source_path = resolved.to_source_path
    WHERE source.id IN (${placeholders})
      AND (relation.from_symbol_id IS NULL OR relation.from_symbol_id = source.id)
    UNION ALL
    SELECT source.id AS id, 'IMPORTS' AS relationType, source.id AS fromId, target.id AS toId
    FROM symbols target
    JOIN relation_targets resolved ON resolved.to_source_path = target.source_path
    JOIN relations relation ON relation.id = resolved.relation_id AND relation.relation_type = 'IMPORTS'
    JOIN symbols source ON source.source_path = relation.source_path
    WHERE target.id IN (${placeholders})
      AND (relation.from_symbol_id IS NULL OR relation.from_symbol_id = source.id)
    ORDER BY id, fromId, toId LIMIT ${GRAPH_MAX_NODES * 4}
  `).all(...symbolIds, ...symbolIds) as GraphNeighbor[];
  return [...direct, ...imports]
    .sort((a, b) => a.id.localeCompare(b.id)
      || a.relationType.localeCompare(b.relationType)
      || a.fromId.localeCompare(b.fromId)
      || a.toId.localeCompare(b.toId));
}

function ngramHit(
  db: SqliteDatabase,
  kind: SearchItemKind,
  id: string,
  coverage: number,
  query: string,
): SearchHit | null {
  const score = 0.25 + Math.min(1, coverage) * 0.6;
  if (kind === "chunk") {
    const row = db.prepare("SELECT source_path, content, start_line FROM chunks WHERE id = ?").get(id) as
      { source_path: string; content: string; start_line: number } | undefined;
    return row ? {
      kind, id, title: row.source_path, content: row.content, source: row.source_path,
      startLine: row.start_line, score, status: null,
    } : null;
  }
  if (kind === "symbol") {
    const row = db.prepare(
      "SELECT name, qualified_name, kind, signature, source_path, start_line FROM symbols WHERE id = ?",
    ).get(id) as {
      name: string; qualified_name: string; kind: string; signature: string | null;
      source_path: string; start_line: number;
    } | undefined;
    return row ? {
      kind, id, title: `${row.kind} ${row.qualified_name}`, content: row.signature ?? row.name,
      source: row.source_path,
      startLine: row.start_line,
      score: Math.min(1, score + (normalizedIdentifier(row.name) === normalizedIdentifier(query) ? 0.25 : 0.05)),
      status: null,
    } : null;
  }
  const row = db.prepare(`
    SELECT title, content, source_ref, status FROM memories
    WHERE id = ? AND status = 'active'
  `).get(id) as { title: string; content: string; source_ref: string | null; status: string } | undefined;
  return row ? {
    kind, id, title: row.title, content: row.content, source: row.source_ref,
    startLine: null, score, status: row.status,
  } : null;
}

function normalizedIdentifier(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}_]/gu, "");
}

function isExactSymbolMatch(hit: SearchHit, query: string): boolean {
  if (hit.kind !== "symbol") return false;
  const symbolName = normalizedIdentifier(hit.title.split("#").at(-1) ?? "");
  if (!symbolName) return false;
  return query
    .trim()
    .split(/\s+/)
    .map(normalizedIdentifier)
    .some((token) => token === symbolName);
}

/**
 * Keep broad retrieval coverage while putting application code ahead of
 * generated/static and third-party resources in the final ranking.
 */
function relevanceWeight(hit: SearchHit, ranking: SearchRankingSettings): number {
  if (hit.kind === "memory") return ranking.memory;
  if (hit.kind === "symbol") return isLowRelevancePath(hit.source) ? ranking.lowRelevanceSymbol : ranking.businessSymbol;
  return isLowRelevancePath(hit.source) ? ranking.lowRelevanceChunk : ranking.businessChunk;
}

// Restrict generic folder names to the project root, so src/output remains business code.
export function copyPathMatcher(query: string) {
  const request = query.toLowerCase().replaceAll("\\", "/");
  const wantsBackup = /备份|快照|基线|\b(?:backups?|baseline)\b/u.test(request);
  const wantsOutput = /运行副本|构建产物|输出目录|\b(?:output|webapps|catalina)\b/u.test(request);
  return (source: string | null): boolean => {
    if (!source) return false;
    const path = source.toLowerCase().replaceAll("\\", "/");
    if (path.startsWith("output/")) return !wantsOutput && !(wantsBackup && /[/](?:backups?|baseline)[/]/u.test(path));
    return !wantsBackup && /^backups?[/]/u.test(path);
  };
}

function isLowRelevancePath(source: string | null): boolean {
  if (!source) return false;
  const path = source.replaceAll("\\", "/").toLowerCase();
  const segments = path.split("/");
  if (["vendor", "vendors", "plugin", "plugins", "static", "dist", "assets", "build"].some((segment) => segments.includes(segment))) {
    return true;
  }
  return /\.(svg|eot|ttf|otf|woff2?|map|min\.(?:js|css))$/u.test(path);
}

function toFtsQuery(query: string): string {
  return query
    .trim()
    .split(/\s+/)
    .map((token) => token.replaceAll('"', '""').replace(/[^\p{L}\p{N}_-]/gu, ""))
    .filter(Boolean)
    .map((token) => `"${token}"`)
    .join(" OR ");
}

function normalizeRank(rank: number): number {
  return Math.abs(rank) / (1 + Math.abs(rank));
}
