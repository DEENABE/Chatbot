// SQLite side of document Q&A:
//   doc_tables / doc_rows (+ doc_rows_fts)  — every spreadsheet row, with columns
//   doc_chunks (+ doc_chunks_fts)           — every text chunk, for keyword search
// LanceDB still holds the embeddings; this adds exact keyword lookup (names,
// IDs, emails) that vector search is bad at, and full-table access for the
// query planner.
import { randomUUID } from 'node:crypto';
import { getDb } from '../db/connection.js';
import { rowToText } from './tableParser.js';
import { extractDocumentGraph } from './surfsenseGraph.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS doc_tables (
  id TEXT PRIMARY KEY,
  documentId TEXT NOT NULL,
  userId TEXT NOT NULL,
  filename TEXT NOT NULL,
  sheet TEXT NOT NULL,
  columns TEXT NOT NULL,
  rowCount INTEGER NOT NULL,
  createdAt TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_doc_tables_user ON doc_tables(userId);
CREATE INDEX IF NOT EXISTS idx_doc_tables_doc ON doc_tables(documentId);
CREATE TABLE IF NOT EXISTS doc_rows (
  id INTEGER PRIMARY KEY,
  tableId TEXT NOT NULL,
  documentId TEXT NOT NULL,
  userId TEXT NOT NULL,
  rowIndex INTEGER NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_doc_rows_table ON doc_rows(tableId, rowIndex);
CREATE INDEX IF NOT EXISTS idx_doc_rows_doc ON doc_rows(documentId);
CREATE VIRTUAL TABLE IF NOT EXISTS doc_rows_fts USING fts5(
  text, tokenize = 'unicode61 remove_diacritics 0'
);
CREATE TABLE IF NOT EXISTS doc_chunks (
  id INTEGER PRIMARY KEY,
  documentId TEXT NOT NULL,
  userId TEXT NOT NULL,
  filename TEXT NOT NULL,
  chunkIndex INTEGER NOT NULL,
  text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_doc_chunks_doc ON doc_chunks(documentId, chunkIndex);
CREATE INDEX IF NOT EXISTS idx_doc_chunks_user ON doc_chunks(userId);
CREATE VIRTUAL TABLE IF NOT EXISTS doc_chunks_fts USING fts5(
  text, tokenize = 'unicode61 remove_diacritics 0'
);
CREATE TABLE IF NOT EXISTS doc_entities (
  id INTEGER PRIMARY KEY,
  documentId TEXT NOT NULL,
  userId TEXT NOT NULL,
  filename TEXT NOT NULL,
  name TEXT NOT NULL,
  normalized TEXT NOT NULL,
  type TEXT NOT NULL,
  chunkIndex INTEGER NOT NULL,
  mentions INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_doc_entities_doc ON doc_entities(documentId);
CREATE INDEX IF NOT EXISTS idx_doc_entities_user_norm ON doc_entities(userId, normalized);
CREATE TABLE IF NOT EXISTS doc_relations (
  id INTEGER PRIMARY KEY,
  documentId TEXT NOT NULL,
  userId TEXT NOT NULL,
  filename TEXT NOT NULL,
  source TEXT NOT NULL,
  sourceNorm TEXT NOT NULL,
  relation TEXT NOT NULL,
  target TEXT NOT NULL,
  targetNorm TEXT NOT NULL,
  chunkIndex INTEGER NOT NULL,
  evidence TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_doc_relations_doc ON doc_relations(documentId);
CREATE INDEX IF NOT EXISTS idx_doc_relations_user_src ON doc_relations(userId, sourceNorm);
CREATE INDEX IF NOT EXISTS idx_doc_relations_user_tgt ON doc_relations(userId, targetNorm);
CREATE TABLE IF NOT EXISTS doc_parent_chunks (
  id TEXT PRIMARY KEY,
  documentId TEXT NOT NULL,
  versionId TEXT,
  userId TEXT NOT NULL,
  chunkIndex INTEGER NOT NULL,
  pageNumber INTEGER,
  sectionHierarchy TEXT,
  tokenCount INTEGER NOT NULL DEFAULT 0,
  text TEXT NOT NULL,
  metadataJson TEXT
);
CREATE INDEX IF NOT EXISTS idx_doc_parent_chunks_doc ON doc_parent_chunks(documentId, chunkIndex);
CREATE INDEX IF NOT EXISTS idx_doc_parent_chunks_user ON doc_parent_chunks(userId, documentId);
CREATE TRIGGER IF NOT EXISTS trg_doc_chunks_after_delete AFTER DELETE ON doc_chunks BEGIN
  DELETE FROM doc_chunks_fts WHERE rowid = old.id;
END;
`;

function ensurePhase2ChunkSchema(d) {
  const existing = new Set(d.prepare('PRAGMA table_info(doc_chunks)').all().map((c) => c.name));
  const additions = [
    ['chunkId', 'TEXT'],
    ['versionId', 'TEXT'],
    ['parentChunkId', 'TEXT'],
    ['chunkType', "TEXT DEFAULT 'text'"],
    ['chunkStrategy', "TEXT DEFAULT 'recursive'"],
    ['elementId', 'TEXT'],
    ['pageNumber', 'INTEGER'],
    ['sectionHierarchy', 'TEXT'],
    ['tokenCount', 'INTEGER DEFAULT 0'],
  ];
  for (const [col, decl] of additions) {
    if (!existing.has(col)) d.exec(`ALTER TABLE doc_chunks ADD COLUMN ${col} ${decl}`);
  }
  d.exec('CREATE INDEX IF NOT EXISTS idx_doc_chunks_parent ON doc_chunks(parentChunkId)');
  d.exec('CREATE INDEX IF NOT EXISTS idx_doc_chunks_page ON doc_chunks(documentId, pageNumber)');
}

let database = null;
/** Tests can inject an in-memory better-sqlite3 database. */
export function setStructuredDb(customDb) {
  database = customDb;
  database.exec(SCHEMA);
  ensurePhase2ChunkSchema(database);
}
function db() {
  if (!database) setStructuredDb(getDb());
  return database;
}

// Question words (English + Tamil/Tanglish) that never identify a row.
const STOP_WORDS = new Set(
  `a an the is are was were be been am of in on at to for from by with and or not no
  what who whom whose where when which why how many much does do did done give me show
  tell list all any some details detail info information about person people please can
  could would you your i my mine his her hers their them he she they it its this that these
  those there here have has had get got find search data record records row rows sheet sheets
  excel file files document documents tell me us our we let lets also just only than then
  enna ena yenna enga engae engu irukaru irukkaru irukar iruka irukka irukanga irukkanga
  epa eppa eppo eppadi epdi vandharu vandhaaru vanthaaru vandhar vandhanga vanthanga entha
  endha yaaru yaru yar oda ooda la le ku kku kitta pathi patthi sollu sollunga kaattu kattu
  kudu kodu venum vendum iruku irukku ellam ellaam avar avaru avanga ivar ivaru naa na nu um
  oru panni pannu pannunga panunga ah aa pa da ethana ethanai evlo evalo evvalavu mothama
  motham mottham per peru name naame panaru pannaru panna pannanga panranga panraru join
  joined joining company companies work working works irundhu iruntha vandha vanthu
  vandhu sonna current currently now today please pls`
    .split(/\s+/)
    .filter(Boolean),
);

export function keywordTokens(text) {
  const tokens = String(text || '')
    .toLowerCase()
    .match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}._@-]*/gu);
  if (!tokens) return [];
  const unique = [];
  for (const raw of tokens) {
    const token = raw.replace(/[._@-]+$/, '');
    if (token.length < 2 || STOP_WORDS.has(token)) continue;
    if (!unique.includes(token)) unique.push(token);
    if (unique.length >= 12) break;
  }
  return unique;
}

export function buildFtsQuery(text) {
  const tokens = keywordTokens(text);
  if (!tokens.length) return null;
  return tokens.map((t) => `"${t.replace(/"/g, '""')}"*`).join(' OR ');
}

/** Optimal-string-alignment edit distance, stopping early once it exceeds `max`. */
export function boundedEditDistance(a, b, max = 2) {
  if (a === b) return 0;
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > max) return max + 1;
  let prev2 = null;
  let prev = Array.from({ length: lb + 1 }, (_, j) => j);
  for (let i = 1; i <= la; i++) {
    const curr = new Array(lb + 1).fill(max + 1);
    curr[0] = i;
    const from = Math.max(1, i - max);
    const to = Math.min(lb, i + max);
    let rowMin = curr[0];
    for (let j = from; j <= to; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let best = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        best = Math.min(best, prev2[j - 2] + 1);
      }
      curr[j] = best;
      if (best < rowMin) rowMin = best;
    }
    if (rowMin > max) return max + 1;
    prev2 = prev;
    prev = curr;
  }
  return prev[lb];
}

