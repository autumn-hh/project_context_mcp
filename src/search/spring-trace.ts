import { posix } from "node:path";
import type { SqliteDatabase } from "../storage/database.js";

type Step = { source: string; line: number; reason: string };
type Method = { id: string; source: string; line: number; name: string; signature: string; owner: string };
const fields = "s.id, s.source_path source, s.start_line line, s.name, s.signature, parent.name owner";
const ownerJoin = " JOIN symbols parent ON parent.qualified_name=substr(s.qualified_name,1,length(s.qualified_name)-length(s.name)-1)";

// Accept only literal, single-path annotations. Never discard an unknown prefix.
function mapping(signature: string, verb: string, prefix: boolean): string | undefined {
  const annotations = [...signature.matchAll(/@(Get|Post|Put|Patch|Delete|Request)Mapping\b\s*(?:\(([^()]*)\))?/g)];
  if (!annotations.length) return prefix ? "" : undefined;
  if (annotations.length !== 1) return;
  const [raw, kind, args = ""] = annotations[0]!;
  if (!raw.endsWith(")") && signature.slice(annotations[0]!.index + raw.length).startsWith("(")) return;
  if (kind !== "Request" && (prefix || kind!.toUpperCase() !== verb)) return;
  let path: string | undefined;
  for (const arg of args.split(",").map(part => part.trim()).filter(Boolean)) {
    const method = /^method\s*=\s*RequestMethod\.(\w+)$/.exec(arg);
    if (method && method[1] === verb && kind === "Request") continue;
    const literal = /^(?:(?:path|value)\s*=\s*)?"([\w./-]*)"$/.exec(arg);
    if (!literal || path !== undefined) return;
    path = literal[1];
  }
  return path ?? "";
}

function endpoint(db: SqliteDatabase, verb: string, path: string): Method | undefined {
  const term = path.match(/[a-zA-Z0-9]+/g)?.at(-1);
  if (!term || !/^(GET|POST|PUT|PATCH|DELETE)$/.test(verb)) return;
  // The last token may be on the class (@RequestMapping + bare @GetMapping).
  const candidates = db.prepare("WITH matches AS (SELECT symbol_id FROM symbols_fts WHERE symbols_fts MATCH ?) " +
    "SELECT " + fields + ", coalesce(parent.signature,'') prefix FROM symbols s" + ownerJoin +
    " WHERE s.source_id IN (SELECT source_id FROM symbols WHERE id IN matches) " +
    "AND s.kind='method' AND s.source_path LIKE '%.java' AND s.signature LIKE '%Mapping%' " +
    "AND (s.id IN matches OR parent.id IN matches) LIMIT 129").all('signature:"' + term + '" AND signature:(GetMapping OR PostMapping OR PutMapping OR PatchMapping OR DeleteMapping OR RequestMapping)') as (Method & { prefix: string })[];
  if (candidates.length > 128) return;
  const matches = candidates.filter(row => {
    const prefix = mapping(row.prefix, verb, true);
    const suffix = mapping(row.signature, verb, false);
    return prefix !== undefined && suffix !== undefined &&
      ("/" + prefix + "/" + suffix).replace(/\/{2,}/g, "/").replace(/\/$/, "") === path.replace(/\/$/, "");
  });
  return matches.length === 1 ? matches[0] : undefined;
}

function parameters(db: SqliteDatabase, route: Method): Step[] {
  const signature = route.signature.replace(/@[\w.]+(?:\s*\([^()]*\))?/g, "");
  const args = signature.slice(signature.indexOf("(") + 1, signature.lastIndexOf(")"));
  const types = [...args.matchAll(/\b([A-Z]\w*)\s+\w+\s*(?:,|$)/g)].slice(0, 4);
  const byType = db.prepare("SELECT s.source_path source, s.start_line line FROM symbols s " +
    "WHERE s.kind IN ('class','interface') AND s.name=? AND s.source_path LIKE '%.java' AND " +
    "(s.source_path=? OR s.source_path IN (SELECT t.to_source_path FROM relations r JOIN relation_targets t " +
    "ON r.id=t.relation_id WHERE r.source_path=? AND r.relation_type='IMPORTS')) LIMIT 2");
  return types.flatMap(([, type]) => {
    const rows = byType.all(type, posix.join(posix.dirname(route.source), type + '.java'), route.source) as Omit<Step, 'reason'>[];
    return rows.length === 1 ? [{ ...rows[0]!, reason: route.owner + '.' + route.name + ' 参数 ' + type }] : [];
  });
}

