import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ANSWER_MODES,
  QUERY_TYPES,
  classifyQuery,
  documentReference,
  followUpKind,
  isBareFileOperation,
  lexicalEvidence,
  refineWithModel,
  routeQuery,
  wantsOutsideKnowledge,
} from './queryRouter.js';

const docs = [{ id: 'd1', name: 'ai-report.pdf' }];
const previousDocument = { question: 'What are the key findings?', mode: 'document' };
const previousGeneral = { question: 'Who invented Python?', mode: 'general' };
const none = { tokens: 2, coverage: 0 };
const full = { tokens: 2, coverage: 1 };
const half = { tokens: 2, coverage: 0.5 };
const route = (message, extra = {}) =>
  classifyQuery({ message, documents: docs, lexical: none, ...extra });

test('a general question in a chat with an upload is GENERAL and skips the documents', () => {
  const decision = route('Who invented Python?', { previous: previousDocument });
  assert.equal(decision.type, QUERY_TYPES.GENERAL);
  assert.equal(decision.useDocuments, false);
});

test('an explicit reference to the upload is a strict DOCUMENT question', () => {
  for (const message of [
    'Explain this document',
    'What does page 3 say?',
    'Summarize the attached report',
    'what is in the pdf about leave?',
    'what does the ai report say about adoption?',
  ]) {
    const decision = route(message);
    assert.equal(decision.type, QUERY_TYPES.DOCUMENT, message);
    assert.equal(decision.strict, true, message);
  }
  assert.equal(route('Explain this document').broad, true);
});

test('the document plus outside knowledge is HYBRID', () => {
  const decision = route('Compare this document with current technology.');
  assert.equal(decision.type, QUERY_TYPES.HYBRID);
  assert.equal(decision.useDocuments, true);
  assert.equal(decision.strict, false);
});

test('comparing two uploads with each other stays a DOCUMENT question', () => {
  const two = [...docs, { id: 'd2', name: 'budget.pdf' }];
  assert.equal(wantsOutsideKnowledge('compare both files', 2), false);
  assert.equal(
    classifyQuery({ message: 'compare both files', documents: two, lexical: none }).type,
    QUERY_TYPES.DOCUMENT,
  );
});

test('follow-ups inherit the mode of the turn they continue', () => {
  const afterDocument = route('What about the second point?', { previous: previousDocument });
  assert.equal(afterDocument.type, QUERY_TYPES.FOLLOW_UP);
  assert.equal(afterDocument.mode, ANSWER_MODES.DOCUMENT);
  const afterGeneral = route('When was it released?', { previous: previousGeneral });
  assert.equal(afterGeneral.type, QUERY_TYPES.FOLLOW_UP);
  assert.equal(afterGeneral.mode, ANSWER_MODES.GENERAL);
  // Its own words matching the upload pull a follow-up of a general turn back to it.
  const backToDocument = route('and what about its revenue?', {
    previous: previousGeneral,
    lexical: full,
  });
  assert.equal(backToDocument.mode, ANSWER_MODES.DOCUMENT);
});

test('a new subject after a document answer is undecided, not forced into the document', () => {
  const decision = route('what about Kotlin?', { previous: previousDocument });
  assert.equal(decision.type, QUERY_TYPES.FOLLOW_UP);
  assert.equal(decision.mode, ANSWER_MODES.HYBRID);
  assert.equal(decision.ambiguous, true);
});

test('a fresh question is not a follow-up just because it starts with "why"', () => {
  assert.equal(followUpKind('why is the sky blue?'), null);
  assert.equal(followUpKind('why is that?'), 'reference');
  assert.equal(followUpKind('What about the second point?'), 'ordinal');
  assert.equal(followUpKind('When was it first released?'), 'reference');
  // A pronoun with its own unrelated subject after a document answer is undecided.
  const raining = route('is it raining in Delhi?', { previous: previousDocument });
  assert.equal(raining.ambiguous, true);
  assert.equal(route('why is that?', { previous: previousDocument }).mode, ANSWER_MODES.DOCUMENT);
  assert.equal(
    route('why is the sky blue?', { previous: previousDocument }).type,
    QUERY_TYPES.GENERAL,
  );
});

test('content evidence decides questions that do not name the upload', () => {
  assert.equal(
    route('what were the revenue numbers in 2024?', { lexical: full }).type,
    QUERY_TYPES.DOCUMENT,
  );
  assert.equal(route('what were the revenue numbers in 2024?', { lexical: full }).strict, false);
  const partial = route('who invented python', { lexical: half });
  assert.equal(partial.type, QUERY_TYPES.HYBRID);
  assert.equal(partial.ambiguous, true);
  // Embeddings settle it either way.
  assert.equal(
    route('who invented python', { lexical: half, similarity: 0.9 }).type,
    QUERY_TYPES.DOCUMENT,
  );
  assert.equal(
    route('who invented python', { lexical: none, similarity: 0.2 }).type,
    QUERY_TYPES.GENERAL,
  );
});

