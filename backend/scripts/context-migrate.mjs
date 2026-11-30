#!/usr/bin/env node
/**
 * Context Orchestrator schema: status, apply, or roll back.
 *
 *   node backend/scripts/context-migrate.mjs            status
 *   node backend/scripts/context-migrate.mjs --up       apply (also happens automatically on server start)
 *   node backend/scripts/context-migrate.mjs --down     drop ONLY the orchestrator's tables
 *                                                       (conversation_context, conversation_tasks,
 *                                                        context_memories(+fts), context_migrations)
 *
 * Rollback leaves every other table (users, chats, messages, documents, memories, ...) untouched. To keep the code
 * deployed but stop using the tables, set CONTEXT_ORCHESTRATOR=off instead (no data change at all). Note that the
 * server re-applies the schema on start while the module is deployed, so --down is for removing the feature.
 * Uses APP_DATA_PATH like the server (storage/db.sqlite under it).
 */
import { getDb } from '../src/db/connection.js';
import {
  contextSchemaStatus,
  migrateContext,
  rollbackContextSchema,
} from '../src/context/state/migrations.js';

const db = getDb();
const arg = process.argv[2] || '';
if (arg === '--down') {
  const before = db
    .prepare(
      "SELECT COUNT(*) AS n FROM sqlite_master WHERE name IN ('conversation_context','conversation_tasks','context_memories')",
    )
    .get().n;
  rollbackContextSchema(db);
  console.log(
    `Context Orchestrator tables removed (${before} found). Other tables were not modified.`,
  );
} else if (arg === '--up') {
  migrateContext(db);
  console.log('Context Orchestrator schema applied:', contextSchemaStatus(db));
} else {
  const status = contextSchemaStatus(db);
  console.log(status.length ? status : 'Context Orchestrator schema not applied.');
  for (const table of ['conversation_context', 'conversation_tasks', 'context_memories'])
    try {
      console.log(`${table}: ${db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n} row(s)`);
    } catch {
      console.log(`${table}: (absent)`);
    }
}
db.close();
