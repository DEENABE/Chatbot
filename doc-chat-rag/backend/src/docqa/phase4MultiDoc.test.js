import '../../test/helpers/isolatedAppData.mjs'; // first: keeps this test out of the real database
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import {
  analyzeCrossDocumentConflicts,
  askMultipleDocuments,
  clusterDocumentThemes,
  compareMultipleDocuments,
  synthesizeDocumentTimeline,
} from './multiDocQa.js';
import { app } from '../app.js';
import { getDb } from '../db/connection.js';
import { setStructuredDb } from './structuredStore.js';
import { indexDocumentFiles } from '../services/documentIngestionService.js';

const docsFixture = [
  {
    documentId: 'doc-a',
    filename: 'Contract_v1.pdf',
    versionId: 'v1',
    text: '',
    chunks: [
      {
        chunkIndex: 0,
        pageNumber: 2,
        text: 'Annual leave entitlement is 18 days per calendar year. Travel allowance ceiling is INR 50,000 annually.',
      },
      {
        chunkIndex: 1,
        pageNumber: 4,
        text: 'Remote work on Fridays is allowed for engineering staff. Project kick-off scheduled on 2026-01-15.',
      },
      {
        chunkIndex: 2,
        pageNumber: 5,
        text: 'Vendor payment terms require 30 days net settlement.',
      },
    ],
    tables: [],
  },
  {
    documentId: 'doc-b',
    filename: 'Addendum_v2.docx',
    versionId: 'v2',
    text: '',
    chunks: [
      {
        chunkIndex: 0,
        pageNumber: 1,
        text: 'Annual leave entitlement is 12 days per calendar year. Travel allowance ceiling is INR 30,000 annually.',
      },
      {
        chunkIndex: 1,
        pageNumber: 3,
        text: 'Remote work on Fridays is prohibited for engineering staff. Security audit completed Q2 2026.',
      },
      {
        chunkIndex: 2,
        pageNumber: 4,
        text: 'Vendor payment terms require 30 days net settlement.',
      },
    ],
    tables: [],
  },
  {
    documentId: 'doc-c',
    filename: 'Board_Minutes.txt',
    versionId: 'v1',
    text: '',
    chunks: [
      {
        chunkIndex: 0,
        pageNumber: 1,
        text: 'Board reviewed annual leave and travel allowance budgets on Nov 20, 2025. Production launch targets 2026-09-30.',
      },
    ],
    tables: [],
  },
];

test('detects numeric and polarity conflicts plus agreements with exact provenance', () => {
  const { conflicts, agreements } = analyzeCrossDocumentConflicts(docsFixture.slice(0, 2));

  const leaveConflict = conflicts.find(
    (c) => c.conflictType === 'numeric' && /leave/i.test(c.topic),
  );
  assert.ok(leaveConflict);
  assert.equal(leaveConflict.claims[0].filename, 'Contract_v1.pdf');
  assert.equal(leaveConflict.claims[0].pageNumber, 2);
  assert.equal(leaveConflict.claims[1].filename, 'Addendum_v2.docx');
  assert.equal(leaveConflict.claims[1].pageNumber, 1);

  const ceilingConflict = conflicts.find(
    (c) => c.conflictType === 'numeric' && /travel|allowance|ceiling/i.test(c.topic),
  );
  assert.ok(ceilingConflict);

  const polarityConflict = conflicts.find((c) => c.conflictType === 'polarity');
  assert.ok(polarityConflict);
  assert.match(polarityConflict.description, /allowed.*prohibited|positive.*negative/i);

  const paymentAgreement = agreements.find((a) => /payment|settlement/i.test(a.topic));
  assert.ok(paymentAgreement);
  assert.equal(paymentAgreement.sources.length, 2);
});

test('clusters themes and synthesizes chronological timeline across 3 documents', () => {
  const themes = clusterDocumentThemes(docsFixture);
  assert.ok(themes.some((t) => ['leave', 'travel', 'allowance', 'annual'].includes(t.theme)));
  const travelTheme = themes.find((t) => t.theme === 'travel' || t.theme === 'allowance');
  assert.ok(travelTheme && travelTheme.documentCount >= 2);

  const timeline = synthesizeDocumentTimeline(docsFixture);
  assert.ok(timeline.length >= 4);
  for (let i = 1; i < timeline.length; i++) {
    assert.ok(timeline[i - 1].sortKey <= timeline[i].sortKey);
  }
  assert.equal(timeline[0].filename, 'Board_Minutes.txt');
  assert.equal(timeline[timeline.length - 1].date, '2026-09-30');
});