test('"the file" in ordinary speech does not lock the answer to the upload', () => {
  assert.equal(documentReference('how do I read the file line by line in python?'), 'weak');
  const decision = route('how do I read the file line by line in python?');
  assert.equal(decision.useDocuments, true);
  assert.equal(decision.strict, false);
  assert.equal(decision.ambiguous, true);
});

test('bare file operations apply to the upload; operations on another subject do not', () => {
  assert.equal(isBareFileOperation('summarize'), true);
  assert.equal(isBareFileOperation('convert to excel'), true);
  assert.equal(isBareFileOperation('Summarize the French revolution'), false);
  assert.equal(route('convert to excel').type, QUERY_TYPES.DOCUMENT);
  assert.equal(route('Summarize the French revolution').type, QUERY_TYPES.GENERAL);
});

test('files attached to the message are what it is about', () => {
  const decision = classifyQuery({ message: '', documents: docs, newAttachments: true });
  assert.equal(decision.type, QUERY_TYPES.DOCUMENT);
  assert.equal(decision.broad, true);
  const unrelated = classifyQuery({
    message: 'who invented python?',
    documents: docs,
    newAttachments: true,
    lexical: none,
  });
  // Still uses the attachment, but a gap may be answered from general knowledge.
  assert.equal(unrelated.useDocuments, true);
  assert.equal(unrelated.strict, false);
});

test('no uploads means general chat', () => {
  assert.equal(
    classifyQuery({ message: 'explain this document', documents: [] }).type,
    QUERY_TYPES.GENERAL,
  );
});

test('lexical evidence counts subject keywords found together in one passage or row', () => {
  const deps = {
    searchTextChunks: () => [{ text: 'Revenue grew 12% in 2024 across all regions.' }],
    searchRows: () => [
      { sheet: 'Staff', columns: ['Employee', 'Casual Leave Taken'], data: ['Ravi', '3'] },
    ],
  };
  assert.equal(lexicalEvidence('what was the revenue in 2024?', 'u', ['d1'], deps).coverage, 1);
  assert.equal(
    lexicalEvidence('how much casual leave did Ravi take?', 'u', ['d1'], deps).coverage,
    1,
  );
  assert.equal(lexicalEvidence('who invented python?', 'u', ['d1'], deps).coverage, 0);
  let searched = false;
  lexicalEvidence('anything', 'u', [], { searchTextChunks: () => ((searched = true), []) });
  assert.equal(searched, false, 'no documents in scope: nothing is searched');
});

test('routeQuery probes embeddings only when keywords leave the question open', async () => {
  let probes = 0;
  const deps = {
    searchTextChunks: () => [],
    searchRows: () => [],
    searchChunks: async () => {
      probes++;
      return [{ similarity: 0.21, text: 'Leave policy' }];
    },
  };
  const general = await routeQuery({
    message: 'Who invented Python?',
    userId: 'u',
    documents: docs,
    deps,
  });
  assert.equal(general.type, QUERY_TYPES.GENERAL);
  assert.equal(general.signals.similarity, 0.21);
  assert.equal(probes, 1);
  await routeQuery({ message: 'Explain this document', userId: 'u', documents: docs, deps });
  assert.equal(probes, 1, 'an explicit reference needs no probe');
  // Embedding failures leave keyword evidence in charge.
  const offline = await routeQuery({
    message: 'Who invented Python?',
    userId: 'u',
    documents: docs,
    deps: { ...deps, searchChunks: async () => Promise.reject(new Error('offline')) },
  });
  assert.equal(offline.type, QUERY_TYPES.GENERAL);
});

test('the model tie-break refines only ambiguous decisions and survives failures', async () => {
  const ambiguous = route('who invented python', { lexical: half });
  const asked = [];
  const general = await refineWithModel(ambiguous, {
    message: 'who invented python',
    documents: docs,
    completeJSON: async (args) => (asked.push(args), { route: 'general' }),
  });
  assert.equal(general.type, QUERY_TYPES.GENERAL);
  assert.equal(general.useDocuments, false);
  assert.match(asked[0].prompt, /CURRENT message/);
  assert.match(asked[0].prompt, /ai-report\.pdf/);
  const kept = await refineWithModel(ambiguous, {
    message: 'x',
    completeJSON: async () => {
      throw new Error('model offline');
    },
  });
  assert.equal(kept, ambiguous);
  const garbage = await refineWithModel(ambiguous, {
    message: 'x',
    completeJSON: async () => ({ route: 'maybe' }),
  });
  assert.equal(garbage, ambiguous);
  const clear = route('Explain this document');
  assert.equal(
    await refineWithModel(clear, {
      message: 'x',
      completeJSON: async () => ({ route: 'general' }),
    }),
    clear,
  );
});
