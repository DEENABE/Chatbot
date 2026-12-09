import * as lancedb from '@lancedb/lancedb';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';
import { embed, validateEmbeddings } from './ollamaService.js';
import { isValidUuid } from '../lib/validateUuid.js';
import { isFeatureEnabled } from '../optimization/config.js';
import {
  autoReindexEnabled,
  embeddingSpace,
  isChunkTable,
  LEGACY_TABLE,
  legacySpace,
  sameEmbeddingModel,
  spaceTable,
  withDocumentPrefix,
  withQueryPrefix,
} from './embeddingSpace.js';

// Embedding spaces (services/embeddingSpace.js): every LanceDB chunk table belongs to exactly one embedding model +
// prefix configuration, recorded in a per-user manifest. Documents and queries of a table are always embedded in
// that table's space; vectors of two spaces are never mixed or compared. When the active space changes (e.g.
// nomic-embed-text → EmbeddingGemma), existing chunks are re-embedded into the new table in the background from
// their stored text; until that finishes, search keeps using the complete previous table and new uploads are
// written to both, so nothing disappears from search and nothing is indexed twice.
const MANIFEST_FILE = 'embedding-manifest.json';
const connections = new Map();
const writes = new Map();
const indexedDocsCache = new Map();
const migrations = new Map();
const INDEXED_DOCS_TTL_MS = 60_000;

// AnythingLLM-inspired SHA-256 content-hash embedding cache (bounded LRU), keyed by space + text.
const MAX_VECTOR_CACHE_ENTRIES = 4000;
const vectorCache = new Map();
let cacheHits = 0;
let cacheMisses = 0;

export function hashChunkText(text) {
  return createHash('sha256')
    .update(String(text || '').trim())
    .digest('hex');
}

const cacheKey = (text, signature) => hashChunkText(`${signature || embeddingSpace().signature}\u0000${String(text || '').trim()}`);