test('compareMultipleDocuments and askMultipleDocuments synthesize cited answers & abstain cleanly', async () => {
  const comparison = compareMultipleDocuments({ docs: docsFixture });
  assert.equal(comparison.documentCount, 3);
  assert.ok(comparison.conflicts.length >= 2);
  assert.ok(comparison.themes.length >= 1);
  assert.ok(comparison.timeline.length >= 4);

  const groundedQa = await askMultipleDocuments({
    query: 'What is the annual leave entitlement and travel allowance ceiling?',
    docs: docsFixture.slice(0, 2),
  });
  assert.equal(groundedQa.abstained, false);
  assert.ok(groundedQa.citations.length >= 1);
  assert.ok(groundedQa.conflicts.length >= 1);
  assert.match(groundedQa.answer, /\[Source 1\]/);

  const abstainQa = await askMultipleDocuments({
    query: 'Explain nuclear fusion reactor magnetic confinement parameters.',
    docs: docsFixture,
    minSimilarity: 0.4,
  });
  assert.equal(abstainQa.abstained, true);
  assert.equal(abstainQa.sources.length, 0);
});

test('HTTP POST /api/documents/compare and /api/documents/ask enforce ownership and return multi-doc reports', async (t) => {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}/api`;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'chanakya-p4-'));
  const db = getDb();
  setStructuredDb(db);

  async function registerUser(tag) {
    const id = randomUUID().slice(0, 8);
    const res = await fetch(`${base}/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: `p4_${tag}_${id}`,
        password: 'TestPassword!123',
        displayName: `Phase4 ${tag}`,
      }),
    });
    const body = await res.json();
    assert.equal(res.status, 201, JSON.stringify(body));
    return body;
  }

  const userA = await registerUser('owner');
  const userB = await registerUser('other');

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    db.prepare('DELETE FROM documents WHERE userId IN (?, ?)').run(userA.user.id, userB.user.id);
    db.prepare('DELETE FROM doc_chunks WHERE userId IN (?, ?)').run(userA.user.id, userB.user.id);
    db.prepare('DELETE FROM users WHERE id IN (?, ?)').run(userA.user.id, userB.user.id);
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  const f1 = path.join(tmpDir, 'policy_2025.txt');
  const f2 = path.join(tmpDir, 'policy_2026.txt');
  await fs.writeFile(
    f1,
    'Casual leave quota is 12 days per year. Effective date 2025-01-01. Expense claims above INR 5000 require receipts.',
  );
  await fs.writeFile(
    f2,
    'Casual leave quota is 15 days per year. Effective date 2026-04-01. Expense claims above INR 5000 require receipts.',
  );

  const indexed = await indexDocumentFiles(
    [
      { path: f1, originalname: 'policy_2025.txt', mimetype: 'text/plain', size: 120 },
      { path: f2, originalname: 'policy_2026.txt', mimetype: 'text/plain', size: 120 },
    ],
    userA.user.id,
    { purpose: 'knowledge', usePyWorker: false },
  );
  assert.equal(indexed.documents.length, 2);
  const docIds = indexed.documents.map((d) => d.id);

  const cmpRes = await fetch(`${base}/documents/compare`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${userA.token}`,
    },
    body: JSON.stringify({ documentIds: docIds }),
  });
  const cmpBody = await cmpRes.json();
  assert.equal(cmpRes.status, 200, JSON.stringify(cmpBody));
  assert.equal(cmpBody.documentCount, 2);
  assert.ok(cmpBody.conflicts.some((c) => /leave|quota/i.test(c.topic)));
  assert.ok(cmpBody.timeline.length >= 2);

  const askRes = await fetch(`${base}/documents/ask`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${userA.token}`,
    },
    body: JSON.stringify({ query: 'What is the casual leave quota?', documentIds: docIds }),
  });
  const askBody = await askRes.json();
  assert.equal(askRes.status, 200, JSON.stringify(askBody));
  assert.equal(askBody.abstained, false);
  assert.ok(askBody.conflicts.length >= 1);
  assert.ok(askBody.citations.length >= 1);

  // Security: other user cannot compare or query userA's documentIds
  const forbiddenCmp = await fetch(`${base}/documents/compare`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${userB.token}`,
    },
    body: JSON.stringify({ documentIds: docIds }),
  });
  assert.equal(forbiddenCmp.status, 400);
});
