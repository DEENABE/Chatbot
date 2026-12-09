// Embedding spaces: an index built with one embedding model is never searched with another model's query vectors,
// switching models re-indexes in the background without losing search, and deletes reach every space.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

process.env.APP_DATA_PATH = fs.mkdtempSync(path.join(os.tmpdir(), 'embedding-spaces-'));
process.env.EMBEDDING_AUTO_REINDEX = 'off'; // the test drives re-indexing explicitly
delete process.env.LEGACY_EMBEDDING_MODEL;
const { config } = await import('../config.js');
const vectors = await import('./vectorService.js');
const { embeddingSpace, LEGACY_TABLE } = await import('./embeddingSpace.js');

// Fake Ollama /api/embed: each model maps text to a different direction, so a cross-space comparison is detectable.
const calls = [];
const vectorFor = (model, text) => {
  const t = String(text);
  const topic = /invoice|payment/i.test(t) ? 0 : /holiday|leave/i.test(t) ? 1 : 2;
  const v = [0.05, 0.05, 0.05, 0.05, 0.05, 0.05];
  v[(/embeddinggemma/.test(model) ? 3 : 0) + topic] = 1; // nomic uses dims 0-2, EmbeddingGemma dims 3-5
  return v;
};
const original = globalThis.fetch;
test.before(() => {
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    const input = Array.isArray(body.input) ? body.input : [body.input];
    calls.push({ model: body.model, input });
    return Response.json({ embeddings: input.map((t) => vectorFor(body.model, t)) });
  };
});
test.after(() => {
  globalThis.fetch = original;
});

test('switching nomic → EmbeddingGemma: search stays on the complete old index until re-indexing finishes', async () => {
  const user = randomUUID();
  const invoice = randomUUID();
  const leave = randomUUID();

  // 1. The existing index, built with nomic-embed-text (no prefixes) in document_chunks.
  config.embeddingModel = 'nomic-embed-text:latest';
  await vectors.indexChunks({ documentId: invoice, filename: 'invoice.pdf', chunks: ['Invoice payment terms: 30 days'] }, user);
  assert.equal(embeddingSpace().table, LEGACY_TABLE);
  let status = await vectors.embeddingIndexStatus(user);
  assert.equal(status.searchTable, LEGACY_TABLE);
  assert.equal(status.migrationPending, false);

  // 2. Switch the active model. Nothing is re-indexed yet: search must still use nomic for the query.
  config.embeddingModel = 'embeddinggemma:latest';
  calls.length = 0;
  let hits = await vectors.searchChunks('when is the invoice payment due', 3, user);
  assert.deepEqual(hits.map((h) => h.documentId), [invoice]);
  assert.ok(calls.every((c) => c.model === 'nomic-embed-text:latest'), 'the old table is queried with ITS model');
  status = await vectors.embeddingIndexStatus(user);
  assert.equal(status.migrationPending, true);
  assert.equal(status.searchModel, 'nomic-embed-text:latest');

  // 3. A new upload during the migration is written to both spaces, so it is searchable right away.
  calls.length = 0;
  await vectors.indexChunks({ documentId: leave, filename: 'handbook.pdf', chunks: ['Annual leave: 24 holiday days'] }, user);
  assert.deepEqual(new Set(calls.map((c) => c.model)), new Set(['embeddinggemma:latest', 'nomic-embed-text:latest']));
  assert.ok(calls.find((c) => c.model === 'embeddinggemma:latest').input[0].startsWith('title: none | text: '), 'EmbeddingGemma document prefix');
  hits = await vectors.searchChunks('how many leave days', 3, user);
  assert.equal(hits[0].documentId, leave);

  // 4. Re-index: only the missing document is re-embedded (no duplicates), then the new table serves search.
  calls.length = 0;
  const result = await vectors.reindexEmbeddings(user);
  assert.equal(result.status, 'complete');
  assert.equal(result.documents, 1, 'the handbook was already in the new space');
  assert.ok(calls.every((c) => c.model === 'embeddinggemma:latest'));
  status = await vectors.embeddingIndexStatus(user);
  assert.equal(status.migrationPending, false);
  assert.equal(status.searchModel, 'embeddinggemma:latest');
  assert.notEqual(status.searchTable, LEGACY_TABLE);
  const docs = await vectors.listIndexedDocuments(user);
  assert.deepEqual(docs.map((d) => d.id).sort(), [invoice, leave].sort());
  assert.ok(docs.every((d) => d.chunks === 1), 'each document indexed once in the active space');

  calls.length = 0;
  hits = await vectors.searchChunks('invoice payment', 3, user);
  assert.equal(hits[0].documentId, invoice);
  assert.ok(calls.every((c) => c.model === 'embeddinggemma:latest' && c.input[0].startsWith('task: search result | query: ')), 'query embedded in the same space, with the query prefix');
  assert.ok(hits[0].similarity > 0.9, 'same-space similarity');

  // 5. The old index is preserved (switching back needs no re-index) and deletes reach both spaces.
  assert.equal((await vectors.embeddingIndexStatus(user)).tables.length, 2);
  await vectors.deleteChunks(invoice, user);
  assert.deepEqual((await vectors.listIndexedDocuments(user)).map((d) => d.id), [leave]);
  config.embeddingModel = 'nomic-embed-text:latest';
  assert.deepEqual((await vectors.listIndexedDocuments(user)).map((d) => d.id), [leave], 'deleted from the nomic table too');
  hits = await vectors.searchChunks('invoice payment', 3, user);
  assert.ok(!hits.some((h) => h.documentId === invoice));
});

test('a new user on EmbeddingGemma gets one table, prefixes on both sides, and no migration', async () => {
  config.embeddingModel = 'embeddinggemma:latest';
  const user = randomUUID();
  const doc = randomUUID();
  await vectors.indexChunks({ documentId: doc, filename: 'a.txt', chunks: ['payment schedule'] }, user);
  const status = await vectors.embeddingIndexStatus(user);
  assert.equal(status.migrationPending, false);
  assert.equal(status.tables.length, 1);
  assert.equal(status.tables[0].model, 'embeddinggemma:latest');
  assert.equal(status.tables[0].dimensions, 6);
  assert.equal((await vectors.searchChunks('payment', 2, user))[0].documentId, doc);
});

test('the embedding cache never returns one model\'s vector for another model', async () => {
  vectors.clearVectorCache();
  vectors.setCachedEmbedding('same text', [1, 0, 0], embeddingSpace('nomic-embed-text').signature);
  assert.equal(vectors.getCachedEmbedding('same text', embeddingSpace('embeddinggemma:latest').signature), null);
  assert.deepEqual(vectors.getCachedEmbedding('same text', embeddingSpace('nomic-embed-text').signature), [1, 0, 0]);
});