/**
 * Typo-tolerant match for longer words/proper nouns (e.g. "deenthayalan" / "deenthayala" → "deenathayalan").
 * Short words (< 6 chars) never fuzzy-match so unrelated common words do not collide.
 */
export function fuzzyTokenMatch(queryToken, candidateWord) {
  const a = String(queryToken || '').toLowerCase();
  const b = String(candidateWord || '').toLowerCase();
  if (!a || !b || a.length < 6 || b.length < 5) return false;
  if (a[0] !== b[0]) return false;
  const maxDist = Math.max(a.length, b.length) >= 9 ? 2 : 1;
  if (Math.abs(a.length - b.length) > maxDist) return false;
  return boundedEditDistance(a, b, maxDist) <= maxDist;
}

function fuzzyResolveTokens(tokens, userId, documentIds, kind = 'chunks') {
  const longTokens = tokens.filter((t) => t.length >= 6 && /^[\p{L}\p{N}]+$/u.test(t));
  if (!longTokens.length) return [];
  const d = db();
  const resolved = new Set();
  const matchedInputs = new Set();
  const scope = scopeSql(documentIds);

  // 1) Fast scan of extracted entities sharing the same starting character.
  try {
    const firstChars = [...new Set(longTokens.map((t) => t[0]))];
    const likeClauses = firstChars.map(() => 'normalized LIKE ?').join(' OR ');
    const likeValues = firstChars.map((c) => `${c}%`);
    const entityRows = d
      .prepare(
        `SELECT DISTINCT normalized FROM doc_entities
         WHERE userId = ?${scope.sql} AND (${likeClauses}) LIMIT 500`,
      )
      .all(userId, ...scope.values, ...likeValues);
    for (const row of entityRows) {
      const words = String(row.normalized || '').match(/[\p{L}\p{N}]+/gu) || [];
      for (const t of longTokens) {
        for (const w of words) {
          if (w !== t && fuzzyTokenMatch(t, w)) {
            resolved.add(w);
            matchedInputs.add(t);
          }
        }
      }
    }
  } catch {
    // Table may be empty in unit tests; fall through to FTS prefix scan.
  }

  // 2) Bounded 3-char FTS5 prefix scan for any remaining unmatched long tokens (handles rows/non-entities).
  const remaining = longTokens.filter((t) => !matchedInputs.has(t));
  if (remaining.length) {
    const prefixQuery = [...new Set(remaining.map((t) => `"${t.slice(0, 3).replace(/"/g, '""')}"*`))].join(
      ' OR ',
    );
    try {
      const alias = kind === 'rows' ? 'r.' : 'c.';
      const ftsScope = scopeSql(documentIds, alias);
      const texts =
        kind === 'rows'
          ? d
              .prepare(
                `SELECT r.data AS text FROM doc_rows_fts
                 JOIN doc_rows r ON r.id = doc_rows_fts.rowid
                 WHERE doc_rows_fts MATCH ? AND r.userId = ?${ftsScope.sql} LIMIT 40`,
              )
              .all(prefixQuery, userId, ...ftsScope.values)
              .map((r) => r.text)
          : d
              .prepare(
                `SELECT c.text AS text FROM doc_chunks_fts
                 JOIN doc_chunks c ON c.id = doc_chunks_fts.rowid
                 WHERE doc_chunks_fts MATCH ? AND c.userId = ?${ftsScope.sql} LIMIT 40`,
              )
              .all(prefixQuery, userId, ...ftsScope.values)
              .map((r) => r.text);
      for (const text of texts) {
        const words = String(text || '')
          .toLowerCase()
          .match(/[\p{L}\p{N}]{5,}/gu);
        if (!words) continue;
        for (const t of remaining) {
          for (const w of words) {
            if (w !== t && fuzzyTokenMatch(t, w)) resolved.add(w);
          }
        }
      }
    } catch {
      // Ignore malformed FTS fallback probes.
    }
  }

  return [...resolved].slice(0, 8);
}

