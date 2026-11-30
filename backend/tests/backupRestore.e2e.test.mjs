// OPS-02 acceptance test (Enterprise Architecture Blueprint §13): restore from backup leaves
// SQLite, LanceDB folders and files consistent and usable. The "restart" is: close the database,
// run the startup restore step, open the database again.
import '../test/helpers/isolatedAppData.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const { config } = await import('../src/config.js');
const { db } = await import('../src/services/db.js');
const { default: Database } = await import('better-sqlite3');
const { registerUser } = await import('../src/services/authService.js');
const { appendDocuments } = await import('../src/services/documentsStore.js');
const backups = await import('../src/services/backupService.js');
const { applyPendingRestore } = await import('../src/lib/applyPendingRestore.js');
const { backupDir } = await import('../src/lib/backupLayout.js');

const storage = path.dirname(config.dbFile);
const userId = (await registerUser('backup-owner', 'Owner', 'correct horse 7')).id;
const chatId = crypto.randomUUID();
const now = new Date().toISOString();
db.prepare(
  'INSERT INTO chats (id, userId, title, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)',
).run(chatId, userId, 'Leave policy questions', now, now);
const docId = crypto.randomUUID();
await appendDocuments([{ id: docId, name: 'Policy.pdf', size: 3, purpose: 'knowledge' }], userId);
const vectorFile = path.join(
  storage,
  'users',
  userId,
  'lancedb',
  'document_chunks.lance',
  'data.bin',
);
fs.mkdirSync(path.dirname(vectorFile), { recursive: true });
fs.writeFileSync(vectorFile, 'vectors v1');
const originalCopy = path.join(storage, 'docintel', 'originals', docId, 'data');
fs.mkdirSync(path.dirname(originalCopy), { recursive: true });
fs.writeFileSync(originalCopy, 'original v1');
const runtimeCache = path.join(storage, 'coding-runtime', 'node.zip');
fs.mkdirSync(path.dirname(runtimeCache), { recursive: true });
fs.writeFileSync(runtimeCache, 'not data');

const quiet = { log() {}, error() {} };
let snapshot;

test('a backup is a verified copy of the database and app data folders, not caches', async () => {
  let held = false;
  snapshot = await backups.createBackup({
    userId,
    hold: async () => {
      held = true;
      return () => {};
    },
  });
  assert.ok(held, 'uploads are held while copying');
  assert.equal(backups.listBackups()[0].id, snapshot.id);
  assert.deepEqual(backups.verifyBackup(snapshot.id), { id: snapshot.id, ok: true, problems: [] });
  const dir = backupDir(snapshot.id);
  assert.ok(fs.existsSync(path.join(dir, 'db.sqlite')));
  assert.ok(
    fs.existsSync(path.join(dir, 'users', userId, 'lancedb', 'document_chunks.lance', 'data.bin')),
  );
  assert.ok(!fs.existsSync(path.join(dir, 'coding-runtime')), 'runtimes are not backed up');
  const both = await Promise.allSettled([
    backups.createBackup({ hold: async () => () => {} }),
    backups.createBackup({ hold: async () => () => {} }),
  ]);
  assert.deepEqual(
    both.map((r) => r.status),
    ['fulfilled', 'rejected'],
    'only one backup runs at a time',
  );
  assert.match(both[1].reason.message, /already being made/);
  backups.deleteBackup(both[0].value.id);
});

test('a tampered backup fails verification and cannot be staged for restore', async () => {
  const spare = await backups.createBackup({ hold: async () => () => {} });
  fs.appendFileSync(path.join(backupDir(spare.id), 'docintel', 'originals', docId, 'data'), 'X');
  const check = backups.verifyBackup(spare.id);
  assert.equal(check.ok, false);
  assert.match(check.problems[0], /Changed: docintel\/originals/);
  assert.throws(() => backups.requestRestore(spare.id), /failed verification/);
  assert.equal(backups.pendingRestore(), null);
  backups.deleteBackup(spare.id);
});

test('restore brings back SQLite, vectors and files, and keeps today as a restorable backup', () => {
  // Changes after the backup that the restore must undo.
  db.prepare('DELETE FROM chats WHERE id = ?').run(chatId);
  db.prepare("UPDATE documents SET name = 'Renamed.pdf' WHERE id = ?").run(docId);
  fs.writeFileSync(vectorFile, 'vectors v2');
  fs.rmSync(originalCopy);

  const staged = backups.requestRestore(snapshot.id, { userId });
  assert.equal(staged.backupId, snapshot.id);
  assert.throws(() => backups.deleteBackup(snapshot.id), /waiting to be restored/);

  db.close(); // the backend stops
  const result = applyPendingRestore({ log: quiet }); // the next start, before the database opens
  assert.equal(result.ok, true, result.message);
  assert.equal(backups.pendingRestore(), null);

  const reopened = new Database(config.dbFile);
  try {
    assert.equal(
      reopened.prepare('SELECT title FROM chats WHERE id = ?').get(chatId)?.title,
      'Leave policy questions',
    );
    assert.equal(
      reopened.prepare('SELECT name FROM documents WHERE id = ?').get(docId)?.name,
      'Policy.pdf',
    );
    assert.equal(reopened.pragma('integrity_check', { simple: true }), 'ok');
  } finally {
    reopened.close();
  }
  assert.equal(fs.readFileSync(vectorFile, 'utf8'), 'vectors v1');
  assert.equal(fs.readFileSync(originalCopy, 'utf8'), 'original v1');
  assert.equal(fs.readFileSync(runtimeCache, 'utf8'), 'not data', 'caches are left alone');

  const before = backups.listBackups().find((b) => b.id === result.preRestoreId);
  assert.equal(before.kind, 'pre-restore');
  assert.equal(
    backups.verifyBackup(before.id).ok,
    true,
    'the pre-restore data is itself restorable',
  );
  assert.equal(
    fs.readFileSync(
      path.join(
        backupDir(before.id),
        'users',
        userId,
        'lancedb',
        'document_chunks.lance',
        'data.bin',
      ),
      'utf8',
    ),
    'vectors v2',
  );
  assert.equal(backups.lastRestore().ok, true);
});

test('a restore request for a backup that was damaged afterwards keeps the current data', () => {
  const marker = path.join(storage, 'uploads', 'marker.txt');
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  fs.writeFileSync(marker, 'today');
  backups.requestRestore(snapshot.id, { userId });
  fs.rmSync(path.join(backupDir(snapshot.id), 'db.sqlite'));

  const result = applyPendingRestore({ log: quiet });
  assert.equal(result.ok, false);
  assert.match(result.message, /current data kept/);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'today');
  assert.ok(fs.existsSync(config.dbFile), 'the live database is untouched');
  assert.equal(applyPendingRestore({ log: quiet }), null, 'nothing is left pending');
});
