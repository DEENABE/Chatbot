/**
 * Context Orchestrator schema. Additive and idempotent; never alters or drops an existing table.
 *
 * It reuses what already exists instead of duplicating it:
 *   - user facts (name, role, preferences) stay in long_term_memories (memory/), with their confidence and
 *     provenance; this module only reads them.
 *   - rolling summaries stay in conversation_summaries (optimization/ConversationSummarizer.js).
 *   - agent/desktop task checkpoints stay in task_memories (memory/TaskMemoryService.js), whose strict
 *     checkpoint projection does not fit conversational tasks.
 * New tables (the proposed logical schemas, adapted):
 *   conversation_context  Level 2 — what a conversation is about now: active task, topic, suppressed topics,
 *                         salient entities, referenced documents, pending clarification, a bounded turn ledger.
 *   conversation_tasks    Level 2 — generic task state (typed slots, progress, last output, dependencies, history).
 *   context_memories      Level 3 — cross-chat recall of task results, document references and topics, with
 *                         confidence and source tracking; FTS5 index kept in sync by triggers.
 * Every row is owned by (user_id, conversation_id) with a composite foreign key to chats(id, userId), so a
 * conversation's state is deleted with the conversation and can never point at another user's chat.
 *
 * Rollback: rollbackContextSchema(db) drops exactly these tables (see backend/scripts/context-migrate.mjs --down).
 */
export const CONTEXT_SCHEMA_VERSION = 1;

const V1 = `
CREATE TABLE IF NOT EXISTS context_migrations(
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS conversation_context(
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL,
  active_task_id TEXT,
  active_topic TEXT,
  context_json TEXT NOT NULL DEFAULT '{}',
  revision INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY(user_id, conversation_id),
  FOREIGN KEY(conversation_id, user_id) REFERENCES chats(id, userId) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS conversation_tasks(
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL,
  task_type TEXT NOT NULL,
  title TEXT,
  status TEXT NOT NULL CHECK(status IN ('active','awaiting_input','paused','completed','cancelled')),
  task_state_json TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY(conversation_id, user_id) REFERENCES chats(id, userId) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS conversation_tasks_scope
  ON conversation_tasks(user_id, conversation_id, status, updated_at);
CREATE TABLE IF NOT EXISTS context_memories(
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conversation_id TEXT NOT NULL,
  memory_type TEXT NOT NULL CHECK(memory_type IN ('task_result','document_ref','topic','fact')),
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  keywords TEXT NOT NULL DEFAULT '',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  confidence REAL NOT NULL CHECK(confidence >= 0 AND confidence <= 1),
  source TEXT NOT NULL CHECK(source IN ('assistant_output','user_statement','upload','tool_result')),
  source_message_id TEXT,
  task_id TEXT,
  content_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL,
  UNIQUE(user_id, content_hash),
  FOREIGN KEY(conversation_id, user_id) REFERENCES chats(id, userId) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS context_memories_owner
  ON context_memories(user_id, memory_type, last_used_at);
CREATE VIRTUAL TABLE IF NOT EXISTS context_memories_fts USING fts5(
  title, content, keywords,
  memory_id UNINDEXED, user_id UNINDEXED,
  tokenize = 'unicode61 remove_diacritics 2'
);
CREATE TRIGGER IF NOT EXISTS context_memories_ai AFTER INSERT ON context_memories BEGIN
  INSERT INTO context_memories_fts(title, content, keywords, memory_id, user_id)
  VALUES (new.title, new.content, new.keywords, new.id, new.user_id);
END;
CREATE TRIGGER IF NOT EXISTS context_memories_ad AFTER DELETE ON context_memories BEGIN
  DELETE FROM context_memories_fts WHERE memory_id = old.id;
END;
CREATE TRIGGER IF NOT EXISTS context_memories_au AFTER UPDATE OF title, content, keywords ON context_memories BEGIN
  DELETE FROM context_memories_fts WHERE memory_id = old.id;
  INSERT INTO context_memories_fts(title, content, keywords, memory_id, user_id)
  VALUES (new.title, new.content, new.keywords, new.id, new.user_id);
END;
`;

const migrated = new WeakSet();

/** Apply the schema (once per database handle). Requires the chats/users tables of db/schema.sql. */
export function migrateContext(db) {
  if (migrated.has(db)) return;
  const tables = new Set(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((row) => row.name),
  );
  if (!tables.has('chats') || !tables.has('users')) return;
  db.transaction(() => {
    // The composite foreign keys need a unique key on chats(id, userId); memory/migrations.js creates the same one.
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS chats_memory_owner ON chats(id, userId);');
    db.exec(V1);
    db.prepare(
      'INSERT OR IGNORE INTO context_migrations(version, name, applied_at) VALUES(?, ?, ?)',
    ).run(
      1,
      'conversation_context, conversation_tasks, context_memories(+fts)',
      new Date().toISOString(),
    );
  })();
  migrated.add(db);
}

/** Remove exactly what migrateContext created. Chats, messages and every other table are untouched. */
export function rollbackContextSchema(db) {
  db.transaction(() => {
    db.exec(`
      DROP TRIGGER IF EXISTS context_memories_ai;
      DROP TRIGGER IF EXISTS context_memories_ad;
      DROP TRIGGER IF EXISTS context_memories_au;
      DROP TABLE IF EXISTS context_memories_fts;
      DROP TABLE IF EXISTS context_memories;
      DROP TABLE IF EXISTS conversation_tasks;
      DROP TABLE IF EXISTS conversation_context;
      DROP TABLE IF EXISTS context_migrations;
    `);
  })();
  migrated.delete(db);
}

export function contextSchemaStatus(db) {
  try {
    return db
      .prepare(
        'SELECT version, name, applied_at AS appliedAt FROM context_migrations ORDER BY version',
      )
      .all();
  } catch {
    return [];
  }
}