export function saveDocumentStructure({
  documentId,
  versionId = null,
  userId,
  filename,
  tables = [],
  chunks = [],
  chunkRecords = null,
  parentChunks = [],
}) {
  const d = db();
  const normalizedRecords = Array.isArray(chunkRecords) && chunkRecords.length
    ? chunkRecords
    : chunks.map((item, idx) =>
        typeof item === 'string'
          ? { chunkIndex: idx, text: item }
          : { chunkIndex: item.chunkIndex ?? idx, ...item },
      );
  const plainChunks = normalizedRecords.map((r) => String(r.text || ''));

  const insertTable = d.prepare(
    `INSERT INTO doc_tables (id, documentId, userId, filename, sheet, columns, rowCount)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertRow = d.prepare(
    `INSERT INTO doc_rows (tableId, documentId, userId, rowIndex, data) VALUES (?, ?, ?, ?, ?)`,
  );
  const insertRowFts = d.prepare(`INSERT INTO doc_rows_fts (rowid, text) VALUES (?, ?)`);
  const insertParentChunk = d.prepare(
    `INSERT OR REPLACE INTO doc_parent_chunks
       (id, documentId, versionId, userId, chunkIndex, pageNumber, sectionHierarchy, tokenCount, text, metadataJson)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertChunk = d.prepare(
    `INSERT INTO doc_chunks
       (documentId, userId, filename, chunkIndex, text, chunkId, versionId, parentChunkId, chunkType, chunkStrategy, elementId, pageNumber, sectionHierarchy, tokenCount)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertChunkFts = d.prepare(`INSERT INTO doc_chunks_fts (rowid, text) VALUES (?, ?)`);
  const insertEntity = d.prepare(
    `INSERT INTO doc_entities (documentId, userId, filename, name, normalized, type, chunkIndex, mentions)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertRelation = d.prepare(
    `INSERT INTO doc_relations (documentId, userId, filename, source, sourceNorm, relation, target, targetNorm, chunkIndex, evidence)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  const graph = extractDocumentGraph({ documentId, filename, chunks: plainChunks, tables });
  let rowTotal = 0;
  d.transaction(() => {
    for (const table of tables) {
      const tableId = randomUUID();
      insertTable.run(
        tableId,
        documentId,
        userId,
        filename,
        table.name,
        JSON.stringify(table.columns),
        table.rows.length,
      );
      table.rows.forEach((row, index) => {
        const { lastInsertRowid } = insertRow.run(
          tableId,
          documentId,
          userId,
          index,
          JSON.stringify(row),
        );
        insertRowFts.run(lastInsertRowid, `${table.name} ${row.join(' ')}`);
      });
      rowTotal += table.rows.length;
    }
    for (const [idx, parent] of (parentChunks || []).entries()) {
      const parentId = parent.chunkId || `${documentId}:p:${idx}`;
      insertParentChunk.run(
        parentId,
        documentId,
        parent.versionId ?? versionId,
        userId,
        parent.chunkIndex ?? idx,
        parent.pageNumber ?? null,
        JSON.stringify(parent.sectionHierarchy || []),
        parent.tokenCount ?? 0,
        parent.text || '',
        parent.sourceMetadata ? JSON.stringify(parent.sourceMetadata) : null,
      );
    }
    normalizedRecords.forEach((rec, index) => {
      const chunkTextVal = String(rec.text || '');
      const { lastInsertRowid } = insertChunk.run(
        documentId,
        userId,
        filename,
        rec.chunkIndex ?? index,
        chunkTextVal,
        rec.chunkId ?? null,
        rec.versionId ?? versionId,
        rec.parentChunkId ?? null,
        rec.chunkType ?? 'text',
        rec.chunkStrategy ?? 'recursive',
        rec.elementId ?? null,
        rec.pageNumber ?? null,
        rec.sectionHierarchy ? JSON.stringify(rec.sectionHierarchy) : null,
        rec.tokenCount ?? 0,
      );
      insertChunkFts.run(lastInsertRowid, chunkTextVal);
    });
    for (const ent of graph.entities) {
      insertEntity.run(
        documentId,
        userId,
        filename,
        ent.name,
        ent.normalized,
        ent.type,
        ent.chunkIndex,
        ent.mentions,
      );
    }
    for (const rel of graph.relations) {
      insertRelation.run(
        documentId,
        userId,
        filename,
        rel.source,
        rel.sourceNorm,
        rel.relation,
        rel.target,
        rel.targetNorm,
        rel.chunkIndex,
        rel.evidence,
      );
    }
  })();
  return {
    tables: tables.length,
    rows: rowTotal,
    entities: graph.entities.length,
    relations: graph.relations.length,
  };
}

/**
 * Every derived table keyed by documentId. These have no foreign key to `documents`, so
 * nothing cascades: a delete path that skips them leaves orphan rows (DOC-04).
 * The FTS indexes are cleared through their base table's ids, before the base rows go.
 */
const STRUCTURE_TABLES = [
  ['doc_rows_fts', 'doc_rows'],
  ['doc_rows'],
  ['doc_tables'],
  ['doc_chunks_fts', 'doc_chunks'],
  ['doc_chunks'],
  ['doc_parent_chunks'],
  ['doc_entities'],
  ['doc_relations'],
];

/** Deletes the structure rows matching one fixed WHERE clause, in one transaction. */
function deleteStructureWhere(where, params) {
  const d = db();
  const removed = {};
  d.transaction(() => {
    for (const [table, base] of STRUCTURE_TABLES) {
      const sql = base
        ? `DELETE FROM ${table} WHERE rowid IN (SELECT id FROM ${base} WHERE ${where})`
        : `DELETE FROM ${table} WHERE ${where}`;
      removed[table] = d.prepare(sql).run(...params).changes;
    }
  })();
  return removed;
}

export function deleteDocumentStructure(documentId, userId) {
  return deleteStructureWhere('documentId = ? AND userId = ?', [documentId, userId]);
}

/** Account deletion: every structure row the user owns, whichever document it belonged to. */
export function deleteUserDocumentStructure(userId) {
  return deleteStructureWhere('userId = ?', [userId]);
}

/**
 * Removes structure rows whose document no longer exists: rows left by account deletion before
 * it cleaned them up, or by a crash between saving the structure and registering the document.
 * Startup only: during ingestion a new document's rows exist briefly before its `documents` row.
 */
const BASE_STRUCTURE_TABLES = [
  'doc_rows',
  'doc_tables',
  'doc_chunks',
  'doc_parent_chunks',
  'doc_entities',
  'doc_relations',
];

export function pruneOrphanDocumentStructure() {
  const d = db();
  const hasDocuments = d
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'documents'")
    .get();
  if (!hasDocuments) return {};
  const orphanIds = new Set();
  for (const table of BASE_STRUCTURE_TABLES) {
    for (const row of d
      .prepare(
        `SELECT DISTINCT documentId FROM ${table} WHERE documentId NOT IN (SELECT id FROM documents)`,
      )
      .all()) {
      if (row.documentId) orphanIds.add(row.documentId);
    }
  }
  if (!orphanIds.size) return {};
  const removed = {};
  const ids = [...orphanIds];
  for (let i = 0; i < ids.length; i += 500) {
    const batch = ids.slice(i, i + 500);
    const placeholders = batch.map(() => '?').join(',');
    const part = deleteStructureWhere(`documentId IN (${placeholders})`, batch);
    for (const [k, v] of Object.entries(part)) removed[k] = (removed[k] || 0) + v;
  }
  return removed;
}

function parseTable(row) {
  return { ...row, columns: JSON.parse(row.columns) };
}

function scopeSql(documentIds, alias = '') {
  if (!Array.isArray(documentIds)) return { sql: '', values: [] };
  if (!documentIds.length) return { sql: ' AND 0', values: [] };
  return {
    sql: ` AND ${alias}documentId IN (${documentIds.map(() => '?').join(',')})`,
    values: documentIds,
  };
}

export function listTables(userId, documentIds) {
  const scope = scopeSql(documentIds);
  return db()
    .prepare(`SELECT * FROM doc_tables WHERE userId = ?${scope.sql} ORDER BY createdAt DESC`)
    .all(userId, ...scope.values)
    .map(parseTable);
}

export function getTableRows(tableId, userId) {
  return db()
    .prepare(`SELECT data FROM doc_rows WHERE tableId = ? AND userId = ? ORDER BY rowIndex`)
    .all(tableId, userId)
    .map((r) => JSON.parse(r.data));
}

/** Per-document {tables, rows} for the knowledge-base list. */
export function documentStructureStats(userId) {
  const stats = new Map();
  for (const row of db()
    .prepare(
      `SELECT documentId, COUNT(*) AS tables, SUM(rowCount) AS rows FROM doc_tables WHERE userId = ? GROUP BY documentId`,
    )
    .all(userId))
    stats.set(row.documentId, { tables: row.tables, rows: row.rows });
  return stats;
}

/** Keyword (BM25) search over every spreadsheet / docx-table row. */
export function searchRows(query, userId, limit = 20, documentIds) {
  const tokens = keywordTokens(query);
  const match = buildFtsQuery(query);
  if (!match) return [];
  const run = (ftsMatch) => {
    const scope = scopeSql(documentIds, 'r.');
    return db()
      .prepare(
        `SELECT r.tableId, r.documentId, r.rowIndex, r.data, t.filename, t.sheet, t.columns, t.rowCount,
                bm25(doc_rows_fts) AS score
         FROM doc_rows_fts JOIN doc_rows r ON r.id = doc_rows_fts.rowid
         JOIN doc_tables t ON t.id = r.tableId
         WHERE doc_rows_fts MATCH ? AND r.userId = ?${scope.sql}
         ORDER BY score LIMIT ?`,
      )
      .all(ftsMatch, userId, ...scope.values, limit)
      .map((row) => ({
        ...row,
        data: JSON.parse(row.data),
        columns: JSON.parse(row.columns),
      }));
  };
  try {
    const exact = run(match);
    const missing = tokens.filter(
      (t) =>
        t.length >= 6 &&
        !exact.some((r) => `${r.sheet} ${r.data.join(' ')}`.toLowerCase().includes(t)),
    );
    if (!missing.length) return exact;
    const fuzzyTerms = fuzzyResolveTokens(missing, userId, documentIds, 'rows');
    if (!fuzzyTerms.length) return exact;
    const fuzzyHits = run(fuzzyTerms.map((t) => `"${t.replace(/"/g, '""')}"*`).join(' OR '));
    const seen = new Set(exact.map((r) => `${r.tableId}:${r.rowIndex}`));
    const merged = [...exact];
    for (const h of fuzzyHits) {
      const key = `${h.tableId}:${h.rowIndex}`;
      if (!seen.has(key)) {
        seen.add(key);
        merged.push(h);
      }
    }
    return merged.slice(0, limit);
  } catch (error) {
    console.error('[docqa] row search failed:', error.message);
    return [];
  }
}