function mapperSql(db: SqliteDatabase, method: Method): Step[] {
  if (!method.owner.endsWith('Mapper') || !/^\w+$/.test(method.name)) return [];
  const first = db.prepare('SELECT content FROM chunks WHERE source_id=(SELECT id FROM sources WHERE path=?) ORDER BY start_line LIMIT 1')
    .pluck().get(method.source) as string | undefined;
  const pkg = first?.match(/^\s*package\s+([\w.]+)\s*;/m)?.[1];
  const namespace = pkg ? pkg + '.' + method.owner : method.owner;
  const chunks = db.prepare('SELECT c.source_path source, c.start_line line, c.content FROM chunks_fts f JOIN chunks c ON f.chunk_id=c.id ' +
    "WHERE chunks_fts MATCH ? AND c.source_path LIKE '%.xml' LIMIT 9").all('content:"' + method.owner + '" AND content:"' + method.name + '"') as
    { source: string; line: number; content: string }[];
  if (chunks.length > 8) return [];
  const matches: Step[] = [];
  for (const chunk of chunks) {
    const xml = chunk.content.replace(/<!--[\s\S]*?-->/g, comment => comment.replace(/[^\n]/g, ' '));
    if (xml.match(/<mapper\s+namespace\s*=\s*["']([\w.]+)["']/)?.[1] !== namespace) continue;
    for (const tag of xml.matchAll(/<(?:select|update|delete|insert)\s+[^>]*?\bid\s*=\s*["'](\w+)["']/g)) {
      if (tag[1] === method.name) matches.push({ source: chunk.source, line: chunk.line + xml.slice(0, tag.index).split('\n').length - 1,
        reason: 'MyBatis ' + namespace + '.' + method.name });
    }
  }
  return matches.length === 1 ? matches : [];
}

/** Follow resolved calls only. An unresolved receiver cannot identify a service by method name alone. */
export function springTrace(db: SqliteDatabase, method: string, path: string): Step[] {
  const route = endpoint(db, method, path);
  if (!route) return [];
  const result: Step[] = [{ source: route.source, line: route.line,
    reason: method + ' ' + path + ' → ' + route.owner + '.' + route.name }, ...parameters(db, route)];
  const calls = db.prepare('SELECT ' + fields + ', r.start_line site FROM relations r JOIN relation_targets t ON r.id=t.relation_id ' +
    'JOIN symbols s ON s.id=t.to_symbol_id' + ownerJoin +
    " WHERE r.from_symbol_id=? AND r.relation_type='CALLS' AND s.kind='method' AND s.source_path LIKE '%.java' " +
    "AND (r.to_name LIKE '%.%' OR r.source_path=s.source_path) ORDER BY r.start_line, r.id LIMIT 8");
  // Interface dispatch is only a candidate. Avoid guessing between multiple beans or overloads.
  const implementations = db.prepare('SELECT ' + fields + ', r.start_line site FROM symbols api ' +
    'JOIN relation_targets t ON t.to_symbol_id=api.id JOIN relations r ON r.id=t.relation_id ' +
    "JOIN symbols parent ON parent.id=r.from_symbol_id JOIN symbols s ON s.qualified_name=parent.qualified_name||'#'||? " +
    "WHERE api.source_path=? AND api.name=? AND api.kind='interface' AND r.relation_type='IMPLEMENTS' AND s.kind='method' LIMIT 2");
  const queue = [{ node: route, depth: 0 }];
  const seen = new Set([route.id]);
  for (const { node, depth } of queue) {
    if (depth >= 4) continue;
    const impl = implementations.all(node.name, node.source, node.owner) as (Method & { site: number })[];
    const edges = calls.all(node.id) as (Method & { site: number })[];
    if (impl.length === 1) edges.push(impl[0]!);
    for (const next of edges) {
      if (seen.has(next.id)) continue;
      seen.add(next.id);
      const from = next === impl[0] ? node.owner + ' 候选实现' : node.source + '#L' + next.site;
      result.push({ source: next.source, line: next.line, reason: from + ' → ' + next.owner + '.' + next.name }, ...mapperSql(db, next));
      if (seen.size >= 12) return result;
      queue.push({ node: next, depth: depth + 1 });
    }
  }
  return result;
}
