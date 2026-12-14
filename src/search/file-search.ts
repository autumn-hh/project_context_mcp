import type { SqliteDatabase } from "../storage/database.js";
import { analyzeQuery } from "./query-analyzer.js";
import { apiTrace } from "./api-trace.js";
import { projectTerms } from "./project-terms.js";
import { searchProject, type SearchHit } from "./search-service.js";
import type { SearchRankingSettings } from "./search-ranking.js";

const normalize = (s: string) => s.replaceAll("\\", "/").toLowerCase();

export function rankFiles(db: SqliteDatabase, query: string, original: SearchHit[], limit: number, ranking?: SearchRankingSettings, semantic: SearchHit[] = []) {
  const analysis = analyzeQuery(query);
  const mappings = projectTerms(db, query);
  const terms = [...new Set([...analysis.terms, ...mappings.map(item => item.identifier), ...analysis.expandedTerms])];
  const groups = new Map<string, Map<string, SearchHit>>();
  function collect(hits: SearchHit[], weight: number) {
    for (const hit of hits) {
      if (!hit.source || hit.kind === "memory") continue;
      const group = groups.get(hit.source) ?? new Map<string, SearchHit>();
      const score = hit.score * weight;
      if ((group.get(hit.id)?.score ?? -1) < score) group.set(hit.id, { ...hit, score });
      groups.set(hit.source, group);
    }
  }
  collect(original, 1);
  const vectors = new Map(semantic.map(hit => [hit.id, hit.score]));
  collect(semantic, 0.85);
  // Searching for the JS keyword alone would retrieve almost every module.
  const exportHint = analysis.expandedTerms.includes("export");
  if (exportHint) {
    const functions = db.prepare(
      "SELECT id, source_path AS source, start_line AS startLine, qualified_name AS title, coalesce(signature,name) AS content " +
      "FROM symbols WHERE name LIKE '%export%' ORDER BY length(name), source_path, start_line LIMIT ?"
    ).all(Math.max(32, limit * 2)) as Pick<SearchHit, "id" | "source" | "startLine" | "title" | "content">[];
    collect(functions.map(row => ({ ...row, kind: "symbol", score: 1, status: null })), 0.72);
  }
  const expanded = terms.filter(term => !/[./\\]/.test(term) && !(exportHint && term === "export")).join(" ");
  if (expanded && expanded !== query.trim() && (analysis.expandedTerms.length || analysis.terms.length > 1 || /[一-龥]/u.test(expanded))) {
    collect(searchProject(db, expanded, Math.max(32, limit * 2), ranking, { excludeTaskSummaries: true }), 0.72);
  }
  const target = normalize(query.trim());
  const needles = [...new Set([target, ...terms.map(normalize)])].filter(Boolean);
  if (needles.length) {
    const conditions = needles.map(() => "instr(lower(path), ?) > 0").join(" OR ");
    const paths = db.prepare("SELECT path FROM sources WHERE " + conditions +
      " ORDER BY CASE WHEN lower(path) = ? THEN 0 WHEN substr(lower(path), -length(?) - 1) = '/' || ? THEN 1 ELSE 2 END, length(path), path LIMIT ?"
    ).all(...needles, target, target, target, Math.max(60, limit * 4)) as { path: string }[];
    for (const { path } of paths) if (!groups.has(path)) groups.set(path, new Map());
  }
  function rank([path, group]: [string, Map<string, SearchHit>]) {
    const hits = [...group.values()].sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    const reasons: string[] = [];
    const folders = path.split("/").slice(0, -1);
    const module = folders.find(folder => !/^(src|main|java|app|pages|views|modules|features|components|api|services|backend|frontend|lib|tests?)$/i.test(folder)) ?? null;
    const key = normalize(path);
    const match = needles.find(term => key.includes(term));
    let score = (hits[0]?.score ?? 0) + Math.min(3, hits.length) * 0.03;
    const similarity = Math.max(0, ...hits.map(hit => vectors.get(hit.id) ?? 0));
    if (similarity) {
      score += 0.15 * similarity;
      reasons.push("代码语义匹配（余弦相似度 " + similarity.toFixed(3) + "）");
    }
    if (key === target) { score += 5; reasons.push("完整路径匹配"); }
    else if (key.endsWith("/" + target)) { score += 2; reasons.push("文件名匹配"); }
    else if (match) { score += match === target ? 0.65 : 0.28; reasons.push("路径包含 " + match); }
    const evidence = normalize([path, ...hits.slice(0, 3).map(hit => hit.title + " " + hit.content)].join(" "));
    const mapping = mappings.find(item => evidence.includes(normalize(item.identifier)));
    if (mapping) {
      score += 0.45;
      reasons.push(mapping.term + " → " + mapping.identifier + " (" + mapping.source + (mapping.line ? "#L" + mapping.line : "") + ")");
    }
    if (module && terms.some(term => normalize(term) === normalize(module))) {
      score += 0.15;
      reasons.push("目录匹配 " + module);
    }
    const test = /(?:^|\/)(?:__tests__|tests?)\/|[.-](?:test|spec)\./i.test(path);
    if (test && analysis.intent === "impact") { score += 0.15; reasons.push("影响分析关联测试"); }
    if (test && ["modify", "develop"].includes(analysis.intent)) score *= 0.85;
    const matched = terms.filter(term => term === "export" && exportHint
      ? key.includes(term) || hits.some(hit => hit.kind === "symbol" && normalize(hit.title).includes(term))
      : evidence.includes(normalize(term))).slice(0, 4);
    score += matched.length * 0.12;
    if (hits[0]) reasons.push(hits[0].kind === "symbol" ? "代码符号 " + hits[0].title : "代码片段");
    if (matched.length) reasons.push("包含 " + matched.join(", "));
    return { path, module, hits, score, reasons };
  }
  type Row = ReturnType<typeof rank>;
  const compare = (a: Row, b: Row) => b.score - a.score || a.path.localeCompare(b.path);
  const candidates = [...groups].map(rank).sort(compare);
  const traces = apiTrace(db, query, analysis.intent === "impact", mappings, candidates);
  for (const [path, { hit, reasons }] of traces) {
    let row = candidates.find(item => item.path === path);
    if (!row) {
      row = rank([path, new Map([[hit.id, hit]])]);
      candidates.push(row);
    } else {
      row.score = Math.max(row.score, hit.score) + 0.1;
      row.hits = [hit, ...row.hits.filter(item => item.id !== hit.id)];
    }
    row.reasons.unshift(...reasons);
  }
  if (traces.size) candidates.sort(compare);
  const ranked = candidates.slice(0, limit);
  const maximum = Math.max(1, ranked[0]?.score ?? 1);
  const first = db.prepare("SELECT c.id, c.start_line AS startLine, c.content FROM sources s JOIN chunks c ON c.source_id=s.id WHERE s.path=? ORDER BY c.start_line LIMIT 1");
  for (const row of ranked) {
    row.score /= maximum;
    if (row.hits.length) continue;
    const chunk = first.get(row.path) as Pick<SearchHit, "id" | "startLine" | "content"> | undefined;
    if (chunk) row.hits.push({ ...chunk, kind: "chunk", title: row.path, source: row.path, score: row.score, status: null });
  }
  return { ...analysis, mappings, ranked };
}

