import * as lancedb from '@lancedb/lancedb';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';
import { embed, validateEmbeddings } from './ollamaService.js';
import { isValidUuid } from '../lib/validateUuid.js';

const TABLE_NAME = 'document_chunks';
const connections = new Map();
const writes = new Map();
async function writeForUser(userId, operation) {
  const previous = writes.get(userId) || Promise.resolve();
  const current = previous.catch(() => {}).then(operation);
  writes.set(userId, current);
  try {
    return await current;
  } finally {
    if (writes.get(userId) === current) writes.delete(userId);
  }
}

async function db(userId) {
  // userId reaches a filesystem path below — every real caller is already
  // behind requireAuth, which only ever sets a UUID here, but this is the
  // actual point where a bad value (e.g. `..\..\AppData\evil`) would reach
  // path.join/fs.mkdir, so it's checked again right here rather than trusted
  // on the strength of callers upstream (RAG-04 in the security audit).
  if (!isValidUuid(userId)) {
    throw new Error('A valid userId is required to open the per-user vector store.');
  }

  let database = connections.get(userId);
  if (!database) {
    const storageDir = path.dirname(config.dbFile);
    const userVectorDir = path.join(storageDir, 'users', userId, 'lancedb');
    database = fs
      .mkdir(userVectorDir, { recursive: true })
      .then(() => lancedb.connect(userVectorDir));
    connections.set(userId, database);
    database.catch(() => {
      if (connections.get(userId) === database) connections.delete(userId);
    });
  }
  return database;
}

export async function indexChunks(
  { documentId, filename, chunks, chunkIndexes },
  userId,
  { signal } = {},
) {
  if (!chunks.length) return 0;
  if (!isValidUuid(documentId) || !isValidUuid(userId))
    throw new Error('Invalid document indexing identity.');
  const vectors = [];
  // Larger batches = far fewer Ollama round-trips for big spreadsheets/folders.
  const requestedBatch = Number(process.env.EMBED_BATCH_SIZE || 48);
  const EMBED_BATCH =
    Number.isInteger(requestedBatch) && requestedBatch >= 1 && requestedBatch <= 128
      ? requestedBatch
      : 48;
  for (let i = 0; i < chunks.length; i += EMBED_BATCH) {
    signal?.throwIfAborted();
    vectors.push(...(await embed(chunks.slice(i, i + EMBED_BATCH), { signal })));
  }
  validateEmbeddings(vectors, chunks.length);
  const rows = chunks.map((text, index) => ({
    id: randomUUID(),
    documentId,
    filename,
    // A sampled subset keeps each chunk's real position in the document.
    chunkIndex: chunkIndexes?.[index] ?? index,
    text,
    vector: vectors[index],
  }));

  await writeForUser(userId, async () => {
    const connection = await db(userId);
    signal?.throwIfAborted();
    const names = await connection.tableNames();
    if (names.includes(TABLE_NAME)) {
      const table = await connection.openTable(TABLE_NAME);
      await table.add(rows);
    } else await connection.createTable(TABLE_NAME, rows);
  });
  return rows.length;
}

export async function searchChunks(
  query,
  limit = config.ragTopK,
  userId,
  { documentIds, signal } = {},
) {
  if (Array.isArray(documentIds) && !documentIds.length) return [];
  if (documentIds?.some((id) => !isValidUuid(id))) throw new Error('Invalid document scope.');
  const connection = await db(userId);
  if (!(await connection.tableNames()).includes(TABLE_NAME)) return [];
  const [queryVector] = await embed(query, { signal });
  const table = await connection.openTable(TABLE_NAME);
  const hits = documentIds
    ? // This LanceDB version has camelCase filter issues. Filter via stable UUID
      // row IDs before vector ranking, so unrelated documents cannot crowd out
      // the attached file and never enter the model context.
      await scopedVectorSearch(table, queryVector, documentIds, limit)
    : await table.vectorSearch(queryVector).limit(limit).toArray();
  // `_distance` is squared L2, which only reads as relevance for unit vectors. Cosine
  // similarity is comparable across embedding models, so relevance thresholds use it.
  return hits.map((hit) => ({ ...hit, similarity: cosineSimilarity(queryVector, hit.vector) }));
}

/** Cosine similarity of two vectors (arrays or Arrow vectors); null when either is unusable. */
export function cosineSimilarity(a, b) {
  if (!a || !b) return null;
  const x = Array.from(a);
  const y = Array.from(b);
  if (!x.length || x.length !== y.length) return null;
  let dot = 0,
    nx = 0,
    ny = 0;
  for (let i = 0; i < x.length; i++) {
    dot += x[i] * y[i];
    nx += x[i] * x[i];
    ny += y[i] * y[i];
  }
  return nx && ny ? dot / Math.sqrt(nx * ny) : null;
}

export async function scopedVectorSearch(table, queryVector, documentIds, limit) {
  const wanted = new Set(documentIds);
  const ids = (await table.query().select(['id', 'documentId']).toArray())
    .filter((row) => wanted.has(row.documentId) && isValidUuid(row.id))
    .map((row) => row.id);
  if (!ids.length) return [];
  return table
    .vectorSearch(queryVector)
    .where(`id IN (${ids.map((id) => `'${id}'`).join(',')})`)
    .limit(limit)
    .toArray();
}

export async function listIndexedDocuments(userId) {
  const connection = await db(userId);
  if (!(await connection.tableNames()).includes(TABLE_NAME)) return [];
  const table = await connection.openTable(TABLE_NAME);
  const rows = await table.query().select(['documentId', 'filename']).limit(10000).toArray();
  const documents = new Map();
  for (const row of rows) {
    const existing = documents.get(row.documentId);
    if (existing) {
      existing.chunks += 1;
    } else {
      documents.set(row.documentId, {
        id: row.documentId,
        name: row.filename,
        chunks: 1,
      });
    }
  }
  return [...documents.values()];
}

export async function deleteChunks(documentId, userId) {
  // documentId is string-interpolated into a LanceDB filter expression below
  // (LanceDB's delete() takes a filter string, not a parameterized query) —
  // same shape check as userId above, so a malformed id can't break out of
  // the intended filter instead of just matching nothing.
  if (!isValidUuid(documentId)) {
    throw new Error('Invalid document deletion identity.');
  }
  await writeForUser(userId, async () => {
    const connection = await db(userId);
    if (!(await connection.tableNames()).includes(TABLE_NAME)) return;
    const table = await connection.openTable(TABLE_NAME);
    // A filter on `documentId` directly doesn't work on this @lancedb/lancedb
    // version (0.18.2): DataFusion's SQL parser folds an unquoted identifier
    // to lowercase, so `documentId = '...'` was resolving to the
    // nonexistent column `documentid` and throwing on every call — and
    // double-quoting it (`"documentId" = '...'`), which the resulting error
    // message itself suggests, parses without error but silently matches
    // zero rows instead (verified empirically), so every "deleted" document
    // was actually left fully indexed forever. Matching manually against the
    // camelCase field client-side, then deleting by the lowercase `id`
    // column (safe to filter on directly — no case-folding ambiguity),
    // sidesteps the identifier-quoting bug entirely.
    const rows = await table.query().select(['id', 'documentId']).toArray();
    const idsToDelete = rows
      .filter((row) => row.documentId === documentId && isValidUuid(row.id))
      .map((row) => row.id);
    if (!idsToDelete.length) return;
    await table.delete(`id IN (${idsToDelete.map((id) => `'${id}'`).join(',')})`);
    console.log(`[vector] Deleted vector chunks for document: ${documentId}`);
  });
}
