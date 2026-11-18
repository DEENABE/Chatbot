/** Additive migration. Legacy memories are retained and are not silently promoted. */
export function migrateMemory(db) {
  db.transaction(() => {
    db.exec(`CREATE TABLE IF NOT EXISTS memory_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
   CREATE UNIQUE INDEX IF NOT EXISTS chats_memory_owner ON chats(id,userId);
   CREATE TABLE IF NOT EXISTS short_term_memories(
    id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    conversation_id TEXT NOT NULL,key TEXT NOT NULL,value TEXT NOT NULL,source TEXT NOT NULL,
    created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,
    FOREIGN KEY(conversation_id,user_id) REFERENCES chats(id,userId) ON DELETE CASCADE,
    UNIQUE(user_id,conversation_id,key));
   CREATE INDEX IF NOT EXISTS short_memory_scope ON short_term_memories(user_id,conversation_id,updated_at);
   CREATE INDEX IF NOT EXISTS short_memory_expiry ON short_term_memories(expires_at);
   CREATE TABLE IF NOT EXISTS task_memories(
    task_id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    conversation_id TEXT REFERENCES chats(id) ON DELETE SET NULL,revision INTEGER NOT NULL,
    value TEXT NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL);
   CREATE INDEX IF NOT EXISTS task_memory_scope ON task_memories(user_id,conversation_id,updated_at);
   CREATE TABLE IF NOT EXISTS task_memory_events(
    id TEXT PRIMARY KEY,task_id TEXT NOT NULL REFERENCES task_memories(task_id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,revision INTEGER NOT NULL,
    value TEXT NOT NULL,created_at INTEGER NOT NULL,UNIQUE(task_id,revision));
   CREATE INDEX IF NOT EXISTS task_events_scope ON task_memory_events(user_id,task_id,revision);
   CREATE TABLE IF NOT EXISTS system_memories(
    machine_id TEXT NOT NULL,key TEXT NOT NULL,value TEXT NOT NULL,classification TEXT NOT NULL
     CHECK(classification IN ('STATIC','SEMI_STATIC','DYNAMIC')),source TEXT NOT NULL,
    last_verified_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,PRIMARY KEY(machine_id,key));
   CREATE TABLE IF NOT EXISTS long_term_memories(
    id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    category TEXT NOT NULL,key TEXT NOT NULL,value TEXT NOT NULL,source TEXT NOT NULL,
    confidence REAL NOT NULL CHECK(confidence>=0 AND confidence<=1),
    created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,UNIQUE(user_id,key));
   CREATE INDEX IF NOT EXISTS long_memory_scope ON long_term_memories(user_id,category,updated_at);
   CREATE TABLE IF NOT EXISTS memory_audit(
    id INTEGER PRIMARY KEY AUTOINCREMENT,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    event TEXT NOT NULL,memory_type TEXT NOT NULL,request_id TEXT,conversation_id TEXT,task_id TEXT,
    created_at INTEGER NOT NULL);
   CREATE INDEX IF NOT EXISTS memory_audit_owner ON memory_audit(user_id,created_at);`);
    db.prepare('INSERT OR IGNORE INTO memory_migrations VALUES(1,?)').run(new Date().toISOString());
  })();
  migrateMemoryProvenance(db);
}

/**
 * Version 2 (MEM-01 / MEM-02): provenance and conflict handling for long-term memory.
 * Every memory records the chat and message it came from and whether the user stated it as a
 * correction. A contradicting value is kept as a candidate version instead of overwriting the
 * active one; a correction keeps the old value as a superseded version.
 */
export function migrateMemoryProvenance(db) {
  const cols = new Set(
    db
      .prepare('PRAGMA table_info(long_term_memories)')
      .all()
      .map((c) => c.name),
  );
  db.transaction(() => {
    const add = (name, decl) => {
      if (!cols.has(name)) db.exec(`ALTER TABLE long_term_memories ADD COLUMN ${name} ${decl}`);
    };
    add('status', "TEXT NOT NULL DEFAULT 'active'");
    add('source_conversation_id', 'TEXT');
    add('source_message_id', 'TEXT');
    add('user_correction', 'INTEGER NOT NULL DEFAULT 0');
    add('importance', 'REAL');
    db.exec(`CREATE TABLE IF NOT EXISTS long_term_memory_versions(
      id TEXT PRIMARY KEY,
      memory_id TEXT NOT NULL REFERENCES long_term_memories(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      value TEXT NOT NULL,
      category TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('candidate','superseded','rejected','accepted')),
      source TEXT NOT NULL,
      source_conversation_id TEXT,
      source_message_id TEXT,
      created_at INTEGER NOT NULL,
      resolved_at INTEGER);
     CREATE INDEX IF NOT EXISTS long_memory_versions_owner
      ON long_term_memory_versions(user_id, memory_id, status);`);
    db.prepare('INSERT OR IGNORE INTO memory_migrations VALUES(2,?)').run(new Date().toISOString());
  })();
}
