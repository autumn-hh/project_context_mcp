import type { SqliteDatabase } from "./database.js";

export const REGISTRY_SCHEMA_VERSION = 4;
export const PROJECT_SCHEMA_VERSION = 16;

export function migrateRegistry(db: SqliteDatabase): void {
  migrate(db, "projects", [{ version: 1, sql: `
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      root_path TEXT NOT NULL UNIQUE,
      remote_url TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_opened_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS projects_remote_url_idx ON projects(remote_url);
  ` }, { version: 2, sql: `
    ALTER TABLE projects ADD COLUMN archived_at TEXT;
    CREATE INDEX IF NOT EXISTS projects_archived_at_idx ON projects(archived_at);

    CREATE TABLE IF NOT EXISTS user_memories (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      reason TEXT,
      status TEXT NOT NULL,
      confidence REAL NOT NULL,
      scope_level TEXT NOT NULL,
      project_id TEXT,
      scope_ref TEXT,
      source_kind TEXT NOT NULL,
      supersedes_id TEXT REFERENCES user_memories(id),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS user_memories_status_idx ON user_memories(status);
    CREATE INDEX IF NOT EXISTS user_memories_scope_idx
      ON user_memories(scope_level, project_id, scope_ref, status);
  ` }, { version: 3, sql: `
    ALTER TABLE projects ADD COLUMN storage_layout TEXT;
  ` }, { version: 4, sql: `
    CREATE TABLE project_creation_receipts (
      request_id TEXT PRIMARY KEY, project_id TEXT NOT NULL UNIQUE,
      root_path TEXT NOT NULL, git INTEGER NOT NULL
    );
  ` }]);
}

