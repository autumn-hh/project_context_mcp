import { posix } from "node:path";
import Parser from "tree-sitter";
import TypeScript from "tree-sitter-typescript";
import type { SqliteDatabase } from "../storage/database.js";

interface RequestSite { source: string; line: number; method: string; path: string; reason: string }
interface Call { name: string; line: number; evidence: string }
const parser = new Parser();
parser.setLanguage(TypeScript.typescript);

function literal(node: Parser.SyntaxNode | null | undefined) {
  if (!node || !["string", "template_string"].includes(node.type) || node.namedChildren.some(n => n.type !== "string_fragment")) return;
  return node.text.slice(1, -1);
}

// Reparse only the short, indexed call expression. Ignore incomplete evidence,
// computed options and spreads that could replace the path or HTTP method.
function endpoint(call: Call) {
  const match = /^(?:axios|http|api|client|request|fetch|\$http)(?:\.(get|put|post|patch|delete|head|options|request))?$/.exec(call.name);
  if (!match || !call.evidence) return;
  const root = parser.parse(call.evidence).rootNode;
  if (root.hasError) return;
  const expression = root.firstNamedChild?.firstNamedChild;
  if (expression?.type !== "call_expression") return;
  const args = expression.childForFieldName("arguments")?.namedChildren.filter(n => n.type !== "comment") ?? [];
  const fixed = match[1] && match[1] !== "request" ? match[1] : undefined;
  let url = literal(args[0]);
  let method = fixed ?? "GET";
  if (!fixed) {
    const options = url === undefined ? args[0] : args[1];
    if (options && options.type !== "object") return;
    if (!url && call.name === "fetch") return;
    for (const item of options?.namedChildren ?? []) {
      if (item.type === "comment") continue;
      if (item.type === "shorthand_property_identifier" && !["method", "url"].includes(item.text)) continue;
      const key = item.childForFieldName("key");
      if (item.type !== "pair" || !key || key.type === "computed_property_name") return;
      const name = literal(key) ?? key.text;
      if (name === "method" || name === "url") {
        const value = literal(item.childForFieldName("value"));
        if (!value) return;
        if (name === "method") method = value;
        else if (url === undefined) url = value;
        else return;
      }
    }
  }
  method = method.toUpperCase();
  const path = url?.split(/[?#]/)[0];
  if (!path || !/^\/(?!\/)/.test(path) || /[\s\\]/.test(path) || !/^(GET|PUT|POST|PATCH|DELETE|HEAD|OPTIONS)$/.test(method)) return;
  return { path, method };
}

export function clientTrace(db: SqliteDatabase, source: string, line: number): RequestSite[] {
  if (!/\.(?:vue|svelte|[cm]?[jt]sx?)$/i.test(source)) return [];
  const result: RequestSite[] = [];
  function record(call: Call, file: string, from: string) {
    const route = endpoint(call);
    if (route) result.push({ source: file, line: call.line, ...route,
      reason: from + call.name + " " + route.method + " " + route.path });
  }
  const enclosing = db.prepare(
    "SELECT id FROM symbols WHERE source_path=? AND kind IN ('function','method') AND start_line<=? AND end_line>=? ORDER BY end_line-start_line, id LIMIT 1"
  ).pluck().get(source, line, line) as string | undefined;
  const columns = "SELECT to_name AS name, start_line AS line, evidence FROM relations WHERE relation_type='CALLS' AND ";
  const bySymbol = db.prepare(columns + "from_symbol_id=? ORDER BY start_line,id LIMIT 32");
  const calls = (enclosing ? bySymbol.all(enclosing) : db.prepare(columns +
    "source_path=? ORDER BY abs(start_line-?),start_line,id LIMIT 64").all(source, line)) as Call[];
  if (!calls.length) return [];
  for (const call of calls) record(call, source, "");

  // Require a real import binding plus a call, never just a globally unique name.
  const imports = db.prepare(
    "SELECT r.evidence, r.to_name AS name, t.to_source_path AS target FROM relations r " +
    "LEFT JOIN relation_targets t ON t.relation_id=r.id WHERE r.source_path=? AND r.relation_type='IMPORTS' ORDER BY r.start_line,r.id LIMIT 32"
  ).all(source) as { evidence: string; name: string; target: string | null }[];
  const symbol = db.prepare("SELECT id FROM symbols WHERE qualified_name=? AND kind='function' LIMIT 2").pluck();
  const visited = new Set<string>();
  for (const item of imports) {
    if (visited.size >= 6) break;
    let target = item.target;
    if (!target && item.name.startsWith("@/") && !item.name.includes("..")) {
      const parts = source.split("/");
      if (!parts.includes("src")) continue;
      const base = posix.join(...parts.slice(0, parts.lastIndexOf("src") + 1), item.name.slice(2));
      const paths = [base, ...[".ts", ".js", ".tsx", ".jsx"].flatMap(ext => [base + ext, base + "/index" + ext])];
      const found = db.prepare("SELECT path FROM sources WHERE path IN (" + paths.map(() => "?").join(",") + ") LIMIT 2").pluck().all(...paths) as string[];
      if (found.length === 1) target = found[0]!;
    }
    if (!target || !item.evidence) continue;
    const root = parser.parse(item.evidence).rootNode;
    if (root.hasError || /^import\s+type\b/.test(item.evidence)) continue;
    const bindings = new Map<string, string>();
    for (const entry of root.descendantsOfType("import_specifier")) {
      const name = entry.childForFieldName("name")?.text;
      if (name && !/^type\s/.test(entry.text)) bindings.set(entry.childForFieldName("alias")?.text ?? name, name);
    }
    const namespace = root.descendantsOfType("namespace_import")[0]?.lastNamedChild?.text;
    for (const call of calls) {
      if (visited.size >= 6) break;
      const name = namespace && call.name.startsWith(namespace + ".") ? call.name.slice(namespace.length + 1) : bindings.get(call.name);
      if (!name || name.includes(".")) continue;
      const key = target + "#" + name;
      if (visited.has(key)) continue;
      visited.add(key);
      const ids = symbol.all(key);
      if (ids.length !== 1) continue;
      for (const child of bySymbol.all(ids[0]) as Call[]) record(child, target, source + "#L" + call.line + " " + call.name + " → ");
    }
  }
  return result.slice(0, 6);
}