/** Keyword (BM25) search over text chunks of every document. */
export function searchTextChunks(query, userId, limit = 8, documentIds) {
  const tokens = keywordTokens(query);
  const match = buildFtsQuery(query);
  if (!match) return [];
  const run = (ftsMatch) => {
    const scope = scopeSql(documentIds, 'c.');
    return db()
      .prepare(
        `SELECT c.documentId, c.filename, c.chunkIndex, c.text, c.chunkId, c.versionId,
                c.parentChunkId, c.chunkType, c.chunkStrategy, c.elementId, c.pageNumber,
                c.sectionHierarchy, c.tokenCount, bm25(doc_chunks_fts) AS score
         FROM doc_chunks_fts JOIN doc_chunks c ON c.id = doc_chunks_fts.rowid
         WHERE doc_chunks_fts MATCH ? AND c.userId = ?${scope.sql}
         ORDER BY score LIMIT ?`,
      )
      .all(ftsMatch, userId, ...scope.values, limit)
      .map((row) => ({
        ...row,
        sectionHierarchy: row.sectionHierarchy ? JSON.parse(row.sectionHierarchy) : [],
      }));
  };
  try {
    const exact = run(match);
    const missing = tokens.filter(
      (t) => t.length >= 6 && !exact.some((c) => String(c.text || '').toLowerCase().includes(t)),
    );
    if (!missing.length) return exact;
    const fuzzyTerms = fuzzyResolveTokens(missing, userId, documentIds, 'chunks');
    if (!fuzzyTerms.length) return exact;
    const fuzzyHits = run(fuzzyTerms.map((t) => `"${t.replace(/"/g, '""')}"*`).join(' OR '));
    const seen = new Set(exact.map((c) => `${c.documentId}:${c.chunkIndex}`));
    const merged = [...exact];
    for (const h of fuzzyHits) {
      const key = `${h.documentId}:${h.chunkIndex}`;
      if (!seen.has(key)) {
        seen.add(key);
        merged.push(h);
      }
    }
    return merged.slice(0, limit);
  } catch (error) {
    console.error('[docqa] chunk search failed:', error.message);
    return [];
  }
}

