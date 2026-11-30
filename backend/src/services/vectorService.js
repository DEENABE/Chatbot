import * as lancedb from '@lancedb/lancedb';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';
import { embed, validateEmbeddings } from './ollamaService.js';
import { isValidUuid } from '../lib/validateUuid.js';
import { isFeatureEnabled } from '../optimization/config.js';

const TABLE_NAME = 'document_chunks';
const connections = new Map();
const writes = new Map();
const indexedDocsCache = new Map();
const INDEXED_DOCS_TTL_MS = 60_000;

// AnythingLLM-inspired SHA-256 content-hash embedding cache (bounded LRU).
const MAX_VECTOR_CACHE_ENTRIES = 4000;
const vectorCache = new Map();
let cacheHits = 0;
let cacheMisses = 0;

export function hashChunkText(text) {
  return createHash('sha256')
    .update(String(text || '').trim())
    .digest('hex');
}

export function getCachedEmbedding(text) {
  const key = hashChunkText(text);
  const vec = vectorCache.get(key);
  if (vec) {
    // Refresh LRU order
    vectorCache.delete(key);
    vectorCache.set(key, vec);
    cacheHits++;
    return vec;
  }
  cacheMisses++;
  return null;
}

export function setCachedEmbedding(text, vector) {
  if (!Array.isArray(vector) || !vector.length) return;
  const key = hashChunkText(text);
  if (vectorCache.has(key)) vectorCache.delete(key);
  else if (vectorCache.size >= MAX_VECTOR_CACHE_ENTRIES) {
    const oldest = vectorCache.keys().next().value;
    if (oldest !== undefined) vectorCache.delete(oldest);
  }
  vectorCache.set(key, vector);
}

export function clearVectorCache() {
  vectorCache.clear();
  indexedDocsCache.clear();
  cacheHits = 0;
  cacheMisses = 0;
}

export function vectorCacheStats() {
  return {
    size: vectorCache.size,
    maxSize: MAX_VECTOR_CACHE_ENTRIES,
    hits: cacheHits,
    misses: cacheMisses,
  };
}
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
  { signal, useCache = false } = {},
) {
  if (!chunks.length) return 0;
  if (!isValidUuid(documentId) || !isValidUuid(userId))
    throw new Error('Invalid document indexing identity.');
  const vectors = new Array(chunks.length);
  // Larger batches = far fewer Ollama round-trips for big spreadsheets/folders.
  const requestedBatch = Number(process.env.EMBED_BATCH_SIZE || 48);
  const EMBED_BATCH =
    Number.isInteger(requestedBatch) && requestedBatch >= 1 && requestedBatch <= 128
      ? requestedBatch
      : 48;

  const missingIndexes = [];
  for (let i = 0; i < chunks.length; i++) {
    if (useCache) {
      const cached = getCachedEmbedding(chunks[i]);
      if (cached) {
        vectors[i] = cached;
        continue;
      }
    }
    missingIndexes.push(i);
  }

  for (let i = 0; i < missingIndexes.length; i += EMBED_BATCH) {
    signal?.throwIfAborted();
    const sliceIdx = missingIndexes.slice(i, i + EMBED_BATCH);
    const batchTexts = sliceIdx.map((idx) => chunks[idx]);
    const batchVectors = await embed(batchTexts, { signal });
    sliceIdx.forEach((chunkIdx, bIdx) => {
      vectors[chunkIdx] = batchVectors[bIdx];
      if (Array.isArray(batchVectors[bIdx])) setCachedEmbedding(chunks[chunkIdx], batchVectors[bIdx]);
    });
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
    indexedDocsCache.delete(userId);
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
  const useEmbedCache = isFeatureEnabled('hybridRag');
  let queryVector = useEmbedCache ? getCachedEmbedding(query) : null;
  if (!queryVector) {
    const [vec] = await embed(query, { signal });
    queryVector = vec;
    if (useEmbedCache && Array.isArray(queryVector)) setCachedEmbedding(query, queryVector);
  }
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
  const cached = indexedDocsCache.get(userId);
  if (cached && Date.now() - cached.at < INDEXED_DOCS_TTL_MS) {
    return cached.docs.map((doc) => ({ ...doc }));
  }
  const connection = await db(userId);
  if (!(await connection.tableNames()).includes(TABLE_NAME)) {
    indexedDocsCache.set(userId, { at: Date.now(), docs: [] });
    return [];
  }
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
  const docs = [...documents.values()];
  indexedDocsCache.set(userId, { at: Date.now(), docs });
  return docs.map((doc) => ({ ...doc }));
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
    indexedDocsCache.delete(userId);
    console.log(`[vector] Deleted vector chunks for document: ${documentId}`);
  });
}