export function getCachedEmbedding(text, signature) {
  const key = cacheKey(text, signature);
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

export function setCachedEmbedding(text, vector, signature) {
  if (!Array.isArray(vector) || !vector.length) return;
  const key = cacheKey(text, signature);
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

function userVectorDir(userId) {
  return path.join(path.dirname(config.dbFile), 'users', userId, 'lancedb');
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
    const dir = userVectorDir(userId);
    database = fs.mkdir(dir, { recursive: true }).then(() => lancedb.connect(dir));
    connections.set(userId, database);
    database.catch(() => {
      if (connections.get(userId) === database) connections.delete(userId);
    });
  }
  return database;
}

// ---- manifest: which space each chunk table belongs to ---------------------------------------------------------
async function readManifest(userId) {
  try {
    const raw = JSON.parse(await fs.readFile(path.join(userVectorDir(userId), MANIFEST_FILE), 'utf8'));
    return raw && typeof raw.tables === 'object' ? raw : { version: 1, tables: {} };
  } catch {
    return { version: 1, tables: {} };
  }
}

async function writeManifest(userId, manifest) {
  const file = path.join(userVectorDir(userId), MANIFEST_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(manifest, null, 2));
  await fs.rename(tmp, file);
}

async function updateManifest(userId, table, patch) {
  const manifest = await readManifest(userId);
  manifest.tables[table] = { ...(manifest.tables[table] || {}), ...patch, updatedAt: new Date().toISOString() };
  await writeManifest(userId, manifest);
  return manifest;
}

/** The space a table belongs to (a legacy table without an entry is the LEGACY_EMBEDDING_MODEL space). */
function spaceOfTable(table, manifest) {
  const entry = manifest.tables[table];
  if (entry?.model) return { ...embeddingSpace(entry.model), table, prefixes: entry.prefixes || embeddingSpace(entry.model).prefixes };
  return table === LEGACY_TABLE ? legacySpace() : null;
}

const tableStatus = (table, manifest, names) => {
  if (!names.includes(table)) return 'missing';
  return manifest.tables[table]?.status || (table === LEGACY_TABLE ? 'ready' : 'ready');
};

/**
 * Where to read and write for this user right now:
 *   read   the active space's table once complete, else the most complete previous table (with ITS model)
 *   write  the active table, plus the read table while a migration is pending (so new files stay searchable)
 */
async function resolveSpaces(userId, connection) {
  const names = (await connection.tableNames()).filter(isChunkTable);
  let manifest = await readManifest(userId);
  if (names.includes(LEGACY_TABLE) && !manifest.tables[LEGACY_TABLE]?.model) {
    // First sight of an index that predates embedding spaces: record which model built it, once.
    const legacy = legacySpace();
    manifest = await updateManifest(userId, LEGACY_TABLE, { model: legacy.model, signature: legacy.signature, prefixes: legacy.prefixes, status: 'ready', recordedFrom: 'legacy-index' });
  }
  // The legacy table's recorded model decides whether the active space IS the legacy space.
  const legacyModel = manifest.tables[LEGACY_TABLE]?.model;
  const configured = embeddingSpace();
  const active =
    legacyModel && sameEmbeddingModel(configured.model, legacyModel) && !configured.prefixes.query && !configured.prefixes.document
      ? { ...configured, table: LEGACY_TABLE, legacy: true }
      : configured.table === LEGACY_TABLE && legacyModel && !sameEmbeddingModel(configured.model, legacyModel)
        ? { ...configured, table: spaceTable(configured.model, configured.signature), legacy: false }
        : configured;
  const activeStatus = tableStatus(active.table, manifest, names);
  const others = names.filter((t) => t !== active.table && tableStatus(t, manifest, names) === 'ready');
  const fallbackTable = others.includes(LEGACY_TABLE) ? LEGACY_TABLE : others[0] || null;
  const fallback = fallbackTable ? spaceOfTable(fallbackTable, manifest) : null;
  // Nothing else indexed: the active table is complete by definition (a fresh install or a fresh user).
  const activeReady = activeStatus === 'ready' || !fallback;
  const read = activeReady ? active : fallback;
  const migrationPending = !activeReady && Boolean(fallback);
  return { active, activeStatus, read, fallback, migrationPending, manifest, names };
}

async function embedInSpace(space, texts, { signal, kind = 'document', useCache = false } = {}) {
  const vectors = new Array(texts.length);
  const requestedBatch = Number(process.env.EMBED_BATCH_SIZE || 48);
  // Larger batches = far fewer Ollama round-trips for big spreadsheets/folders.
  const batchSize = Number.isInteger(requestedBatch) && requestedBatch >= 1 && requestedBatch <= 128 ? requestedBatch : 48;
  const missing = [];
  for (let i = 0; i < texts.length; i++) {
    const cached = useCache ? getCachedEmbedding(`${kind}:${texts[i]}`, space.signature) : null;
    if (cached) vectors[i] = cached;
    else missing.push(i);
  }
  for (let i = 0; i < missing.length; i += batchSize) {
    signal?.throwIfAborted();
    const idx = missing.slice(i, i + batchSize);
    const raw = idx.map((j) => texts[j]);
    const input = kind === 'query' ? raw.map((t) => withQueryPrefix(space, t)) : withDocumentPrefix(space, raw);
    const batch = await embed(input, { signal, model: space.model });
    idx.forEach((j, b) => {
      vectors[j] = batch[b];
      if (Array.isArray(batch[b])) setCachedEmbedding(`${kind}:${texts[j]}`, batch[b], space.signature);
    });
  }
  validateEmbeddings(vectors, texts.length);
  return vectors;
}

/** Add rows to a table of one space; refuses vectors whose dimension differs from the table's. */
async function addRows(userId, connection, space, rows, manifest, { status } = {}) {
  const dims = rows[0]?.vector?.length || 0;
  const known = manifest.tables[space.table]?.dimensions;
  if (known && dims && known !== dims)
    throw new Error(`Embedding dimension mismatch for ${space.model}: the index has ${known}, the model returned ${dims}. Re-index the documents.`);
  const names = await connection.tableNames();
  if (names.includes(space.table)) await (await connection.openTable(space.table)).add(rows);
  else await connection.createTable(space.table, rows);
  if (!manifest.tables[space.table] || !known || status) {
    const next = await updateManifest(userId, space.table, {
      model: space.model,
      signature: space.signature,
      prefixes: space.prefixes,
      dimensions: known || dims,
      ...(status ? { status } : manifest.tables[space.table]?.status ? {} : { status: 'ready' }),
    });
    manifest.tables = next.tables;
  }
}

export async function indexChunks(
  { documentId, filename, chunks, chunkIndexes },
  userId,
  { signal, useCache = false } = {},
) {
  if (!chunks.length) return 0;
  if (!isValidUuid(documentId) || !isValidUuid(userId))
    throw new Error('Invalid document indexing identity.');
  const connection = await db(userId);
  const spaces = await resolveSpaces(userId, connection);
  const vectors = await embedInSpace(spaces.active, chunks, { signal, useCache });
  const rowsFor = (vecs) =>
    chunks.map((text, index) => ({
      id: randomUUID(),
      documentId,
      filename,
      // A sampled subset keeps each chunk's real position in the document.
      chunkIndex: chunkIndexes?.[index] ?? index,
      text,
      vector: vecs[index],
    }));
  const rows = rowsFor(vectors);
  // While the previous table is still the one searched, the new file goes there too (in its own space).
  let fallbackRows = null;
  if (spaces.migrationPending && spaces.fallback)
    try {
      fallbackRows = rowsFor(await embedInSpace(spaces.fallback, chunks, { signal, useCache }));
    } catch (error) {
      if (signal?.aborted) throw error;
      console.warn(`[vector] ${spaces.fallback.model} unavailable; ${filename} is searchable once re-indexing completes: ${error.message}`);
    }

  await writeForUser(userId, async () => {
    signal?.throwIfAborted();
    const manifest = await readManifest(userId);
    await addRows(userId, connection, spaces.active, rows, manifest, spaces.migrationPending && !manifest.tables[spaces.active.table] ? { status: 'building' } : {});
    if (fallbackRows) await addRows(userId, connection, spaces.fallback, fallbackRows, manifest);
    indexedDocsCache.delete(userId);
  });
  if (spaces.migrationPending) scheduleReindex(userId);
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
  const spaces = await resolveSpaces(userId, connection);
  if (spaces.migrationPending) scheduleReindex(userId);
  const space = spaces.read;
  if (!space || !spaces.names.includes(space.table)) return [];
  const useEmbedCache = isFeatureEnabled('hybridRag');
  // The query is embedded in the SAME space as the table it searches.
  const [queryVector] = await embedInSpace(space, [query], { signal, kind: 'query', useCache: useEmbedCache });
  const table = await connection.openTable(space.table);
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
  const { read, names } = await resolveSpaces(userId, connection);
  if (!read || !names.includes(read.table)) {
    indexedDocsCache.set(userId, { at: Date.now(), docs: [] });
    return [];
  }
  const table = await connection.openTable(read.table);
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
    // Every embedding space holds its own copy of the chunks: delete from all of them.
    const tables = (await connection.tableNames()).filter(isChunkTable);
    let deleted = 0;
    for (const name of tables) {
      const table = await connection.openTable(name);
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
      if (!idsToDelete.length) continue;
      await table.delete(`id IN (${idsToDelete.map((id) => `'${id}'`).join(',')})`);
      deleted += idsToDelete.length;
    }
    if (!deleted) return;
    indexedDocsCache.delete(userId);
    console.log(`[vector] Deleted vector chunks for document: ${documentId}`);
  });
}

