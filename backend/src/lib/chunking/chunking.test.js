import '../../../test/helpers/isolatedAppData.mjs'; // first: keeps this test out of the real database
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

import {
  CHUNKING_STRATEGIES,
  DEFAULT_CHUNK_TOKENS,
  DEFAULT_OVERLAP_TOKENS,
  chunkDocument,
  estimateTokens,
} from './index.js';
import {
  deleteDocumentStructure,
  enrichHitsWithParents,
  getDocumentChunksPaginated,
  getParentChunksByIds,
  saveDocumentStructure,
  searchTextChunks,
  setStructuredDb,
} from '../../docqa/structuredStore.js';
import { getDb } from '../../db/connection.js';
import { indexDocumentFiles } from '../../services/documentIngestionService.js';

function makeWords(word, count) {
  return Array.from({ length: count }, (_, i) => `${word}${i}`).join(' ');
}

test('defaults match 600 tokens / 100 overlap and invalid strategy throws', () => {
  assert.equal(DEFAULT_CHUNK_TOKENS, 600);
  assert.equal(DEFAULT_OVERLAP_TOKENS, 100);
  assert.throws(
    () => chunkDocument('hello world', { strategy: 'nonexistent-mode' }),
    /Unsupported chunking strategy/,
  );
});

test('fixed & sliding-window split oversized text with overlap', () => {
  const longText = makeWords('alpha', 500);
  const fixed = chunkDocument(longText, {
    strategy: CHUNKING_STRATEGIES.FIXED,
    chunkSize: 150,
    chunkOverlap: 30,
  });
  assert.ok(fixed.chunks.length >= 4);
  assert.equal(fixed.strategy, 'fixed');
  // Verify word overlap between chunk 0 tail and chunk 1 head
  const tail0 = fixed.chunks[0].text.split(/\s+/).slice(-5);
  assert.ok(tail0.some((w) => fixed.chunks[1].text.includes(w)));

  const sliding = chunkDocument(longText, {
    strategy: CHUNKING_STRATEGIES.SLIDING_WINDOW,
    chunkSize: 150,
    chunkOverlap: 40,
  });
  assert.equal(sliding.strategy, 'sliding-window');
  assert.ok(sliding.chunks.length >= fixed.chunks.length);
  assert.equal(sliding.chunks[0].chunkType, 'sliding');
});

test('recursive & semantic strategies group coherent blocks and separate topic shifts', () => {
  const para1 = `Kubernetes clusters orchestrate containers using pods, deployments, services, and ingress controllers across worker nodes. ` +
    `Horizontal pod autoscaling monitors CPU utilization and custom metrics in real time.`;
  const para2 = `Employee annual leave accrues at 1.5 days per month and casual leave covers up to 12 days per calendar year. ` +
    `Employees must submit leave applications through the internal HR portal prior to absence.`;
  const para3 = `Fiscal quarterly balance sheets reconcile ledger entries, deferred revenue schedules, and audit compliance controls.`;

  const recursive = chunkDocument([para1, para2, para3].join('\n\n'), {
    strategy: CHUNKING_STRATEGIES.RECURSIVE,
    chunkSize: 90,
    chunkOverlap: 10,
  });
  assert.equal(recursive.strategy, 'recursive');
  assert.ok(recursive.chunks.length >= 2);
  assert.ok(recursive.chunks.every((c) => c.tokenCount <= 115));

  const semantic = chunkDocument([para1, para2, para3].join('\n\n'), {
    strategy: CHUNKING_STRATEGIES.SEMANTIC,
    chunkSize: 150,
    chunkOverlap: 0,
    similarityThreshold: 0.12,
  });
  assert.equal(semantic.strategy, 'semantic');
  // Distinct unrelated topics should split rather than glomming together unless tiny
  assert.ok(semantic.chunks.length >= 2);
  assert.equal(semantic.chunks[0].chunkType, 'semantic');
});

