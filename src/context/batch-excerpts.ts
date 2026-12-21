import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { isSensitivePath, redactLikelySecretLines } from '../indexing/file-policy.js';
import { sha256 } from '../shared/ids.js';
import type { SqliteDatabase } from '../storage/database.js';
import { estimateTokens } from './context-service.js';

type Rank = {path:string; score:number; hits: {startLine:number|null}[]};
type Excerpt = {startLine:number; endLine:number; content:string};
const limits = new Map([['explain',2],['debug',3],['modify',4],['develop',5],['impact',5]]);

// Read only indexed, redacted code. Anchor at the primary hit and fold nearby hits
// into the same window, including those across a chunk boundary.
export function indexedExcerpts(db: SqliteDatabase, files: Rank[], intent: string) {
  const excerpts = new Map<string,Excerpt>();
  const limit = limits.get(intent);
  if (!limit || !files.length) return excerpts;
  const chunks = db.prepare(
    "SELECT start_line, content FROM chunks WHERE source_id=(SELECT id FROM sources WHERE path=? AND kind='code') " +
    'AND end_line>=? AND start_line<=? ORDER BY start_line');
  for (const file of files.slice(0,limit)) {
    const line = file.hits[0]?.startLine;
    if (!line || file.score < files[0]!.score * 0.5) continue;
    let start = Math.max(1,line-3), end = line+12;
    for (const {startLine:n} of file.hits.slice(1,8)) {
      if (!n || Math.abs(n-line)>16) continue;
      start = Math.min(start,Math.max(1,n-2));
      end = Math.max(end,n+5);
    }
    const rows = chunks.all(file.path,start,end) as {start_line:number;content:string}[];
    if (!rows.length) continue;
    const lines = rows.flatMap(row=>row.content.split('\n'));
    const offset = rows[0]!.start_line;
    if (offset>start || offset+lines.length<=line) continue;
    for (const [a,b] of [[start,end],[Math.max(start,line-1),line+5],[line,line]] as const) {
      const part = lines.slice(a-offset,b-offset+1);
      const content = part.join('\n');
      if (!content.trim() || content.length>2400 || estimateTokens(JSON.stringify(content))>600) continue;
      excerpts.set(file.path,{startLine:a,endLine:a+part.length-1,content});
      break;
    }
  }
  return excerpts;
}

// Match the indexer's UTF-8, secret masking and CRLF chunk normalization. Only
// return the indexed excerpt. A stale or unreadable file still keeps its anchor.
function matchesDisk(root: string, path: string, hash: string, excerpt: Excerpt) {
  if (!root || !hash || isSensitivePath(path) || path.includes(':') || path.split(/[\\/]/).some(s=>!s || s==='.' || s==='..')) return false;
  const canonicalRoot = realpathSync.native(root);
  const target = resolve(canonicalRoot,path);
  if (relative(target,realpathSync.native(target)) || !lstatSync(target).isFile()) return false;
  const fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.size > 1_000_000) return false;
    const bytes = Buffer.allocUnsafe(before.size);
    if (readSync(fd,bytes,0,bytes.length,0)!==bytes.length || bytes.includes(0)) return false;
    const content = redactLikelySecretLines(bytes.toString('utf8')).content;
    if (sha256(content)!==hash || content.split(/\r?\n/,excerpt.endLine).slice(excerpt.startLine-1).join('\n')!==excerpt.content) return false;
    const after = lstatSync(target);
    return after.isFile() && before.dev===after.dev && before.ino===after.ino && before.size===after.size
      && before.mtimeMs===after.mtimeMs && before.ctimeMs===after.ctimeMs;
  } finally { closeSync(fd); }
}

// SQLite is closed before packing. Capture hashes here but defer disk I/O until
// the caller actually requests a candidate after budget and warning checks.
export function batchExcerpts(db: SqliteDatabase, files: Rank[], intent: string, root: string,
  stats?: {checked:number; rejected:number}) {
  const candidates = indexedExcerpts(db,files,intent);
  const hashes = new Map<string,string>();
  if (candidates.size) {
    const lookup = db.prepare<[string], {content_hash:string}>('SELECT content_hash FROM sources WHERE path=?');
    for (const path of candidates.keys()) hashes.set(path,lookup.get(path)?.content_hash ?? '');
  }
  return {get(path:string) {
    const excerpt = candidates.get(path);
    if (!excerpt) return;
    if (stats) stats.checked++;
    try {
      if (matchesDisk(root,path,hashes.get(path)!,excerpt)) return excerpt;
    } catch { /* A checkout, rename or deletion can race context assembly. */ }
    if (stats) stats.rejected++;
    return undefined;
  }};
}

type FileHit = {projectId:string; [key:string]:unknown};
export function attachExcerpts(files: FileHit[], intent: string, lookup: (file:FileHit)=>Excerpt|undefined,
  budget: {requestedTokens:number}, ceiling: number, size: ()=>number) {
  const limit = limits.get(intent) ?? 0;
  for (const file of files.slice(0,limit)) {
    const excerpt = lookup(file);
    if (!excerpt) continue;
    file.excerpt = excerpt;
    const previous = budget.requestedTokens;
    // Reserve space for changes in the digit count of budget fields.
    const needed = size()+2;
    budget.requestedTokens = Math.max(previous,Math.min(ceiling,Math.ceil(needed/500)*500));
    if (needed>budget.requestedTokens) {
      delete file.excerpt;
      budget.requestedTokens = previous;
    }
  }
}
