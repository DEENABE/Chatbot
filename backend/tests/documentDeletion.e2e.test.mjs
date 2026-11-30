// DOC-04 acceptance test (Enterprise Architecture Blueprint §13): deleting a document, or the account
// that owns it, removes every derived index row and the app's original copy; a startup sweep clears
// rows whose document is already gone. Real SQLite schema, temporary app data folder.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-deletion-'));
process.env.APP_DATA_PATH = dataDir;

const { db } = await import('../src/services/db.js');
const { appendDocuments, deleteDocument } = await import('../src/services/documentsStore.js');
const { saveDocumentStructure, pruneOrphanDocumentStructure } =
  await import('../src/docqa/structuredStore.js');
const { saveUnifiedDocument } = await import('../src/docintel/unifiedStore.js');
const { saveImageAttachment } = await import('../src/services/imageAttachmentService.js');
const { originals } = await import('../src/docintel/originals.js');
const { registerUser, deleteAccount } = await import('../src/services/authService.js');

test.after(() => {
  try {
    db.close();
  } catch {
    /* already closed */
  }
  fs.rmSync(dataDir, { recursive: true, force: true });
});

// Every table that holds rows derived from one document, and its document-id column.
const DERIVED = {
  doc_chunks: 'documentId',
  doc_rows: 'documentId',
  doc_tables: 'documentId',
  doc_parent_chunks: 'documentId',
  doc_entities: 'documentId',
  doc_relations: 'documentId',
  document_versions: 'document_id',
  document_elements: 'document_id',
  document_images: 'documentId',
};
const counts = (documentId) =>
  Object.fromEntries(
    Object.entries(DERIVED).map(([table, column]) => [
      table,
      db.prepare(`SELECT COUNT(*) n FROM ${table} WHERE ${column} = ?`).get(documentId).n,
    ]),
  );
const ftsCount = (table) => db.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n;

/** A fully indexed document: structure, graph, version, elements, image and an original copy. */
async function indexedDocument(userId, name = 'Leave policy.pdf') {
  const id = crypto.randomUUID();
  await appendDocuments([{ id, name, size: 10, purpose: 'knowledge' }], userId);
  saveDocumentStructure({
    documentId: id,
    userId,
    filename: name,
    tables: [{ name: 'Staff', columns: ['Name', 'City'], rows: [['Ravi Kumar', 'Chennai']] }],
    chunks: ['Ravi Kumar from Infosys in Chennai approved the leave policy on 2026-03-01.'],
    parentChunks: [{ text: 'Leave policy section', chunkIndex: 0 }],
  });
  saveUnifiedDocument(db, {
    documentId: id,
    versionId: `ver_${crypto.randomUUID()}`,
    ownerId: userId,
    elements: [{ elementId: 'el_1', type: 'paragraph', text: 'Leave policy' }],
  });
  saveImageAttachment(id, { mimeType: 'image/png', bytes: Buffer.from([1, 2, 3]) });
  const source = path.join(dataDir, `${id}.pdf`);
  fs.writeFileSync(source, '%PDF-1.4 test');
  await originals.keepCopy(userId, id, source, { name, purpose: 'knowledge' });
  return { id, source };
}

test('deleting a document removes every derived row and the original copy, not the user file', async () => {
  const userId = (await registerUser('del-owner', 'Owner', 'correct horse 1')).id;
  const { id, source } = await indexedDocument(userId);
  const before = counts(id);
  for (const [table, n] of Object.entries(before))
    assert.ok(n > 0, `fixture should populate ${table}`);
  const ftsBefore = [ftsCount('doc_chunks_fts'), ftsCount('doc_rows_fts')];

  await deleteDocument(id, userId);

  assert.deepEqual(
    counts(id),
    Object.fromEntries(Object.keys(DERIVED).map((t) => [t, 0])),
    'no derived row survives',
  );
  assert.equal(db.prepare('SELECT COUNT(*) n FROM documents WHERE id = ?').get(id).n, 0);
  assert.equal(ftsCount('doc_chunks_fts'), ftsBefore[0] - before.doc_chunks);
  assert.equal(ftsCount('doc_rows_fts'), ftsBefore[1] - before.doc_rows);
  assert.equal(await originals.get(userId, id), null, 'app copy removed');
  assert.ok(fs.existsSync(source), "the user's own file is never touched");
});

test("deleting an account removes the user's derived rows and copies, and nobody else's", async () => {
  const leaving = (await registerUser('del-leaving', 'Leaving', 'correct horse 2')).id;
  const staying = (await registerUser('del-staying', 'Staying', 'correct horse 3')).id;
  const gone = await indexedDocument(leaving, 'Payroll.xlsx');
  const kept = await indexedDocument(staying, 'Budget.xlsx');

  await deleteAccount(leaving, 'correct horse 2');

  for (const [table, n] of Object.entries(counts(gone.id)))
    assert.equal(n, 0, `${table} rows of the deleted account remain`);
  assert.equal(await originals.get(leaving, gone.id), null);
  for (const [table, n] of Object.entries(counts(kept.id)))
    assert.ok(n > 0, `${table} of another user must stay`);
});

test('the startup sweep removes rows whose document no longer exists and keeps the rest', async () => {
  const userId = (await registerUser('del-sweep', 'Sweep', 'correct horse 4')).id;
  const live = await indexedDocument(userId, 'Live.pdf');
  // A crash between saving structure and registering the document leaves rows like these.
  const ghost = crypto.randomUUID();
  saveDocumentStructure({
    documentId: ghost,
    userId,
    filename: 'Half indexed.pdf',
    tables: [{ name: 'T', columns: ['A'], rows: [['x']] }],
    chunks: ['Priya Sharma from TCS in Madurai signed on 2026-01-05.'],
  });
  assert.ok(counts(ghost).doc_chunks > 0);

  const removed = pruneOrphanDocumentStructure();

  assert.ok(removed.doc_chunks >= 1 && removed.doc_rows >= 1 && removed.doc_tables >= 1);
  for (const [table, n] of Object.entries(counts(ghost))) assert.equal(n, 0, `${table} orphan`);
  assert.ok(counts(live.id).doc_chunks > 0, 'a registered document is untouched');
  assert.deepEqual(
    Object.values(pruneOrphanDocumentStructure()).reduce((a, b) => a + b, 0),
    0,
    'a second sweep finds nothing',
  );
});