test('structural strategy preserves atomic code, formula, and UnifiedDocument elements', () => {
  const unified = {
    documentId: 'doc-struct-1',
    versionId: 'ver-1',
    elements: [
      { elementId: 'el-h1', type: 'heading', level: 1, pageNumber: 1, text: 'Architecture' },
      { elementId: 'el-p1', type: 'paragraph', pageNumber: 1, text: 'The worker exposes local endpoints.' },
      { elementId: 'el-c1', type: 'code', pageNumber: 1, text: '```python\ndef parse(x):\n    return x\n```' },
      { elementId: 'el-f1', type: 'formula', pageNumber: 2, text: '$$Score = \\sum_{i=1}^n w_i s_i$$' },
    ],
  };

  const res = chunkDocument({ unified }, {
    strategy: CHUNKING_STRATEGIES.STRUCTURAL,
    chunkSize: 200,
    documentId: 'doc-struct-1',
    versionId: 'ver-1',
  });
  assert.equal(res.strategy, 'structural');
  const codeChunk = res.chunks.find((c) => c.chunkType === 'code');
  const formulaChunk = res.chunks.find((c) => c.chunkType === 'formula');
  assert.ok(codeChunk);
  assert.equal(codeChunk.elementId, 'el-c1');
  assert.deepEqual(codeChunk.sectionHierarchy, ['Architecture']);
  assert.ok(formulaChunk);
  assert.equal(formulaChunk.pageNumber, 2);
});

test('heading & table-aware strategies preserve breadcrumbs and repeat headers on large tables', () => {
  const md = [
    '# Handbook',
    '## Leave Policy',
    'Full-time staff receive 18 days annual leave.',
    '## Travel Expense',
    'Meals up to INR 1500 per day are reimbursable.',
  ].join('\n');

  const headed = chunkDocument(md, { strategy: CHUNKING_STRATEGIES.HEADING, chunkSize: 120 });
  assert.equal(headed.strategy, 'heading');
  assert.ok(headed.chunks.some((c) => c.text.includes('[Handbook > Leave Policy]')));
  assert.ok(headed.chunks.some((c) => c.sectionHierarchy.includes('Travel Expense')));

  // Oversized table splits across multiple chunks, each repeating column headers
  const rows = Array.from({ length: 40 }, (_, i) => [
    `Emp-${i + 1}`,
    'Engineering',
    `${100000 + i * 500}`,
  ]);
  const tableRes = chunkDocument(
    {
      tables: [{ id: 'tbl-payroll', name: 'Payroll', pageNumber: 3, headers: ['ID', 'Dept', 'Salary'], rows }],
      text: 'Summary note for payroll sheet.',
    },
    { strategy: CHUNKING_STRATEGIES.TABLE_AWARE, chunkSize: 140, chunkOverlap: 0 },
  );
  const tableChunks = tableRes.chunks.filter((c) => c.chunkType === 'table');
  assert.ok(tableChunks.length >= 2);
  for (const tc of tableChunks) {
    assert.match(tc.text, /\| ID \| Dept \| Salary \|/);
    assert.equal(tc.pageNumber, 3);
  }
});

