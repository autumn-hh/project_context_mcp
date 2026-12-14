import type { SqliteDatabase } from "../storage/database.js";
import { clientTrace } from "./client-trace.js";
import { springTrace } from "./spring-trace.js";
import type { ProjectTerm } from "./project-terms.js";
import type { SearchHit } from "./search-service.js";

type Point = { source: string; line: number };
type Evidence = { hit: SearchHit; reasons: string[] };

export function apiTrace(db: SqliteDatabase, query: string, impact: boolean, mappings: ProjectTerm[],
  seeds: { path: string; hits: SearchHit[] }[]) {
  const evidence = new Map<string, Evidence>();
  const explicit = /\b(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)\s+(\/[\w./{}-]*)(?=$|[\s?#，。])/i.exec(query);
  const points = new Map<string, number>();
  for (const m of mappings) if (m.line && m.source.endsWith('.vue')) points.set(m.source, m.line);
  const named = seeds.find(seed => query.replaceAll("\\", "/").includes(seed.path));
  const entries = named ? [named] : points.size ? [] : seeds.slice(0, 4);
  for (const seed of entries) {
    if (!/\.(?:vue|svelte|[cm]?[jt]sx?)$/i.test(seed.path) || points.has(seed.path)) continue;
    const hit = seed.hits[0];
    if (hit || named) points.set(seed.path, hit?.startLine ?? 1);
  }
  if (!points.size && !explicit && !impact) return evidence;
  const chunk = db.prepare('SELECT c.id, c.content, c.start_line AS startLine FROM sources s ' +
    'JOIN chunks c ON c.source_id=s.id WHERE s.path=? AND ? BETWEEN c.start_line AND c.end_line ORDER BY c.start_line DESC LIMIT 1');
  function record({ source, line }: Point, reason: string, score: number) {
    const prior = evidence.get(source);
    if (prior) {
      if (prior.reasons.length < 3 && !prior.reasons.includes(reason)) prior.reasons.push(reason);
      return;
    }
    if (evidence.size >= 20) return;
    const row = chunk.get(source, line) as Pick<SearchHit, 'id' | 'content' | 'startLine'> | undefined;
    if (row) evidence.set(source, { reasons: [reason], hit: { ...row, source, title: source, score, kind: 'chunk', status: null } });
  }
  const routes = new Set<string>();
  function follow(method: string, path: string) {
    const key = method + ' ' + path;
    if (routes.has(key) || routes.size >= 4) return;
    routes.add(key);
    for (const [i, step] of springTrace(db, method, path).entries()) {
      const reason = step.reason.startsWith(key) ? step.reason : key + ' · ' + step.reason;
      record(step, '#L' + step.line + ' ' + reason, (explicit ? 1.3 : 0.9) - i * 0.04);
    }
  }
  if (explicit) follow(explicit[1]!.toUpperCase(), explicit[2]!);
  // A request used on a page is a candidate, not proof of field serialization.
  for (const [source, line] of [...points].slice(0, 4)) {
    for (const req of clientTrace(db, source, line).slice(0, 4)) {
      if (explicit && (req.method !== explicit[1]!.toUpperCase() || req.path !== explicit[2])) continue;
      const key = req.method + ' ' + req.path;
      if (routes.size >= 4 && !routes.has(key)) continue;
      record(req, '#L' + req.line + ' ' + req.reason, 0.94);
      follow(req.method, req.path);
    }
  }
  if (impact) {
    const reverse = db.prepare("SELECT r.source_path AS source, r.start_line AS line, r.relation_type AS kind " +
      "FROM relation_targets t JOIN relations r ON r.id=t.relation_id WHERE t.to_source_path=? AND r.source_path<>? " +
      "AND r.relation_type IN ('CALLS','IMPORTS') ORDER BY r.relation_type,r.source_path,r.start_line LIMIT 12");
    const targets = new Set(evidence.keys());
    if (!explicit && seeds[0]) targets.add((named ?? seeds[0]).path);
    for (const target of [...targets].slice(0, 10)) {
      const rows = reverse.all(target, target) as (Point & { kind: string })[];
      for (const row of rows) record(row, '影响分析 #L' + row.line + ' · ' + row.kind + ' → ' + target, 0.75);
    }
  }
  return evidence;
}