/** Bounded evidence for generic summaries when embeddings are unavailable. */
export function getDocumentChunks(documentIds, userId, limit = 6) {
  if (!documentIds?.length) return [];
  const hits = [];
  const perDocument = Math.max(1, Math.floor(limit / documentIds.length));
  for (const id of documentIds.slice(0, limit)) {
    const count = db()
      .prepare('SELECT COUNT(*) AS n FROM doc_chunks WHERE documentId=? AND userId=?')
      .get(id, userId).n;
    for (let i = 0; i < Math.min(perDocument, count); i++) {
      const offset = Math.floor((i * count) / perDocument);
      const chunk = db()
        .prepare(
          `SELECT documentId, filename, chunkIndex, text, chunkId, versionId,
                  parentChunkId, chunkType, chunkStrategy, elementId, pageNumber,
                  sectionHierarchy, tokenCount
             FROM doc_chunks WHERE documentId=? AND userId=? ORDER BY chunkIndex LIMIT 1 OFFSET ?`,
        )
        .get(id, userId, offset);
      if (chunk) {
        hits.push({
          ...chunk,
          sectionHierarchy: chunk.sectionHierarchy ? JSON.parse(chunk.sectionHierarchy) : [],
        });
      }
    }
  }
  return hits;
}

/** Batch lookup of Parent Chunks for two-tier Parent-Child context expansion. */
export function getParentChunksByIds(parentIds, userId) {
  const unique = [...new Set((parentIds || []).filter(Boolean))];
  if (!unique.length) return new Map();
  const placeholders = unique.map(() => '?').join(',');
  const rows = db()
    .prepare(
      `SELECT id AS parentChunkId, documentId, versionId, chunkIndex, pageNumber, sectionHierarchy, tokenCount, text
         FROM doc_parent_chunks
        WHERE userId = ? AND id IN (${placeholders})`,
    )
    .all(userId, ...unique);
  const map = new Map();
  for (const r of rows) {
    map.set(r.parentChunkId, {
      ...r,
      sectionHierarchy: r.sectionHierarchy ? JSON.parse(r.sectionHierarchy) : [],
    });
  }
  return map;
}

