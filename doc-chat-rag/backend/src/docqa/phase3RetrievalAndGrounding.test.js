import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';

import { getDb } from '../db/connection.js';
import { retrieveDocumentContext } from './retrieve.js';
import {
  saveDocumentStructure,
  searchKnowledgeGraph,
  setStructuredDb,
} from './structuredStore.js';
import { chunkDocument, CHUNKING_STRATEGIES } from '../lib/chunking/index.js';
import {
  buildPageCitations,
  decomposeMultiHopQuestion,
  verifyInlineCitations,
} from './kotaemonReasoning.js';
import {
  enrichClientSources,
  evaluateRetrievalConfidence,
  ragInlet,
  ragOutlet,
} from './ragPipeline.js';
import { rerankPassages } from './surfsenseGraph.js';
import { expandQueryTerms } from './ragflowProfiles.js';

test('retrieveDocumentContext expands Parent-Child hits, deduplicates siblings & preserves page labels', async (t) => {
  const memDb = new Database(':memory:');
  setStructuredDb(memDb);
  t.after(() => {
    setStructuredDb(getDb());
    memDb.close();
  });

  const userId = '00000000-0000-4000-8000-0000000000p3'.replace('p', 'a');
  const docId = '00000000-0000-4000-8000-0000000000d3';

  const unified = {
    documentId: docId,
    versionId: 'ver-1',
    elements: [
      { elementId: 'e1', type: 'heading', level: 1, pageNumber: 4, text: 'Disaster Recovery' },
      {
        elementId: 'e2',
        type: 'paragraph',
        pageNumber: 4,
        text:
          'Primary database snapshots execute at 02:00 UTC every night and replicate to encrypted local cold storage. ' +
          Array.from({ length: 70 }, (_, i) => `auditToken${i}`).join(' ') +
          ' Emergency failback verification requires checksum validation token ZX-9941 before unlocking writes.',
      },
      { elementId: 'e3', type: 'heading', level: 1, pageNumber: 7, text: 'Travel Allowances' },
      {
        elementId: 'e4',
        type: 'paragraph',
        pageNumber: 7,
        text: 'Domestic rail travel is reimbursed up to INR 4500 per trip with supervisor sign-off.',
      },
    ],
  };

  const chunked = chunkDocument(
    { unified, text: '' },
    {
      strategy: CHUNKING_STRATEGIES.PARENT_CHILD,
      documentId: docId,
      versionId: 'ver-1',
      parentChunkSize: 1000,
      childChunkSize: 90,
      childOverlap: 10,
    },
  );

  saveDocumentStructure({
    documentId: docId,
    versionId: 'ver-1',
    userId,
    filename: 'ops-manual.pdf',
    chunkRecords: chunked.chunks,
    parentChunks: chunked.parentChunks,
  });

  // Search for a token located in the tail child chunk of page 4
  const sources = await retrieveDocumentContext({
    message: 'checksum validation ZX-9941 failback',
    userId,
    model: 'offline',
    skipPlanner: true,
    documentIds: [docId],
  });

  assert.ok(sources.length >= 1);
  const drSource = sources.find((s) => s.text.includes('ZX-9941'));
  assert.ok(drSource);
  // Expanded from child to full parent section containing the opening sentence too
  assert.ok(drSource.text.includes('02:00 UTC'));
  assert.equal(drSource.pageNumber, 4);
  assert.equal(drSource.label, 'page 4');
  assert.deepEqual(drSource.sectionHierarchy, ['Disaster Recovery']);
  assert.equal(drSource.chunkStrategy, 'parent-child');
});

