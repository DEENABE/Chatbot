import test from 'node:test';
import assert from 'node:assert/strict';
import { pickConversationDocuments } from './conversationScope.js';

const docs = [
  { id: 'xlsx', name: 'Sales_Report_2024.xlsx' },
  { id: 'pdf', name: 'leave-policy.pdf' },
];
const pick = (message, latest = ['xlsx']) => pickConversationDocuments(docs, latest, message);

test('a follow-up stays on the latest upload', () => {
  assert.deepEqual(pick('what is the total amount?'), ['xlsx']);
  assert.deepEqual(pick('how many casual leave days?', ['pdf']), ['pdf']);
});

test('naming an earlier file, or its kind, searches that file', () => {
  assert.deepEqual(pick('what does leave policy say about sick days?'), ['pdf']);
  assert.deepEqual(pick('in the pdf, how many leave days?'), ['pdf']);
  assert.deepEqual(pick('pdf-la enna solluthu?'), ['pdf']);
  assert.deepEqual(pick('sales report 2024 total?', ['pdf']), ['xlsx']);
  assert.deepEqual(pick('excel-la total SUM pannu', ['pdf']), ['xlsx']);
});

test('asking for every file searches all of them', () => {
  assert.deepEqual(pick('compare both files'), ['xlsx', 'pdf']);
  assert.deepEqual(pick('summarize all the documents'), ['xlsx', 'pdf']);
});

test('an output format is not a reference to an upload', () => {
  assert.deepEqual(pick('Generate PDF'), ['xlsx']);
  assert.deepEqual(pick('convert this answer to a pdf'), ['xlsx']);
  assert.deepEqual(pick('PDF venum'), ['xlsx']);
});

test('one upload, or no record of the latest batch, keeps every file', () => {
  assert.deepEqual(pickConversationDocuments([docs[1]], [], 'anything'), ['pdf']);
  assert.deepEqual(pick('what is the total?', []), ['xlsx', 'pdf']);
});