export function findFiles(db: SqliteDatabase, query: string, limit = 15, ranking?: SearchRankingSettings, semantic: SearchHit[] = []) {
  const hits = searchProject(db, query, Math.max(40, limit * 3), ranking, { excludeTaskSummaries: true });
  const { ranked, ...analysis } = rankFiles(db, query, hits, limit, ranking, semantic);
  const ends = {
    symbol: db.prepare("SELECT end_line FROM symbols WHERE id=?"),
    chunk: db.prepare("SELECT end_line FROM chunks WHERE id=?"),
  };
  const files = ranked.map(({ hits, ...file }) => {
    const ranges: { startLine: number; endLine: number }[] = [];
    for (const hit of hits) {
      if (!hit.startLine || hit.kind === "memory") continue;
      const end = ends[hit.kind].get(hit.id) as { end_line: number } | undefined;
      let startLine = hit.startLine;
      let endLine = end?.end_line ?? startLine;
      for (let i = ranges.length - 1; i >= 0; i--) {
        const range = ranges[i]!;
        if (range.endLine + 1 < startLine || range.startLine > endLine + 1) continue;
        startLine = Math.min(startLine, range.startLine);
        endLine = Math.max(endLine, range.endLine);
        ranges.splice(i, 1);
      }
      if (ranges.length < 3) ranges.push({ startLine, endLine });
    }
    return { ...file, ranges };
  });
  return { ...analysis, files };
}