test('inline citation verification aligns page citations, strips hallucinated markers & scores grounding', () => {
  const sources = [
    {
      filename: 'handbook.pdf',
      documentId: 'doc-1',
      versionId: 'ver-2',
      pageNumber: 3,
      sectionHierarchy: ['Leave Policy'],
      label: 'page 3',
      chunkIndex: 0,
      text: 'Permanent employees receive 18 days annual leave and 12 casual leave days per year.',
      similarity: 0.84,
      rerankScore: 0.62,
    },
    {
      filename: 'budget.xlsx',
      documentId: 'doc-2',
      pageNumber: 2,
      label: 'page 2',
      chunkIndex: 4,
      text: 'Travel allowance ceiling is INR 50000 annually.',
      similarity: 0.72,
      rerankScore: 0.45,
    },
  ];

  const rawAnswer =
    'Permanent staff get 18 days annual leave [Source 1]. Travel budget is INR 50000 [Source 2] and undocumented bonus is 99999 [Source 99].';

  const outlet = ragOutlet({ answer: rawAnswer, sources });
  assert.doesNotMatch(outlet.answer, /\[Source 99\]/);
  assert.match(outlet.answer, /\[Source 1\]/);
  assert.deepEqual(outlet.verification.validCitations, [1, 2]);
  assert.deepEqual(outlet.verification.invalidCitations, [99]);
  assert.ok(outlet.verification.groundedNumbers.includes('18'));
  assert.ok(outlet.verification.groundedNumbers.includes('50000'));
  assert.ok(outlet.verification.ungroundedNumbers.includes('99999'));
  assert.ok(outlet.verification.groundingScore < 0.75);

  const pageCites = buildPageCitations(outlet.answer, sources);
  assert.equal(pageCites.length, 2);
  assert.equal(pageCites[0].pageNumber, 3);
  assert.deepEqual(pageCites[0].sectionHierarchy, ['Leave Policy']);
  assert.equal(pageCites[1].pageNumber, 2);

  const clientSources = enrichClientSources(sources, { hasAttachments: true });
  assert.equal(clientSources[0].page, 3);
  assert.equal(clientSources[0].pageNumber, 3);
  assert.equal(clientSources[0].versionId, 'ver-2');
});

test('strict threshold confidence evaluator abstains on weak/empty hits and passes strong or pinned hits', () => {
  const emptyGate = evaluateRetrievalConfidence({
    query: 'What is the quantum encryption algorithm?',
    sources: [],
    minSimilarity: 0.35,
  });
  assert.equal(emptyGate.grounded, false);
  assert.equal(emptyGate.shouldAbstain, true);

  const weakGate = evaluateRetrievalConfidence({
    query: 'obscure topic',
    sources: [{ filename: 'a.pdf', text: 'unrelated snippet', similarity: 0.14, rerankScore: 0.02 }],
    minSimilarity: 0.35,
  });
  assert.equal(weakGate.shouldAbstain, true);

  const pinnedGate = evaluateRetrievalConfidence({
    query: 'policy overview',
    sources: [{ filename: 'a.pdf', text: 'pinned snippet', similarity: 0.2, pinned: true }],
    minSimilarity: 0.35,
  });
  assert.equal(pinnedGate.shouldAbstain, false);
  assert.equal(pinnedGate.grounded, true);

  const computedGate = evaluateRetrievalConfidence({
    query: 'total revenue',
    sources: [{ filename: 'sales.xlsx', text: 'COMPUTED RESULT', computed: true }],
  });
  assert.equal(computedGate.grounded, true);
  assert.equal(computedGate.confidence, 1);
});

test('Kotaemon multi-hop, RAGFlow query expansion, SurfSense KG/rerank & Open-WebUI #mentions work together', () => {
  const memDb = new Database(':memory:');
  setStructuredDb(memDb);

  saveDocumentStructure({
    documentId: 'doc-kg-1',
    userId: 'user-kg-1',
    filename: 'vendors.txt',
    chunks: ['Acme Corp supplies server racks in Chennai and reported INR 45 lakh savings.'],
  });
  const kg = searchKnowledgeGraph('Acme Chennai', 'user-kg-1', 5, ['doc-kg-1']);
  assert.ok(kg.entities.length >= 1);

  const decomp = decomposeMultiHopQuestion(
    'Compare Chennai office lease with Madurai office lease for 2026?',
  );
  assert.equal(decomp.isMultiHop, true);
  assert.equal(decomp.strategy, 'comparison');
  assert.ok(decomp.subQueries.length >= 2);

  const expanded = expandQueryTerms('employee salary leave policy');
  assert.ok(expanded.synonyms.length >= 1);

  const reranked = rerankPassages('chennai server racks', [
    { score: 0.03, hit: { documentId: 'd1', text: 'general office note without target', similarity: 0.5 } },
    {
      score: 0.02,
      hit: {
        documentId: 'd2',
        text: 'Chennai data center installed Acme chennai server racks on rack row 4.',
        similarity: 0.6,
        pinned: true,
      },
    },
  ]);
  assert.equal(reranked[0].hit.documentId, 'd2');

  const inlet = ragInlet({
    message: 'Summarize #ops-manual.pdf and #Invoices leave rules without # Heading or #ff00aa',
    scopes: {
      chatDocuments: [{ id: 'd-ops', name: 'ops-manual.pdf' }],
      workspaceDocuments: [{ id: 'd-inv', name: 'q1.csv', folder: 'Invoices' }],
      knowledgeDocuments: [],
    },
  });
  assert.deepEqual(inlet.matchedDocumentIds.sort(), ['d-inv', 'd-ops']);
  assert.ok(!inlet.inlineMentions.includes('ff00aa'));

  setStructuredDb(getDb());
  memDb.close();
});