/** Enrich retrieval hits (from FTS5 or LanceDB) with parent context and SQLite chunk metadata. */
export function enrichHitsWithParents(hits, userId) {
  if (!Array.isArray(hits) || !hits.length) return [];
  const d = db();
  const findChunkMeta = d.prepare(
    `SELECT chunkId, versionId, parentChunkId, chunkType, chunkStrategy, elementId, pageNumber, sectionHierarchy, tokenCount
       FROM doc_chunks WHERE userId = ? AND documentId = ? AND chunkIndex = ? LIMIT 1`,
  );

  const enriched = hits.map((hit) => {
    if (hit.parentChunkId || hit.pageNumber != null || hit.documentId == null || hit.chunkIndex == null) {
      return hit;
    }
    const meta = findChunkMeta.get(userId, hit.documentId, hit.chunkIndex);
    if (!meta) return hit;
    return {
      ...hit,
      chunkId: hit.chunkId || meta.chunkId,
      versionId: hit.versionId || meta.versionId,
      parentChunkId: hit.parentChunkId || meta.parentChunkId,
      chunkType: hit.chunkType || meta.chunkType,
      chunkStrategy: hit.chunkStrategy || meta.chunkStrategy,
      elementId: hit.elementId || meta.elementId,
      pageNumber: hit.pageNumber ?? meta.pageNumber,
      sectionHierarchy: meta.sectionHierarchy ? JSON.parse(meta.sectionHierarchy) : [],
      tokenCount: hit.tokenCount ?? meta.tokenCount,
    };
  });

  const parentMap = getParentChunksByIds(
    enriched.map((h) => h.parentChunkId),
    userId,
  );
  return enriched.map((h) => {
    const parent = h.parentChunkId ? parentMap.get(h.parentChunkId) : null;
    if (!parent) return h;
    return {
      ...h,
      parentText: parent.text,
      parentSectionHierarchy: parent.sectionHierarchy,
      pageNumber: h.pageNumber ?? parent.pageNumber,
    };
  });
}

