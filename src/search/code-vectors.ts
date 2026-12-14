import { ProjectContextError } from "../shared/errors.js";
import { sha256 } from "../shared/ids.js";
import type { SqliteDatabase } from "../storage/database.js";
import type { SearchHit } from "./search-service.js";

const MAX_CHUNKS = 10_000;
const BATCH = 32;
const live = " FROM code_embedding_chunks a JOIN chunks c ON c.id=a.chunk_id " +
  "JOIN sources s ON s.id=c.source_id JOIN code_embeddings e ON e.content_hash=a.content_hash " +
  "WHERE s.kind='code' AND e.fingerprint=?";

function initialized(db: SqliteDatabase) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='code_embeddings'").get();
}

export function hasCodeVectors(db: SqliteDatabase, fingerprint: string): boolean {
  return initialized(db) && !!db.prepare("SELECT 1" + live + " LIMIT 1").get(fingerprint);
}

type Chunk = { id: string; content: string };
function snapshot(db: SqliteDatabase) {
  const links = new Map<string, string>();
  const texts = new Map<string, string>();
  const rows = db.prepare("SELECT c.id,c.content FROM chunks c JOIN sources s ON c.source_id=s.id WHERE s.kind='code'");
  for (const { id, content } of rows.iterate() as Iterable<Chunk>) {
    if (!content.trim()) continue;
    if (links.size >= MAX_CHUNKS) throw new ProjectContextError("EMBEDDING_LIMIT", "Code cache supports up to 10000 nonempty chunks.");
    if (content.length > 64_000) throw new ProjectContextError("EMBEDDING_TEXT_LIMIT", "Code chunk exceeds 64000 characters.");
    const hash = sha256(content);
    links.set(id, hash);
    texts.set(hash, content);
  }
  return { links, texts };
}

// Index updates replace all chunks in a file. Keep content-addressed vectors
// independent of those short-lived links until the next successful rebuild.
export async function prepareCodeVectors(db: SqliteDatabase, fingerprint: string, dimensions: number,
  embed: (texts: string[]) => Promise<number[][]>) {
  const { links, texts } = snapshot(db);
  if (initialized(db)) {
    const hashes = db.prepare("SELECT content_hash FROM code_embeddings WHERE fingerprint=? AND length(vector)=?").pluck();
    for (const hash of hashes.iterate(fingerprint, dimensions * 4) as Iterable<string>) texts.delete(hash);
  }
  const pending = [...texts];
  const vectors = new Map<string, Buffer>();
  for (let offset = 0; offset < pending.length; offset += BATCH) {
    const batch = pending.slice(offset, offset + BATCH);
    const encoded = await embed(batch.map(([, text]) => text));
    if (encoded.length !== batch.length) throw new Error("Code embedding batch size mismatch.");
    for (const [i, [hash]] of batch.entries()) {
      const vector = encoded[i]!;
      const norm = vector.length === dimensions ? Math.hypot(...vector) : 0;
      if (!norm || !Number.isFinite(norm)) throw new Error("Invalid code embedding vector.");
      const bytes = Buffer.alloc(dimensions * 4);
      vector.forEach((value, index) => bytes.writeFloatLE(value / norm, index * 4));
      vectors.set(hash, bytes);
    }
  }
  const commit: () => void = db.transaction(() => {
    // Both the index and the active model may have changed during provider I/O.
    const current = snapshot(db).links;
    if (current.size !== links.size || [...links].some(([id, hash]) => current.get(id) !== hash)) {
      throw new ProjectContextError("EMBEDDING_STALE", "Code index changed during rebuild. Retry the rebuild.");
    }
    db.exec("CREATE TABLE IF NOT EXISTS code_embeddings(content_hash TEXT PRIMARY KEY,fingerprint TEXT NOT NULL,vector BLOB NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS code_embedding_chunks(chunk_id TEXT PRIMARY KEY REFERENCES chunks(id) ON DELETE CASCADE,content_hash TEXT NOT NULL REFERENCES code_embeddings(content_hash));" +
      "CREATE INDEX IF NOT EXISTS code_embedding_hash_idx ON code_embedding_chunks(content_hash);" +
      "DELETE FROM code_embedding_chunks");
    db.prepare("DELETE FROM code_embeddings WHERE fingerprint<>?").run(fingerprint);
    const put = db.prepare("INSERT OR REPLACE INTO code_embeddings VALUES (?,?,?)");
    for (const [hash, bytes] of vectors) put.run(hash, fingerprint, bytes);
    const link = db.prepare("INSERT INTO code_embedding_chunks VALUES (?,?)");
    for (const [id, hash] of links) link.run(id, hash);
    db.exec("DELETE FROM code_embeddings WHERE NOT EXISTS (SELECT 1 FROM code_embedding_chunks a WHERE a.content_hash=code_embeddings.content_hash)");
  });
  return { indexed: links.size, reused: links.size - vectors.size, commit };
}

export function searchCodeVectors(db: SqliteDatabase, fingerprint: string, vector: number[], limit: number): SearchHit[] {
  if (limit <= 0 || !initialized(db)) return [];
  const rows = db.prepare("SELECT c.id,c.content,c.start_line AS startLine,s.path AS source,e.content_hash AS hash,e.vector" + live);
  type Row = Chunk & { startLine: number; source: string; hash: string; vector: Buffer };
  const hits: SearchHit[] = [];
  for (const row of rows.iterate(fingerprint) as Iterable<Row>) {
    if (row.vector.length !== vector.length * 4) throw new Error("Invalid cached code vector length.");
    let score = 0;
    for (let i = 0; i < vector.length; i++) score += vector[i]! * row.vector.readFloatLE(i * 4);
    if (!Number.isFinite(score)) throw new Error("Invalid cached code vector.");
    if (score <= 0.2 || sha256(row.content) !== row.hash) continue;
    hits.push({ id: row.id, kind: "chunk", title: row.source, source: row.source, startLine: row.startLine,
      content: row.content, status: null, score: Math.min(score, 1), recall: { channels: ["code-vector"], matchedTerms: [] } });
  }
  return hits.sort((a,b) => b.score - a.score || a.id.localeCompare(b.id)).slice(0, limit);
}
