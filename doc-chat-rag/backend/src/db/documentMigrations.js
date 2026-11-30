// Additive migration: existing knowledge, history and accounts remain intact.
import { ensureUnifiedSchema } from '../docintel/unifiedStore.js';
import { migrateMessageTree } from './messageTreeMigration.js';

export function migrateDocuments(db) {
  ensureUnifiedSchema(db);
  for (const [table, columns] of Object.entries({
    documents: {
      purpose: "TEXT NOT NULL DEFAULT 'knowledge'",
      conversationId: 'TEXT',
      workspaceId: 'TEXT',
      metadata: "TEXT NOT NULL DEFAULT '{}'",
    },
    // route: how an assistant answer used the chat's uploads (document / general / hybrid),
    // so a follow-up continues in the same mode. NULL for older messages.
    messages: { attachments: 'TEXT', route: 'TEXT' },
  })) {
    const existing = new Set(
      db
        .prepare(`PRAGMA table_info(${table})`)
        .all()
        .map((c) => c.name),
    );
    for (const [name, declaration] of Object.entries(columns)) {
      if (!existing.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${declaration}`);
    }
  }
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_documents_scope ON documents(userId,purpose,conversationId,workspaceId)',
  );
  db.exec(`CREATE TABLE IF NOT EXISTS document_images (
    documentId TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
    mimeType TEXT NOT NULL, bytes BLOB NOT NULL
  )`);
  // Runs after the messages columns above exist. Conversations become message trees (CHAT-01/03).
  migrateMessageTree(db);
  // Normalize roles: only Admin accounts keep 'Admin'; every other user (including legacy 'Employee') is 'User'.
  db.prepare(
    "UPDATE users SET role = 'Admin' WHERE LOWER(TRIM(COALESCE(role, ''))) = 'admin' AND role != 'Admin'",
  ).run();
  db.prepare(
    "UPDATE users SET role = 'User' WHERE LOWER(TRIM(COALESCE(role, ''))) != 'admin' AND role != 'User'",
  ).run();
}