/** Paginated chunk inspection for GET /api/documents/:id/chunks. */
export function getDocumentChunksPaginated(documentId, userId, opts = {}) {
  const limit = Math.min(Math.max(Number(opts.limit) || 50, 1), 500);
  const offset = Math.max(Number(opts.offset) || 0, 0);
  const clauses = ['documentId = ?', 'userId = ?'];
  const params = [documentId, userId];
  if (opts.pageNumber != null) {
    clauses.push('pageNumber = ?');
    params.push(Number(opts.pageNumber));
  }
  if (opts.strategy) {
    clauses.push('chunkStrategy = ?');
    params.push(String(opts.strategy));
  }
  const where = clauses.join(' AND ');
  const d = db();
  const total = d.prepare(`SELECT COUNT(*) AS n FROM doc_chunks WHERE ${where}`).get(...params).n;
  const rows = d
    .prepare(
      `SELECT id, chunkId, documentId, versionId, chunkIndex, parentChunkId, chunkType,
              chunkStrategy, elementId, pageNumber, sectionHierarchy, tokenCount, text
         FROM doc_chunks WHERE ${where}
         ORDER BY chunkIndex ASC LIMIT ? OFFSET ?`,
    )
    .all(...params, limit, offset);
  return {
    items: rows.map((r) => ({
      ...r,
      sectionHierarchy: r.sectionHierarchy ? JSON.parse(r.sectionHierarchy) : [],
    })),
    total,
    limit,
    offset,
    hasMore: offset + rows.length < total,
  };
}

