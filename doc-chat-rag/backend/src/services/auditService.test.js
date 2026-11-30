import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { migrateAudit } from '../db/auditMigration.js';
import {
  exportAuditLogsCsv,
  GENESIS_HASH,
  getAuditStats,
  pruneAuditLogs,
  queryAuditLogs,
  recordAuditEvent,
  sanitizeMetadata,
  verifyAuditChain,
} from './auditService.js';

function makeTestDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'User'
    );
  `);
  migrateAudit(db);
  return db;
}

test('sanitizeMetadata redacts sensitive fields and truncates huge strings', () => {
  const cleaned = sanitizeMetadata({
    filename: 'contract.pdf',
    password: 'super-secret-password',
    sessionToken: 'abc123',
    nested: { apiKey: 'sk-1234', safe: true },
    prompt: 'confidential user prompt',
    longText: 'x'.repeat(500),
  });
  assert.equal(cleaned.filename, 'contract.pdf');
  assert.equal(cleaned.password, '[REDACTED]');
  assert.equal(cleaned.sessionToken, '[REDACTED]');
  assert.equal(cleaned.prompt, '[REDACTED]');
  assert.equal(cleaned.nested.apiKey, '[REDACTED]');
  assert.equal(cleaned.nested.safe, true);
  assert.ok(cleaned.longText.endsWith('...'));
  assert.ok(cleaned.longText.length <= 303);
});

test('records hash-chained audit logs, verifies integrity, and detects tampering or deletion', () => {
  const db = makeTestDb();
  const e1 = recordAuditEvent(
    { category: 'auth', action: 'LOGIN_SUCCESS', outcome: 'success', actorUsername: 'alice' },
    db,
    { throwOnError: true },
  );
  const e2 = recordAuditEvent(
    { category: 'document', action: 'DOCUMENT_UPLOADED', outcome: 'success', actorUsername: 'alice', metadata: { fileCount: 3 } },
    db,
    { throwOnError: true },
  );
  const e3 = recordAuditEvent(
    { category: 'auth', action: 'LOGIN_FAILED', outcome: 'failure', actorUsername: 'bob', ipAddress: '192.168.1.40' },
    db,
    { throwOnError: true },
  );

  assert.equal(e1.prev_hash, GENESIS_HASH);
  assert.equal(e2.prev_hash, e1.entry_hash);
  assert.equal(e3.prev_hash, e2.entry_hash);

  const ok = verifyAuditChain(db);
  assert.equal(ok.valid, true);
  assert.equal(ok.checked, 3);
  assert.equal(ok.partialHistory, false);

  // Tamper with row #2 metadata directly in SQLite
  db.prepare("UPDATE audit_logs SET metadata = '{\"fileCount\":999}' WHERE id = ?").run(e2.id);
  const tampered = verifyAuditChain(db);
  assert.equal(tampered.valid, false);
  assert.equal(tampered.brokenAtId, e2.id);
  assert.match(tampered.reason, /Hash mismatch/i);

  // Delete middle row to simulate log deletion tampering
  const db2 = makeTestDb();
  const r1 = recordAuditEvent({ category: 'system', action: 'ONE' }, db2, { throwOnError: true });
  const r2 = recordAuditEvent({ category: 'system', action: 'TWO' }, db2, { throwOnError: true });
  const r3 = recordAuditEvent({ category: 'system', action: 'THREE' }, db2, { throwOnError: true });
  assert.ok(r1 && r2 && r3);
  db2.prepare('DELETE FROM audit_logs WHERE id = ?').run(r2.id);
  const deleted = verifyAuditChain(db2);
  assert.equal(deleted.valid, false);
  assert.equal(deleted.brokenAtId, r3.id);
  assert.match(deleted.reason, /Chain link broken/i);
});

test('queryAuditLogs filters, getAuditStats aggregates, and CSV export neutralizes formulas', () => {
  const db = makeTestDb();
  recordAuditEvent(
    {
      category: 'auth',
      action: 'LOGIN_FAILED',
      outcome: 'failure',
      actorUsername: '=CMD|calc',
      ipAddress: '10.0.0.5',
    },
    db,
  );
  recordAuditEvent(
    {
      category: 'export',
      action: 'OUTPUT_DOWNLOADED',
      outcome: 'success',
      actorUsername: 'admin',
      metadata: { name: 'report.pdf' },
    },
    db,
  );

  const authOnly = queryAuditLogs({ category: 'auth' }, db);
  assert.equal(authOnly.total, 1);
  assert.equal(authOnly.entries[0].action, 'LOGIN_FAILED');

  const stats = getAuditStats(db);
  assert.equal(stats.total, 2);
  assert.equal(stats.failedLogins24h, 1);
  assert.equal(stats.byCategory.export, 1);

  const { csv, count } = exportAuditLogsCsv({}, db);
  assert.equal(count, 2);
  // Leading '=' must be neutralized with leading apostrophe to block spreadsheet formula injection
  assert.ok(csv.includes("'=CMD|calc"));
});

test('pruneAuditLogs removes old rows while keeping surviving chain verifiable', () => {
  const db = makeTestDb();
  recordAuditEvent(
    {
      category: 'system',
      action: 'OLD_EVENT',
      timestamp: '2020-01-01T00:00:00.000Z',
    },
    db,
  );
  recordAuditEvent(
    {
      category: 'system',
      action: 'RECENT_EVENT',
      timestamp: new Date().toISOString(),
    },
    db,
  );

  const pruned = pruneAuditLogs(30, { userId: 'admin-1' }, db);
  assert.equal(pruned.deleted, 1);

  const check = verifyAuditChain(db);
  assert.equal(check.valid, true);
  assert.equal(check.partialHistory, true);
  assert.equal(check.checked, 2); // RECENT_EVENT + AUDIT_LOG_PRUNED
});
