import type { SqliteDatabase } from "../storage/database.js";
import { analyzeQuery } from "./query-analyzer.js";
import { apiTrace } from "./api-trace.js";
import { fileFacets } from "./file-facets.js";
import { projectTerms, type TermChunk } from "./project-terms.js";
import { copyPathMatcher, searchProject, type SearchHit } from "./search-service.js";
import type { SearchRankingSettings } from "./search-ranking.js";

// Follow a literal tool registration to the handler actually called by its callback.
// Both probes use existing indexes. Avoid guessing aliases from word order alone.
function implementationHits(db: SqliteDatabase, query: string): SearchHit[] {
  if (!/实现|定义|源码|注册入口|\b(?:implementation|definition|defined|implemented)\b/iu.test(query)) return [];
  const identifiers = query.match(/\b[a-zA-Z][a-zA-Z0-9_]{2,79}\b/g)?.filter(s => /_|[a-z][A-Z]/.test(s)) ?? [];
  if (identifiers.length !== 1) return [];
  const name = identifiers[0]!;
  const names = new Set([name]);
  const hits: SearchHit[] = [];
  const registrations = db.prepare("SELECT c.id,c.source_path AS source,c.start_line AS startLine,c.content " +
    "FROM chunks_fts JOIN chunks c ON c.id=chunks_fts.chunk_id JOIN sources s ON s.id=c.source_id " +
    "WHERE chunks_fts MATCH ? AND s.kind='code' LIMIT 12").all('content:"register ' + name + '"') as
    {id:string;source:string;startLine:number;content:string}[];
  const registration = new RegExp('^[ \\t]*(?:\\w+\\.)?register\\s*\\(\\s*["\']' + name + '["\']\\s*,', 'm');
  for (const row of registrations) {
    const match = registration.exec(row.content);
    if (!match) continue;
    const startLine = row.startLine + row.content.slice(0,match.index).split('\n').length - 1;
    const body = row.content.slice(match.index, match.index + 2400).split(/\n\s*(?:\w+\.)?register\s*\(/,1)[0]!;
    hits.push({...row, content:body, startLine, title:row.source, kind:'chunk', score:1, status:null});
    // Skip standalone setup calls such as await app.ensureReady().
    const handler = /(?:=>|\breturn|[^=]=)\s*(?:await\s+)?(?:app|this|service)\.(\w+)\s*\(/.exec(body)?.[1];
    if (handler) names.add(handler);
  }
  const symbols = db.prepare("SELECT id,source_path AS source,start_line AS startLine,qualified_name AS title," +
    "coalesce(signature,name) AS content,kind FROM symbols WHERE name=? AND kind IN ('function','method','class') " +
    "ORDER BY source_path,start_line LIMIT 12");
  for (const symbol of names) {
    const rows = symbols.all(symbol) as (Pick<SearchHit,'id'|'source'|'startLine'|'title'|'content'> & {kind:string})[];
    for (const row of rows) {
      if (symbol !== name && rows.some(other => other.kind === row.kind && other.source !== row.source)) continue;
      hits.push({...row, kind:'symbol', score:row.kind === 'method' ? 0.9 : 1.1, status:null});
    }
  }
  return hits.filter(hit => !/(?:^|\/)(?:__tests__|tests?)\/|[.-](?:test|spec)\./i.test(hit.source!));
}

const normalize = (s: string) => s.replaceAll("\\", "/").toLowerCase();

export function rankFiles(db: SqliteDatabase, query: string, original: SearchHit[], limit: number, ranking?: SearchRankingSettings, semantic: SearchHit[] = [], hints = new Map<string,string>()) {
  const analysis = analyzeQuery(query);
  const chunks: TermChunk[] = [];
  const mappings = projectTerms(db, query, chunks);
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
  // Reuse the bounded mapping lookup. A long question can dilute a specific
  // phrase below the global n-gram threshold. Never admit a lone bigram.
  const docRequest = /文档|说明书|\b(?:docs?|documentation|readme)\b/iu.test(query);
  const testRequest = /测试|用例|\btests?\b/iu.test(query);
  const phrases = [...new Set([...query.slice(0, 2048).matchAll(/(?=(\p{Script=Han}{4}))/gu)].map(m => m[1]!))]
    .filter(term => !/帮我|一下|怎么|如何|为什么|这个|哪里|什么|是否|请问|可以|需要/.test(term)).slice(0, 32);
  const latin = analysis.terms.filter(term => /^[a-z][a-z0-9_]{2,}$/i.test(term)
    && !/^(?:web|api|mcp|the|and|for|src|app|test|docs|export)$/i.test(term)).map(normalize);
  const chinese = analysis.terms.filter(term => /^\p{Script=Han}{2,}$/u.test(term));
  const supported = new Set<string>();
  for (const chunk of chunks) {
    const content = chunk.content.slice(0, 8192);
    if (!phrases.some(term => content.includes(term))) {
      if (!latin.length || !chinese.some(term => content.includes(term))) continue;
      const lower = normalize(content);
      if (!latin.some(term => lower.includes(term))) continue;
    }
    supported.add(chunk.source);
    collect([{ ...chunk, title: chunk.source, kind: "chunk", status: null, score: 0.55 }], 1);
  }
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
  const identifier = latin.length >= 2 && latin.length <= 5 ? latin.join("") : "";
  if (expanded && expanded !== query.trim() && (analysis.expandedTerms.length || analysis.terms.length > 1 || /[一-龥]/u.test(expanded))) {
    collect(searchProject(db, expanded, Math.max(32, limit * 2), ranking, { excludeTaskSummaries: true }), 0.72);
  }
  const target = normalize(query.trim());
  const copy = copyPathMatcher(query);
  const explicitPaths = new Set(analysis.terms.filter(term => /\.[a-z0-9]+$/i.test(term)).map(normalize));
  const implementations = new Map<string, SearchHit>();
  if (!docRequest && !testRequest && !explicitPaths.size) {
    for (const hit of implementationHits(db, query)) {
      if ((implementations.get(hit.source!)?.score ?? 0) < hit.score) implementations.set(hit.source!, hit);
    }
    collect([...implementations.values()], 1);
  }
  if (!groups.size && chinese.length && latin.length === 1 && latin[0]!.length >= 5
    && !analysis.terms.some(term => /[./]/.test(normalize(term)))) {
    const token = latin[0]!;
    const hits = searchProject(db, token, 16, ranking, { excludeTaskSummaries: true });
    collect(hits.filter(hit => hit.kind === "symbol" && normalize(hit.title.split("#").at(-1)!).includes(token)), 0.6);
  }
  const facets = fileFacets(query);
  for (const path of hints.keys()) if (!groups.has(path)) groups.set(path, new Map());
  const coverage = new Map<string, string[]>();
  const needles = [...new Set([target, ...terms.map(normalize), ...facets.aliases])].filter(Boolean);
  if (needles.length) {
    const conditions = needles.map(() => "instr(lower(path), ?) > 0").join(" OR ");
    const buckets = facets.multiple ? facets.aliases : [];
    const exact = explicitPaths.size ? " OR lower(path) IN (" + [...explicitPaths].map(() => "?").join(",") + ")" : "";
    const spread = buckets.length ? "row_number() OVER (PARTITION BY CASE " + buckets.map((_, i) =>
      "WHEN instr(lower(path), ?) > 0 THEN " + i).join(" ") + " ELSE -1 END ORDER BY length(path), path), " : "";
    // Keep short runtime paths from filling the SQL limit before rank() sees source files.
    const copies = ["output", "backup", "backups"].filter(dir => copy(dir + "/"))
      .map(dir => "path LIKE '" + dir + "/%'");
    const copyOrder = copies.length ? "(" + copies.join(" OR ") + "), " : "";
    const paths = db.prepare("SELECT path FROM sources WHERE " + conditions +
      " ORDER BY CASE WHEN lower(path) = ?" + exact + " THEN 0 WHEN substr(lower(path), -length(?) - 1) = '/' || ? THEN 1 ELSE 2 END, " + copyOrder + spread + "length(path), path LIMIT ?"
    ).all(...needles, target, ...explicitPaths, target, target, ...buckets, Math.max(60, limit * 4)) as { path: string }[];
    for (const { path } of paths) if (!groups.has(path)) groups.set(path, new Map());
  }
  const uniqueNames = new Set<string>();
  if (![...explicitPaths].some(p => p.includes('/'))) {
    const repeated = new Set<string>();
    for (const path of groups.keys()) {
      const name = normalize(path).split('/').at(-1)!;
      if (!explicitPaths.has(name)) continue;
      if (uniqueNames.has(name)) repeated.add(name);
      uniqueNames.add(name);
    }
    for (const name of repeated) uniqueNames.delete(name);
  }
  function rank([path, group]: [string, Map<string, SearchHit>]) {
    const hits = [...group.values()].sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    const reasons: string[] = [];
    const folders = path.split("/").slice(0, -1);
    const module = folders.find(folder => !/^(src|main|java|app|pages|views|modules|features|components|api|services|backend|frontend|lib|tests?)$/i.test(folder)) ?? null;
    const key = normalize(path);
    const declaration = hits.find(hit => {
      if (hit.kind !== "symbol") return false;
      const name = hit.title.split(/[\s.:#]+/).at(-1)!;
      return (identifier && normalize(name) === identifier) || analysis.expandedTerms.some(term =>
        /[A-Z]/.test(term) && name === term);
    });
    if (declaration) hits.unshift(...hits.splice(hits.indexOf(declaration), 1));
    const match = needles.find(term => key.includes(term));
    let score = Math.max(0, ...hits.map(hit => hit.score)) + Math.min(3, hits.length) * 0.03;
    if (declaration && !docRequest && !testRequest) { score += 0.85; reasons.push('术语匹配定义 ' + declaration.title); }
    const similarity = Math.max(0, ...hits.map(hit => vectors.get(hit.id) ?? 0));
    if (similarity) {
      score += 0.15 * similarity;
      reasons.push("代码语义匹配（余弦相似度 " + similarity.toFixed(3) + "）");
    }
    if (key === target || explicitPaths.has(key)) { score += 5; reasons.push("完整路径匹配"); }
    else if (key.endsWith("/" + target) || uniqueNames.has(key.split('/').at(-1)!)) { score += 2; reasons.push("文件名匹配"); }
    else if (match) { score += match === target ? 0.65 : 0.28; reasons.push("路径包含 " + match); }
    const evidence = normalize([path, ...hits.slice(0, 3).map(hit => hit.title + " " + hit.content)].join(" "));
    const scope = facets.match(path, evidence);
    const hint = hints.get(path);
    if (hint && !scope.conflict) {
      score += 0.35;
      reasons.push(hint);
    }
    if (scope.labels.length && (facets.multiple || facets.aliases.length)) {
      score += Math.min(2, scope.labels.length) * 0.4;
      reasons.push("业务路径匹配 " + scope.labels.join(", "));
    }
    if (scope.conflict && !explicitPaths.has(key) && !declaration) {
      score *= 0.55;
      reasons.push("业务范围不一致，降低优先级");
    }
    if (facets.multiple && scope.coverage.length) coverage.set(path, scope.coverage);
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
    const doc = /\.(?:mdx?|rst|txt)$/i.test(path);
    if (hits.length && ((doc && docRequest) || (test && testRequest))) {
      const exact = latin.some(term => term.length >= 5 && evidence.includes(term));
      score += exact ? 1.2 : 0.5;
      reasons.push("文件类型匹配");
    }
    if (supported.has(path)) {
      score += !doc && !test && !docRequest && !testRequest ? 0.55 : 0.15;
      reasons.push("内容短语匹配");
    }
    if (test && !testRequest && ["modify", "develop"].includes(analysis.intent)) score *= 0.85;
    const matched = terms.filter(term => term === "export" && exportHint
      ? key.includes(term) || hits.some(hit => hit.kind === "symbol" && normalize(hit.title).includes(term))
      : evidence.includes(normalize(term))).slice(0, 4);
    score += matched.length * 0.12;
    const implementation = implementations.get(path);
    if (implementation && !scope.conflict) {
      // Nearby text matches otherwise merge into the definition range and move its start.
      hits.splice(0, hits.length, implementation);
      score = 3 + implementation.score + Math.min(score, 3) * 0.02;
      reasons.unshift(implementation.kind === 'symbol' ? '实现定义 ' + implementation.title : '工具注册入口');
    }
    if (hits[0]) reasons.push(hits[0].kind === "symbol" ? "代码符号 " + hits[0].title : "代码片段");
    if (matched.length) reasons.push("包含 " + matched.join(", "));
    return { path, module, hits, score, reasons };
  }
  type Row = ReturnType<typeof rank>;
  const compare = (a: Row, b: Row) => b.score - a.score || a.path.localeCompare(b.path);
  const candidates = [...groups].map(rank).sort(compare);
  // One bounded fallback when a styling request has no stylesheet near the top.
  if (/样式|\b(?:css|stylesheet)\b/iu.test(query) && !candidates.slice(0,10).some(r => /\.(?:s?css|less)$/i.test(r.path))) {
    const styles = db.prepare<[], {path:string}>(
      "SELECT path FROM sources WHERE (path GLOB '*.css' OR path GLOB '*.scss' OR path GLOB '*.less') " +
      "AND path NOT LIKE '%.min.css' AND path NOT LIKE '%/vendor/%' ORDER BY length(path),path LIMIT 64"
    ).all().filter(({path}) => {
      const stem = normalize(path.split('/').at(-1)!).replace(/\.\w+$/,'');
      return stem.length >= 4 && (target.includes(stem) || hints.has(path) ||
        (normalize(path).split('/').slice(0,-1).some(dir => dir.startsWith(stem + '-')) && /新版|主题|theme/i.test(query)));
    }).slice(0,3);
    for (const {path} of styles) {
      if (facets.match(path,'').conflict) continue;
      const existing = candidates.find(r => r.path === path);
      const row = existing ?? rank([path,new Map()]);
      row.score += 0.45;
      row.reasons.push('样式文件补检');
      if (!existing) candidates.push(row);
    }
    candidates.sort(compare);
  }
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
  // Apply after trace/path boosts, before coverage picks its representatives.
  let reordered = traces.size > 0;
  for (const row of candidates) {
    if (!copy(row.path)) continue;
    reordered = true;
    row.score *= 0.35;
    row.reasons.push("输出或备份目录降权");
  }
  if (reordered) candidates.sort(compare);
  if (coverage.size) {
    // Promote one representative per requested area. Keep descending scores for
    // context assembly, which merges files with memories and sorts again.
    const seen = new Set<string>();
    const best = candidates.find(row => coverage.has(row.path) && !explicitPaths.has(normalize(row.path)))?.score ?? 0;
    for (const row of candidates) {
      const fresh = coverage.get(row.path)?.filter(label => !seen.has(label));
      if (!fresh?.length) continue;
      fresh.forEach(label => seen.add(label));
      row.score = Math.max(row.score, best + (7 - seen.size) * 0.001);
      row.reasons.push("分项覆盖 " + fresh.join(", "));
    }
    candidates.sort(compare);
  }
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