// ---- re-indexing into the active embedding space ---------------------------------------------------------------
function scheduleReindex(userId) {
  if (!autoReindexEnabled() || migrations.has(userId)) return;
  const run = reindexEmbeddings(userId)
    .catch((error) => console.warn(`[vector] re-indexing into ${embeddingSpace().model} paused: ${error.message}`))
    .finally(() => migrations.delete(userId));
  migrations.set(userId, run);
}

/**
 * Re-embed this user's chunks into the active space from the text stored in the previous table (no re-parsing,
 * chunking, metadata or citations change). Idempotent: documents already in the active table are skipped, so it
 * can be resumed after an interruption; the active table becomes the searched one only once it is complete.
 * @returns {{ status: string, documents: number, chunks: number, model: string }}
 */
export async function reindexEmbeddings(userId, { signal, onProgress } = {}) {
  const connection = await db(userId);
  const spaces = await resolveSpaces(userId, connection);
  const active = spaces.active;
  if (!spaces.migrationPending) return { status: 'up-to-date', documents: 0, chunks: 0, model: active.model };
  const source = await connection.openTable(spaces.fallback.table);
  const rows = await source.query().select(['documentId', 'filename', 'chunkIndex', 'text']).limit(1_000_000).toArray();
  const byDoc = new Map();
  for (const r of rows) {
    if (!isValidUuid(r.documentId)) continue;
    if (!byDoc.has(r.documentId)) byDoc.set(r.documentId, []);
    byDoc.get(r.documentId).push(r);
  }
  const present = async () =>
    spaces.names.includes(active.table) || (await connection.tableNames()).includes(active.table)
      ? new Set((await (await connection.openTable(active.table)).query().select(['documentId']).limit(1_000_000).toArray()).map((r) => r.documentId))
      : new Set();
  const already = await present();
  let documents = 0;
  let chunks = 0;
  console.log(`[vector] re-indexing ${byDoc.size - already.size} document(s) from ${spaces.fallback.model} into ${active.model}`);
  for (const [documentId, docRows] of byDoc) {
    signal?.throwIfAborted();
    if (already.has(documentId)) continue;
    const texts = docRows.map((r) => String(r.text || ''));
    const vectors = await embedInSpace(active, texts, { signal });
    await writeForUser(userId, async () => {
      // Skip a document deleted, or indexed by a new upload, while it was being re-embedded.
      const stillThere = (await source.query().select(['documentId']).limit(1_000_000).toArray()).some((r) => r.documentId === documentId);
      if (!stillThere || (await present()).has(documentId)) return;
      const manifest = await readManifest(userId);
      await addRows(
        userId,
        connection,
        active,
        docRows.map((r, i) => ({ id: randomUUID(), documentId, filename: r.filename, chunkIndex: Number(r.chunkIndex) || 0, text: texts[i], vector: vectors[i] })),
        manifest,
        manifest.tables[active.table] ? {} : { status: 'building' },
      );
    });
    documents += 1;
    chunks += docRows.length;
    onProgress?.({ documents, total: byDoc.size, chunks });
  }
  // Complete: every source document is now in the active space.
  const done = await present();
  const sourceDocs = new Set((await source.query().select(['documentId']).limit(1_000_000).toArray()).map((r) => r.documentId));
  const complete = [...sourceDocs].every((id) => done.has(id));
  if (complete) {
    await writeForUser(userId, async () => {
      if ((await connection.tableNames()).includes(active.table)) await updateManifest(userId, active.table, { status: 'ready', completedAt: new Date().toISOString() });
      indexedDocsCache.delete(userId);
    });
    console.log(`[vector] re-indexing complete: ${active.model} now serves document search (${done.size} documents)`);
  }
  return { status: complete ? 'complete' : 'partial', documents, chunks, model: active.model };
}

/** Per-user embedding index status (for diagnostics): active space, searched space, migration progress. */
export async function embeddingIndexStatus(userId) {
  const connection = await db(userId);
  const { active, activeStatus, read, migrationPending, manifest, names } = await resolveSpaces(userId, connection);
  return {
    activeModel: active.model,
    activeTable: active.table,
    activeStatus,
    searchModel: read?.model || null,
    searchTable: read?.table || null,
    migrationPending,
    migrating: migrations.has(userId),
    tables: names.map((t) => ({ table: t, model: spaceOfTable(t, manifest)?.model || null, status: tableStatus(t, manifest, names), dimensions: manifest.tables[t]?.dimensions || null })),
    sameModelAsLegacy: sameEmbeddingModel(active.model, legacySpace().model),
  };
}