test('parent-child strategy builds linked two-tier chunks, FTS5 delete triggers & parent context lookup', () => {
  const memDb = new Database(':memory:');
  setStructuredDb(memDb);

  const longSectionA = [
    '# Section 1 Security Architecture',
    'Chanakya stores every uploaded file inside an isolated per-user sandbox on local disk.',
    makeWords('encryptionPolicy', 180),
    'Critical recovery key rotation happens locally every 90 days without cloud dependencies.',
  ].join('\n\n');

  const longSectionB = [
    '# Section 2 Performance Tuning',
    makeWords('vectorCacheTuning', 160),
    'Profile A laptops throttle worker concurrency to prevent RAM starvation.',
  ].join('\n\n');

  const res = chunkDocument(`${longSectionA}\n\n${longSectionB}`, {
    strategy: CHUNKING_STRATEGIES.PARENT_CHILD,
    documentId: 'doc-pc-1',
    versionId: 'ver-pc-1',
    parentChunkSize: 1200,
    childChunkSize: 110,
    childOverlap: 15,
  });

  assert.equal(res.strategy, 'parent-child');
  assert.ok(res.parentChunks.length >= 2);
  assert.ok(res.chunks.length > res.parentChunks.length);
  const parentIds = new Set(res.parentChunks.map((p) => p.chunkId));
  assert.ok(res.chunks.every((c) => c.chunkType === 'child' && parentIds.has(c.parentChunkId)));

  saveDocumentStructure({
    documentId: 'doc-pc-1',
    versionId: 'ver-pc-1',
    userId: 'user-pc-1',
    filename: 'security.md',
    chunkRecords: res.chunks,
    parentChunks: res.parentChunks,
  });

  // Search fine child chunk via FTS5, then expand to rich parent context
  const hits = searchTextChunks('recovery rotation', 'user-pc-1', 5, ['doc-pc-1']);
  assert.ok(hits.length >= 1);
  assert.equal(hits[0].chunkStrategy, 'parent-child');
  assert.ok(parentIds.has(hits[0].parentChunkId));

  const expanded = enrichHitsWithParents(hits, 'user-pc-1');
  assert.ok(expanded[0].parentText.includes('isolated per-user sandbox'));
  assert.ok(expanded[0].parentText.includes('Critical recovery key rotation'));

  // Vector-style minimal hit enrichment via (documentId, chunkIndex)
  const vectorHit = [{ documentId: 'doc-pc-1', chunkIndex: hits[0].chunkIndex, text: hits[0].text }];
  const vecExpanded = enrichHitsWithParents(vectorHit, 'user-pc-1');
  assert.equal(vecExpanded[0].parentChunkId, hits[0].parentChunkId);
  assert.ok(vecExpanded[0].parentText.includes('Security Architecture'));

  // Paginated chunk inspection & user isolation
  const page1 = getDocumentChunksPaginated('doc-pc-1', 'user-pc-1', { limit: 2, offset: 0 });
  assert.equal(page1.items.length, 2);
  assert.equal(page1.total, res.chunks.length);
  assert.equal(page1.hasMore, res.chunks.length > 2);
  assert.equal(getParentChunksByIds([...parentIds], 'other-user').size, 0);

  // Test FTS5 trigger cleanup on direct row delete + full cascade delete
  memDb.prepare('DELETE FROM doc_chunks WHERE documentId = ? AND chunkIndex = 0').run('doc-pc-1');
  const ftsAfterSingleDelete = memDb.prepare('SELECT COUNT(*) AS n FROM doc_chunks_fts').get().n;
  assert.equal(ftsAfterSingleDelete, res.chunks.length - 1);

  deleteDocumentStructure('doc-pc-1', 'user-pc-1');
  assert.equal(memDb.prepare('SELECT COUNT(*) AS n FROM doc_parent_chunks').get().n, 0);
  assert.equal(memDb.prepare('SELECT COUNT(*) AS n FROM doc_chunks_fts').get().n, 0);

  // Restore singleton DB handle so subsequent tests aren't pointed at closed :memory:
  setStructuredDb(getDb());
  memDb.close();
});

test('end-to-end documentIngestionService supports configurable chunkStrategy = parent-child', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chanakya-p2-'));
  const mdPath = path.join(dir, 'runbook.md');
  await fs.writeFile(
    mdPath,
    [
      '# Disaster Recovery Runbook',
      '## Database Snapshot',
      makeWords('snapshotProcedure', 90),
      '## Key Restoration',
      'Always verify SHA-256 checksums before restoring production volumes.',
    ].join('\n\n'),
  );

  const userId = randomUUID();
  const db = getDb();
  setStructuredDb(db);
  db.prepare(
    `INSERT OR IGNORE INTO users (id, username, displayName, email, passwordHash, salt, createdAt)
     VALUES (?, ?, 'ChunkUser', ?, 'hash', 'salt', datetime('now'))`,
  ).run(userId, `p2_${userId.slice(0, 8)}`, `${userId}@local.test`);

  t.after(async () => {
    db.prepare('DELETE FROM documents WHERE userId = ?').run(userId);
    db.prepare('DELETE FROM doc_chunks WHERE userId = ?').run(userId);
    db.prepare('DELETE FROM doc_parent_chunks WHERE userId = ?').run(userId);
    db.prepare('DELETE FROM users WHERE id = ?').run(userId);
    await fs.rm(dir, { recursive: true, force: true });
  });

  const res = await indexDocumentFiles(
    [{ path: mdPath, originalname: 'runbook.md', mimetype: 'text/markdown', size: 600 }],
    userId,
    { purpose: 'knowledge', usePyWorker: false, chunkStrategy: 'parent-child', chunkSize: 120 },
  );

  assert.equal(res.skipped.length, 0);
  assert.equal(res.documents.length, 1);
  assert.equal(res.documents[0].chunkStrategy, 'parent-child');
  assert.ok(res.documents[0].parentChunks >= 1);

  const stored = getDocumentChunksPaginated(res.documents[0].id, userId, { limit: 50, offset: 0 });
  assert.ok(stored.total >= 2);
  assert.ok(stored.items.every((c) => c.chunkStrategy === 'parent-child' && c.parentChunkId));
});