/** Every chunk of one document in order (file agent: summaries, conversion, extraction). */
export function getAllDocumentChunks(documentId, userId, limit = 2000) {
  return db()
    .prepare(
      'SELECT text FROM doc_chunks WHERE documentId=? AND userId=? ORDER BY chunkIndex LIMIT ?',
    )
    .all(documentId, userId, limit)
    .map((row) => row.text);
}

/**
 * SurfSense Knowledge Graph lookup: searches `doc_entities` and `doc_relations`
 * for entities and relational triples matching the query tokens.
 */
export function searchKnowledgeGraph(query, userId, limit = 10, documentIds) {
  const tokens = keywordTokens(query);
  if (!tokens.length) return { entities: [], relations: [] };
  try {
    const scope = scopeSql(documentIds);
    const likeClauses = tokens.slice(0, 6).map(() => '(normalized LIKE ?)');
    const likeValues = tokens.slice(0, 6).map((t) => `%${t}%`);
    const entities = db()
      .prepare(
        `SELECT documentId, filename, name, type, chunkIndex, mentions
         FROM doc_entities
         WHERE userId = ?${scope.sql} AND (${likeClauses.join(' OR ')})
         ORDER BY mentions DESC LIMIT ?`,
      )
      .all(userId, ...scope.values, ...likeValues, limit);

    const relClauses = tokens
      .slice(0, 6)
      .map(() => '(sourceNorm LIKE ? OR targetNorm LIKE ?)');
    const relValues = tokens.slice(0, 6).flatMap((t) => [`%${t}%`, `%${t}%`]);
    const relations = db()
      .prepare(
        `SELECT documentId, filename, source, relation, target, chunkIndex, evidence
         FROM doc_relations
         WHERE userId = ?${scope.sql} AND (${relClauses.join(' OR ')})
         LIMIT ?`,
      )
      .all(userId, ...scope.values, ...relValues, limit);

    return { entities, relations };
  } catch (error) {
    console.error('[docqa] knowledge graph search failed:', error.message);
    return { entities: [], relations: [] };
  }
}

/** Returns the extracted Knowledge Graph (`entities` + `relations`) for one document. */
export function getDocumentGraph(documentId, userId, { limit = 200 } = {}) {
  const d = db();
  const entities = d
    .prepare(
      `SELECT name, type, chunkIndex, mentions
       FROM doc_entities WHERE documentId = ? AND userId = ?
       ORDER BY mentions DESC, id ASC LIMIT ?`,
    )
    .all(documentId, userId, limit);
  const relations = d
    .prepare(
      `SELECT source, relation, target, chunkIndex, evidence
       FROM doc_relations WHERE documentId = ? AND userId = ?
       ORDER BY id ASC LIMIT ?`,
    )
    .all(documentId, userId, limit);
  return { entities, relations };
}

export { rowToText };
