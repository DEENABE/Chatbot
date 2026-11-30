// Cross-chat recall: a back-reference finds the matching chats from the past week.
import test from 'node:test';
import assert from 'node:assert/strict';
import { computerTask } from '../src/orchestrator/ComputerTaskPolicy.js';
import {
  recallUploads,
  dropRecallRefusals,
  earlierChatsContext,
  pickEarlierChats,
  refersToEarlierChat,
  scoreChat,
} from '../src/services/earlierChats.js';

const histogramChat = {
  id: 'hist',
  title: 'generate a histogram of the revolution of ai from 2000 to 2026',
  updatedAt: '2026-11-15T08:58:36.021Z',
  messages: [
    { role: 'user', content: 'generate histogram of various revolutionary changes in 2025 and 2026' },
    {
      role: 'assistant',
      content:
        '```chart\n{"chartType":"histogram","labels":["2025","2026"],"series":[{"name":"Quantum Computing Milestones","values":[5,8]}]}\n```',
    },
  ],
};
// A newer chat whose only answer asked for the data: it must never win.
const failedChat = {
  id: 'failed',
  title: 'create one pi chart based on the previous histogram',
  updatedAt: '2026-11-15T09:02:30.692Z',
  messages: [
    { role: 'user', content: 'create one pi chart based on the previous histogram' },
    {
      role: 'assistant',
      content: 'Please provide the previous histogram data. I need that data to create the pie chart.',
    },
  ],
};
const breadChat = {
  id: 'bread',
  title: 'Recipes',
  updatedAt: '2026-11-14T10:00:00.000Z',
  messages: [
    { role: 'user', content: 'how do I bake bread' },
    { role: 'assistant', content: 'Mix flour, water, yeast and salt, knead, rise, and bake at 220°C.' },
  ],
};

test('back-references are recognised; ordinary questions are not', () => {
  for (const msg of [
    'generate a pi chart based on the previous histogram',
    'use the data from our last chat',
    'make that chart a line graph',
    'what did we discuss yesterday',
    'what did I ask you this week',
  ])
    assert.ok(refersToEarlierChat(msg), msg);
  for (const msg of ['what is the capital of France', 'create a pie chart of world population by continent'])
    assert.ok(!refersToEarlierChat(msg), msg);
});

test('a chart request picks the chat with the chart, not a newer failed attempt', () => {
  const chats = [failedChat, histogramChat, breadChat]; // newest first, as the database returns them
  assert.equal(scoreChat('x', failedChat), -1);
  const picked = pickEarlierChats('generate a pi chart based on the previous histogram', chats);
  assert.equal(picked[0].id, 'hist');
  assert.ok(!picked.some((c) => c.id === 'failed'));
});

test('topic words choose between several useful chats', () => {
  const picked = pickEarlierChats('what was the bread recipe you gave me earlier', [histogramChat, breadChat]);
  assert.equal(picked[0].id, 'bread');
});

test('with no topic match the newest useful chats are offered', () => {
  const picked = pickEarlierChats('what did we discuss yesterday', [failedChat, breadChat, histogramChat]);
  assert.deepEqual(
    picked.map((c) => c.id),
    ['bread', 'hist'],
  );
  assert.deepEqual(pickEarlierChats('the previous answer', [failedChat]), []);
});

test('context is labelled, ordered oldest to newest and keeps the figures', () => {
  const text = earlierChatsContext([histogramChat, breadChat], { now: new Date('2026-11-15T12:00:00Z') });
  assert.match(text, /^EARLIER CHATS \(the user's own chats from the past 7 days/);
  assert.match(text, /Quantum Computing Milestones/);
  assert.match(text, /"values":\[5,8\]/);
  assert.ok(text.indexOf('Recipes') < text.indexOf('revolution of ai'));
  assert.match(earlierChatsContext([]), /No chat from the past 7 days/);
});

test('earlier "cannot access previous chats" replies are dropped from history', () => {
  const history = [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'Hello! How can I help?' },
    { role: 'user', content: 'generate a pi chart based on the previous histogram' },
    { role: 'assistant', content: "I'm sorry, but I am unable to retrieve previous conversations or data." },
  ];
  assert.deepEqual(
    dropRecallRefusals(history).map((h) => h.content),
    ['hi', 'Hello! How can I help?'],
  );
});

const NOW = Date.parse('2026-11-15T12:00:00Z');
const uploads = [
  { id: 'new-xlsx', name: 'sales_q3.xlsx', conversationId: 'chat-2', createdAt: '2026-11-15T10:00:00Z' },
  { id: 'cv-new', name: 'Deenathayalan_S.pdf', conversationId: 'chat-1', createdAt: '2026-11-15T09:27:22Z' },
  { id: 'notes', name: 'meeting notes.docx', conversationId: 'chat-1', createdAt: '2026-11-15T09:20:00Z' },
  { id: 'cv-old', name: 'Deenathayalan_S.pdf', conversationId: 'chat-0', createdAt: '2026-11-04T15:54:39Z' },
  { id: 'ancient', name: 'old plan.pdf', conversationId: 'chat-9', createdAt: '2026-10-01T00:00:00Z' },
];

test('a file named in the message is found in earlier chats (newest copy)', () => {
  const opts = { now: NOW };
  const msg = 'create a pdf document and add all the skillset from Deenathayalan_S.pdf';
  assert.deepEqual(recallUploads(msg, uploads, opts).map((d) => d.id), ['cv-new']);
  assert.deepEqual(recallUploads('summarise Deenathayalan S resume', uploads, opts).map((d) => d.id), ['cv-new']);
  assert.deepEqual(recallUploads('what is in old plan.pdf', uploads, opts).map((d) => d.id), ['ancient']);
  // Already in this chat: nothing to recall.
  assert.deepEqual(recallUploads(msg, uploads, { ...opts, exclude: ['Deenathayalan_S.pdf'] }), []);
});

test('"the file I uploaded earlier" uses the latest chat with uploads in the past week', () => {
  const ids = (m) => recallUploads(m, uploads, { now: NOW }).map((d) => d.id);
  assert.deepEqual(ids('summarise the file I uploaded in the previous chat'), ['new-xlsx']);
  assert.deepEqual(ids('use the excel I uploaded earlier'), ['new-xlsx']);
  assert.deepEqual(ids('create a pdf about rockets'), []);
  assert.deepEqual(recallUploads('the pdf I uploaded earlier', [uploads[4]], { now: NOW }), []);
});

test('document-making requests are not desktop actions', () => {
  assert.equal(computerTask('create a pdf document and add all the skillset from Deenathayalan_S.pdf'), null);
  assert.equal(computerTask('make a word report of the sales.xlsx data'), null);
  assert.ok(computerTask('create a folder on desktop called reports'));
  assert.ok(computerTask('open notepad and type hello'));
});
