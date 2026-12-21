import { recallEntityMemories } from "../memory/knowledge-recall.js";
import type { SqliteDatabase } from "../storage/database.js";

export interface ProjectTerm {
  term: string;
  identifier: string;
  source: string;
  line: number | null;
}

export type TermChunk = { id: string; source: string; content: string; startLine: number };

// Only read indexed snippets that share Chinese bigrams with the task. A join
// against current chunks prevents a stale posting from restoring a deleted hint.
function matchingChunks(db: SqliteDatabase, query: string): TermChunk[] {
  const grams = [...new Set([...query.matchAll(/(?=(\p{Script=Han}{2}))/gu)].map(m => m[1]!))].slice(0, 32);
  const slots = grams.map(() => "?").join(",");
  return db.prepare("WITH matches AS (SELECT item_id, count(*) AS weight FROM search_ngrams " +
    "WHERE item_kind='chunk' AND term IN (" + slots + ") GROUP BY item_id ORDER BY weight DESC, item_id LIMIT 32) " +
    "SELECT c.id, c.source_path AS source, c.content, c.start_line AS startLine FROM matches m JOIN chunks c ON c.id=m.item_id " +
    "ORDER BY m.weight DESC, c.source_path, c.start_line LIMIT 32").all(...grams) as TermChunk[];
}

export function projectTerms(db: SqliteDatabase, query: string, evidence?: TermChunk[]): ProjectTerm[] {
  const task = query.trim().slice(0, 2048);
  if (!/\p{Script=Han}{2}/u.test(task) || /^\S+\.[a-z0-9]+$/i.test(task)) return [];
  const hints = new Map<string, ProjectTerm>();
  function add(term: string, identifier: string, source: string, line: number | null) {
    if (!task.includes(term) || !/^[A-Za-z_][A-Za-z0-9_]{1,63}$/.test(identifier)) return;
    const key = term + ":" + identifier;
    if (!hints.has(key)) hints.set(key, { term, identifier, source, line });
  }
  // Reuse reviewed alias validation, including source hashes and ambiguity checks.
  const reviewed = recallEntityMemories(db, task, memory => memory.scope.length === 0);
  for (const { memory, evidence } of reviewed.items) {
    add(evidence.matchedName, evidence.name, "memory:" + memory.id, null);
  }
  const chunks = matchingChunks(db, task);
  evidence?.push(...chunks);
  for (const { source, content, startLine } of chunks) {
    if (/\.vue$/i.test(source)) {
      for (const item of content.matchAll(/<([\w-]*form-item)\b([^>]{0,400})>([\s\S]{0,600}?)<\/\1>/giu)) {
        const label = /\slabel\s*=\s*["'](\p{Script=Han}{2,24})["']/u.exec(item[2]!);
        if (!label || /<\/?[\w-]*form-item\b/i.test(item[3]!)) continue;
        const models = [...item[3]!.matchAll(/\sv-model(?:\.\w+)*\s*=\s*["'](?:\w+\.)*(\w+)["']/g)];
        if (models.length === 1) add(label[1]!, models[0]![1]!, source, startLine + content.slice(0, item.index).split("\n").length - 1);
      }
    }
    if (!/\.(?:[cm]?[jt]sx?|vue|java|sql)$/i.test(source)) continue;
    for (const [offset, line] of content.split("\n").entries()) {
      const pair = /^\s*(?:readonly\s+)?(\w+)\??\s*:\s*[\w.<>[\]| ]{1,80}[,;]?\s*\/\/\s*(\p{Script=Han}{2,24})\s*$/u.exec(line)
        ?? /^\s*(?:private|public|protected)\s+[\w.<>]+\s+(\w+)\s*;\s*\/\/\s*(\p{Script=Han}{2,24})\s*$/u.exec(line)
        ?? /^\s*\x60?(\w+)\x60?\s+\w+[^;]{0,120}\bCOMMENT\s+'(\p{Script=Han}{2,24})'/iu.exec(line);
      if (pair) add(pair[2]!, pair[1]!, source, startLine + offset);
    }
  }
  return [...hints.values()].sort((a, b) => b.term.length - a.term.length).slice(0, 8);
}