export function migrateProject(db: SqliteDatabase): void {
  migrate(db, "sources", [
    { version: 1, sql: `
    CREATE TABLE IF NOT EXISTS metadata (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sources (
      id TEXT PRIMARY KEY,
      path TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      modified_ms REAL NOT NULL,
      indexed_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS chunks (
      id TEXT PRIMARY KEY,
      source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
      source_path TEXT NOT NULL,
      content TEXT NOT NULL,
      start_line INTEGER NOT NULL,
      end_line INTEGER NOT NULL
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
      chunk_id UNINDEXED,
      source_path,
      content,
      tokenize = 'unicode61'
    );

    CREATE TABLE IF NOT EXISTS memories (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      reason TEXT,
      status TEXT NOT NULL,
      confidence REAL NOT NULL,
      scope_json TEXT NOT NULL,
      source_kind TEXT NOT NULL,
      source_ref TEXT,
      supersedes_id TEXT REFERENCES memories(id),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
      memory_id UNINDEXED,
      title,
      content,
      reason,
      tokenize = 'unicode61'
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      goal TEXT NOT NULL,
      status TEXT NOT NULL,
      checkpoint_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT
    );

    CREATE TABLE IF NOT EXISTS index_runs (
      id TEXT PRIMARY KEY,
      started_at TEXT NOT NULL,
      completed_at TEXT,
      status TEXT NOT NULL,
      scanned INTEGER NOT NULL DEFAULT 0,
      indexed INTEGER NOT NULL DEFAULT 0,
      skipped INTEGER NOT NULL DEFAULT 0,
      removed INTEGER NOT NULL DEFAULT 0,
      errors_json TEXT NOT NULL DEFAULT '[]'
    );
  ` },
    { version: 2, sql: `
    CREATE TABLE IF NOT EXISTS symbols (
      id TEXT PRIMARY KEY,
      source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
      source_path TEXT NOT NULL,
      name TEXT NOT NULL,
      qualified_name TEXT NOT NULL,
      kind TEXT NOT NULL,
      signature TEXT,
      start_line INTEGER NOT NULL,
      end_line INTEGER NOT NULL,
      content_hash TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS symbols_name_idx ON symbols(name);
    CREATE INDEX IF NOT EXISTS symbols_qualified_name_idx ON symbols(qualified_name);
    CREATE INDEX IF NOT EXISTS symbols_source_id_idx ON symbols(source_id);
    CREATE TABLE IF NOT EXISTS relations (
      id TEXT PRIMARY KEY,
      source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
      source_path TEXT NOT NULL,
      from_symbol_id TEXT REFERENCES symbols(id) ON DELETE CASCADE,
      from_name TEXT NOT NULL,
      to_name TEXT NOT NULL,
      relation_type TEXT NOT NULL,
      start_line INTEGER NOT NULL,
      evidence TEXT
    );
    CREATE INDEX IF NOT EXISTS relations_from_name_idx ON relations(from_name);
    CREATE INDEX IF NOT EXISTS relations_to_name_idx ON relations(to_name);
    CREATE INDEX IF NOT EXISTS relations_source_id_idx ON relations(source_id);

    CREATE TABLE IF NOT EXISTS git_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      captured_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS memory_sources (
      id TEXT PRIMARY KEY,
      memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
      source_kind TEXT NOT NULL,
      source_ref TEXT,
      source_id TEXT REFERENCES sources(id) ON DELETE SET NULL,
      source_hash TEXT,
      start_line INTEGER,
      end_line INTEGER,
      git_commit TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS memory_sources_memory_idx ON memory_sources(memory_id);
    CREATE INDEX IF NOT EXISTS memory_sources_source_idx ON memory_sources(source_id);

    CREATE TABLE IF NOT EXISTS memory_candidates (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      reason TEXT,
      confidence REAL NOT NULL,
      scope_json TEXT NOT NULL,
      source_kind TEXT NOT NULL,
      source_ref TEXT,
      evidence_json TEXT NOT NULL,
      fingerprint TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS memory_candidates_status_idx ON memory_candidates(status);
  ` },
    { version: 3, sql: `
    CREATE VIRTUAL TABLE IF NOT EXISTS symbols_fts USING fts5(
      symbol_id UNINDEXED,
      name,
      qualified_name,
      signature,
      tokenize = 'unicode61'
    );
    ` },
    { version: 4, sql: `
    CREATE TABLE IF NOT EXISTS search_ngrams (
      term TEXT NOT NULL,
      item_kind TEXT NOT NULL,
      item_id TEXT NOT NULL,
      PRIMARY KEY (term, item_kind, item_id)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS search_ngrams_item_idx ON search_ngrams(item_kind, item_id);
    INSERT OR IGNORE INTO metadata (key, value)
    SELECT 'ngram_schema_version', '1'
    WHERE NOT EXISTS (SELECT 1 FROM sources);
    ` },
    { version: 5, sql: `
    CREATE INDEX IF NOT EXISTS chunks_source_id_idx ON chunks(source_id);
    ` },
    { version: 6, sql: `
    ALTER TABLE memory_sources ADD COLUMN source_excerpt TEXT;
    ALTER TABLE memory_sources ADD COLUMN source_excerpt_hash TEXT;
    ` },
    { version: 7, sql: `
    ALTER TABLE index_runs ADD COLUMN log_json TEXT;
    CREATE INDEX IF NOT EXISTS index_runs_started_idx ON index_runs(started_at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS index_runs_status_started_idx ON index_runs(status, started_at DESC, id DESC);
    ` },
    { version: 8, sql: `
    CREATE INDEX IF NOT EXISTS tasks_updated_id_idx ON tasks(updated_at DESC, id COLLATE BINARY ASC);
    CREATE INDEX IF NOT EXISTS tasks_created_id_idx ON tasks(created_at DESC, id COLLATE BINARY ASC);
    CREATE INDEX IF NOT EXISTS tasks_completed_id_idx ON tasks(completed_at DESC, id COLLATE BINARY ASC);
    CREATE INDEX IF NOT EXISTS tasks_status_updated_id_idx ON tasks(status, updated_at DESC, id COLLATE BINARY ASC);
    CREATE INDEX IF NOT EXISTS tasks_status_created_id_idx ON tasks(status, created_at DESC, id COLLATE BINARY ASC);
    CREATE INDEX IF NOT EXISTS tasks_status_completed_id_idx ON tasks(status, completed_at DESC, id COLLATE BINARY ASC);
    CREATE TABLE IF NOT EXISTS task_events (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL REFERENCES tasks(id),
      kind TEXT NOT NULL CHECK (kind IN ('created', 'checkpoint', 'completed', 'cancelled', 'migration_snapshot')),
      recorded_at TEXT NOT NULL,
      source TEXT NOT NULL,
      snapshot_json TEXT NOT NULL CHECK (json_valid(snapshot_json))
    );
    CREATE INDEX IF NOT EXISTS task_events_task_sequence_idx ON task_events(task_id, sequence DESC);
    CREATE TABLE IF NOT EXISTS task_checkpoint_requests (
      task_id TEXT NOT NULL REFERENCES tasks(id),
      request_id TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      PRIMARY KEY (task_id, request_id)
    ) WITHOUT ROWID;
    INSERT INTO task_events (task_id, kind, recorded_at, source, snapshot_json)
      SELECT tasks.id, 'migration_snapshot', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'migration:v8',
        json_object('id', tasks.id, 'goal', goal, 'status', status,
          'checkpoint', json(checkpoint_json), 'createdAt', created_at,
          'updatedAt', updated_at, 'completedAt', completed_at)
      FROM tasks WHERE NOT EXISTS (SELECT 1 FROM task_events WHERE task_id = tasks.id);
    CREATE TRIGGER IF NOT EXISTS task_events_no_update BEFORE UPDATE ON task_events
      BEGIN SELECT RAISE(ABORT, 'Task history is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS task_events_no_delete BEFORE DELETE ON task_events
      BEGIN SELECT RAISE(ABORT, 'Task history is append-only'); END;
    ` },
    { version: 9, sql: `
    CREATE TABLE IF NOT EXISTS relation_targets (
      relation_id TEXT PRIMARY KEY REFERENCES relations(id) ON DELETE CASCADE,
      to_symbol_id TEXT REFERENCES symbols(id) ON DELETE SET NULL,
      to_source_path TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS relation_targets_symbol_idx ON relation_targets(to_symbol_id);
    CREATE INDEX IF NOT EXISTS relation_targets_source_idx ON relation_targets(to_source_path);
    CREATE INDEX IF NOT EXISTS relations_from_symbol_idx ON relations(from_symbol_id);
    CREATE INDEX IF NOT EXISTS relations_source_path_type_idx ON relations(source_path, relation_type);
    CREATE INDEX IF NOT EXISTS symbols_source_path_idx ON symbols(source_path);
    CREATE INDEX IF NOT EXISTS memories_status_type_updated_idx ON memories(status, type, updated_at DESC, id);
    CREATE INDEX IF NOT EXISTS memories_source_ref_idx ON memories(source_ref);
    ` },
    { version: 10, sql: `
    CREATE TABLE IF NOT EXISTS memory_knowledge (
      id TEXT PRIMARY KEY,
      memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
      memory_hash TEXT NOT NULL,
      document_json TEXT NOT NULL CHECK (json_valid(document_json)),
      status TEXT NOT NULL CHECK (status IN ('pending','accepted','rejected','superseded')),
      version INTEGER NOT NULL CHECK (version >= 1),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS memory_knowledge_memory_status_idx ON memory_knowledge(memory_id,status);
    CREATE INDEX IF NOT EXISTS memory_knowledge_status_updated_idx ON memory_knowledge(status,updated_at DESC,id);
    ` },
    // N-gram rows reference a stable integer item instead of repeating the text item ID in both
    // the primary key and the item index (about 73% smaller on real projects). Opening must stay
    // fast, so the old rows are only renamed here; the next index run converts them in term
    // order (convertLegacyNgrams in ngram-index.ts). Rows up to legacy_ngram_cursor are read
    // from the new tables and later ones from the legacy table, and every delete also removes
    // legacy rows, so the search_ngrams view stays exact for queries and older clients.
    { version: 11, sql: `
    ALTER TABLE search_ngrams RENAME TO legacy_search_ngrams;
    CREATE TABLE IF NOT EXISTS search_items (
      id INTEGER PRIMARY KEY,
      kind TEXT NOT NULL,
      item_id TEXT NOT NULL,
      UNIQUE (kind, item_id)
    );
    CREATE TABLE IF NOT EXISTS search_terms (
      term TEXT NOT NULL,
      item INTEGER NOT NULL,
      PRIMARY KEY (term, item)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS search_terms_item_idx ON search_terms(item);
    CREATE VIEW IF NOT EXISTS search_ngrams AS
      SELECT t.term AS term, i.kind AS item_kind, i.item_id AS item_id
      FROM search_terms t JOIN search_items i ON i.id = t.item
      UNION ALL
      SELECT l.term, l.item_kind, l.item_id FROM legacy_search_ngrams l
      WHERE l.term > COALESCE((SELECT value FROM metadata WHERE key = 'legacy_ngram_cursor'), '');
    CREATE TRIGGER IF NOT EXISTS search_ngrams_insert INSTEAD OF INSERT ON search_ngrams BEGIN
      INSERT OR IGNORE INTO search_items (kind, item_id) VALUES (NEW.item_kind, NEW.item_id);
      INSERT OR IGNORE INTO search_terms (term, item)
        SELECT NEW.term, id FROM search_items WHERE kind = NEW.item_kind AND item_id = NEW.item_id;
    END;
    CREATE TRIGGER IF NOT EXISTS search_ngrams_delete INSTEAD OF DELETE ON search_ngrams BEGIN
      DELETE FROM search_terms WHERE term = OLD.term
        AND item = (SELECT id FROM search_items WHERE kind = OLD.item_kind AND item_id = OLD.item_id);
      DELETE FROM search_items WHERE kind = OLD.item_kind AND item_id = OLD.item_id
        AND NOT EXISTS (SELECT 1 FROM search_terms WHERE item = search_items.id);
      DELETE FROM legacy_search_ngrams WHERE term = OLD.term AND item_kind = OLD.item_kind AND item_id = OLD.item_id;
    END;
    ` },
    { version: 12, sql: `
    CREATE TABLE IF NOT EXISTS task_instructions (
      sequence INTEGER PRIMARY KEY,
      id TEXT NOT NULL UNIQUE,
      task_id TEXT NOT NULL REFERENCES tasks(id),
      request_id TEXT NOT NULL UNIQUE,
      request_session_url TEXT,
      kind TEXT NOT NULL CHECK (kind IN ('task', 'followup')),
      text TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'claimed', 'done', 'cancelled')),
      worker_id TEXT,
      result TEXT,
      created_at TEXT NOT NULL,
      claimed_at TEXT,
      resolved_at TEXT
    );
    CREATE INDEX IF NOT EXISTS task_instructions_task_idx ON task_instructions(task_id, worker_id);
    CREATE INDEX IF NOT EXISTS task_instructions_status_idx ON task_instructions(status, worker_id);
    CREATE TABLE IF NOT EXISTS task_execution_links (
      task_id TEXT PRIMARY KEY REFERENCES tasks(id),
      session_url TEXT NOT NULL,
      project_id TEXT NOT NULL,
      session_id TEXT NOT NULL
    );
    ` },
    { version: 13, sql: `
    CREATE INDEX IF NOT EXISTS task_execution_links_target_idx ON task_execution_links(project_id, session_id);
    CREATE TABLE IF NOT EXISTS task_session_deliveries (
      sequence INTEGER PRIMARY KEY,
      delivery_id TEXT NOT NULL UNIQUE,
      instruction_id TEXT NOT NULL REFERENCES task_instructions(id),
      state TEXT NOT NULL CHECK (state IN ('reserved','started','unknown','retry','completed','failed','interrupted')),
      turn_id TEXT,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS task_session_deliveries_instruction_idx ON task_session_deliveries(instruction_id, sequence);
    CREATE UNIQUE INDEX IF NOT EXISTS task_session_deliveries_active_idx ON task_session_deliveries(instruction_id)
      WHERE state <> 'retry';
    ` },
    { version: 14, sql: `
    ALTER TABLE task_execution_links RENAME TO task_execution_links_v13;
    CREATE TABLE task_execution_links (
      task_id TEXT PRIMARY KEY REFERENCES tasks(id),
      session_url TEXT,
      project_id TEXT NOT NULL,
      session_id TEXT,
      local_mode TEXT CHECK(local_mode IN ('new','existing')),
      provision_id TEXT,
      provision_until INTEGER,
      CHECK ((local_mode IS NULL AND session_url IS NOT NULL AND session_id IS NOT NULL)
          OR (local_mode IS NOT NULL AND session_url IS NULL AND project_id = 'local-codex'
            AND (local_mode = 'new' OR session_id IS NOT NULL)))
    );
    INSERT INTO task_execution_links(task_id,session_url,project_id,session_id)
      SELECT task_id,session_url,project_id,session_id FROM task_execution_links_v13;
    DROP TABLE task_execution_links_v13;
    CREATE INDEX task_execution_links_target_idx ON task_execution_links(project_id, session_id);
    CREATE TABLE IF NOT EXISTS task_instruction_local_requests (
      instruction_id TEXT PRIMARY KEY REFERENCES task_instructions(id),
      mode TEXT NOT NULL CHECK(mode IN ('new','existing')),
      session_id TEXT
    );
    ` },
    { version: 15, sql: `
    CREATE TABLE memory_event_receipts (
      source_kind TEXT NOT NULL,
      event_id TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      memory_id TEXT NOT NULL UNIQUE REFERENCES memories(id),
      PRIMARY KEY (source_kind, event_id)
    );
    ` },
    { version: 16, sql: `
    CREATE TABLE native_instruction_evidence (
      instruction_id TEXT PRIMARY KEY REFERENCES task_instructions(id) ON DELETE CASCADE,
      targets TEXT NOT NULL DEFAULT '[]', baseline TEXT NOT NULL DEFAULT '{}', commands TEXT NOT NULL DEFAULT '[]',
      repair INTEGER NOT NULL DEFAULT 0
    );
    ` },
  ]);
}

interface Migration {
  version: number;
  sql: string;
}

function migrate(db: SqliteDatabase, legacyTable: string, migrations: Migration[]): void {
  let current = db.pragma("user_version", { simple: true }) as number;
  if (current === 0 && tableExists(db, legacyTable)) {
    current = 1;
  }
  for (const migration of migrations) {
    if (migration.version <= current) continue;
    current = db.transaction(() => {
      // Another process may have migrated while this connection waited for the write lock.
      let lockedVersion = db.pragma("user_version", { simple: true }) as number;
      if (lockedVersion === 0 && tableExists(db, legacyTable)) {
        lockedVersion = 1;
        db.pragma("user_version = 1");
      }
      if (migration.version <= lockedVersion) return lockedVersion;
      db.exec(migration.sql);
      db.pragma(`user_version = ${migration.version}`);
      return migration.version;
    }).immediate();
  }
}

function tableExists(db: SqliteDatabase, table: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
}
