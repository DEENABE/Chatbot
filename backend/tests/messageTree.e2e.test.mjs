// CHAT-01 / CHAT-03 acceptance tests (Enterprise Architecture Blueprint §13): editing and
// regenerating keep every earlier version traceable; a branch keeps its parent context and never
// overwrites the source conversation. Real schema and migrations in a temporary data folder.
import '../test/helpers/isolatedAppData.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

const { db } = await import('../src/services/db.js');
const { registerUser } = await import('../src/services/authService.js');
const history = await import('../src/services/historyService.js');
const { backfillLinearChats } = await import('../src/db/messageTreeMigration.js');

const owner = (await registerUser('tree-owner', 'Owner', 'correct horse 10')).id;
const stranger = (await registerUser('tree-stranger', 'Stranger', 'correct horse 11')).id;

const say = (chatId, role, content, extra = {}) =>
  history.appendHistory({ conversationId: chatId, role, content, ...extra }, owner);
const path = (chatId, userId = owner) => history.getMessages(chatId, { userId });
const texts = (chatId) => path(chatId).map((m) => m.content);

async function twoTurnChat() {
  const chatId = crypto.randomUUID();
  const q1 = await say(chatId, 'user', 'How many casual leaves do I get?', {
    userMessageId: crypto.randomUUID(),
  });
  const a1 = await say(chatId, 'assistant', '12 casual leaves a year.');
  const q2 = await say(chatId, 'user', 'And sick leave?', { userMessageId: crypto.randomUUID() });
  const a2 = await say(chatId, 'assistant', '10 sick leaves a year.');
  return { chatId, q1, a1, q2, a2 };
}

test('chats written before the migration read exactly as before', () => {
  const chatId = crypto.randomUUID();
  const now = Date.now();
  db.prepare(
    'INSERT INTO chats (id, userId, title, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?)',
  ).run(chatId, owner, 'Old chat', new Date(now).toISOString(), new Date(now).toISOString());
  ['first question', 'first answer', 'second question'].forEach((content, i) =>
    db
      .prepare('INSERT INTO messages (id, chatId, role, content, createdAt) VALUES (?, ?, ?, ?, ?)')
      .run(
        crypto.randomUUID(),
        chatId,
        i % 2 ? 'assistant' : 'user',
        content,
        new Date(now + i).toISOString(),
      ),
  );
  assert.deepEqual(texts(chatId), ['first question', 'first answer', 'second question']);
  assert.ok(backfillLinearChats(db) >= 1);
  assert.deepEqual(texts(chatId), ['first question', 'first answer', 'second question']);
  assert.ok(path(chatId).every((m) => m.siblingCount === 1));
  assert.equal(backfillLinearChats(db), 0, 'the backfill runs once');
});

test('CHAT-01: editing a question adds a version; the original stays traceable', async () => {
  const { chatId, a1, q2, a2 } = await twoTurnChat();
  const edited = await say(chatId, 'user', 'And sick leave for interns?', {
    userMessageId: crypto.randomUUID(),
    parentId: q2.parentId ?? a1.id,
  });
  await say(chatId, 'assistant', 'Interns get 5 sick leaves.');

  assert.deepEqual(texts(chatId).slice(2), [
    'And sick leave for interns?',
    'Interns get 5 sick leaves.',
  ]);
  const shown = path(chatId)[2];
  assert.deepEqual([shown.id, shown.siblingIndex, shown.siblingCount], [edited.id, 1, 2]);
  assert.deepEqual(shown.siblingIds, [q2.id, edited.id]);
  assert.ok(
    db.prepare('SELECT 1 FROM messages WHERE id = ?').get(a2.id),
    'the original answer is kept',
  );

  // Switching back shows the original question with its original answer.
  history.switchBranch(chatId, q2.id, owner);
  assert.deepEqual(texts(chatId).slice(2), ['And sick leave?', '10 sick leaves a year.']);
  assert.equal(history.previousTurn(owner, chatId).question, 'And sick leave?');
  history.switchBranch(chatId, edited.id, owner);
  assert.equal(history.previousTurn(owner, chatId).question, 'And sick leave for interns?');
});

test('CHAT-01: regenerating keeps both answers; a tool-call resend stays on one path', async () => {
  const { chatId, q2 } = await twoTurnChat();
  await say(chatId, 'user', 'And sick leave?', { userMessageId: q2.id, regenerate: true });
  await say(chatId, 'assistant', 'You get 10 days of sick leave.');
  const last = path(chatId).at(-1);
  assert.deepEqual(
    [last.content, last.siblingIndex, last.siblingCount],
    ['You get 10 days of sick leave.', 1, 2],
  );

  // A ReAct continuation re-sends the same user message without regenerate: no new sibling.
  await say(chatId, 'user', 'And sick leave?', { userMessageId: q2.id });
  await say(chatId, 'assistant', 'Checked the policy file: confirmed.');
  assert.deepEqual(texts(chatId).slice(-2), [
    'You get 10 days of sick leave.',
    'Checked the policy file: confirmed.',
  ]);
  assert.equal(path(chatId).at(-1).siblingCount, 1);
});

test('CHAT-01: the first question can be edited too', async () => {
  const { chatId } = await twoTurnChat();
  await say(chatId, 'user', 'How many earned leaves do I get?', {
    userMessageId: crypto.randomUUID(),
    parentId: null,
  });
  await say(chatId, 'assistant', '15 earned leaves a year.');
  assert.deepEqual(texts(chatId), ['How many earned leaves do I get?', '15 earned leaves a year.']);
  assert.equal(path(chatId)[0].siblingCount, 2);
});

test('CHAT-03: a branch keeps its parent context and never changes the source', async () => {
  const { chatId, a1 } = await twoTurnChat();
  const before = JSON.stringify(path(chatId));
  const branch = history.forkConversation(chatId, a1.id, owner);
  assert.deepEqual(
    branch.messages.map((m) => m.content),
    ['How many casual leaves do I get?', '12 casual leaves a year.'],
  );
  assert.notEqual(branch.messages[0].id, path(chatId)[0].id, 'the branch has its own messages');

  await history.appendHistory(
    { conversationId: branch.id, role: 'user', content: 'What about maternity leave?' },
    owner,
  );
  await history.appendHistory(
    { conversationId: branch.id, role: 'assistant', content: '26 weeks.' },
    owner,
  );
  assert.deepEqual(texts(branch.id).slice(-2), ['What about maternity leave?', '26 weeks.']);
  assert.equal(JSON.stringify(path(chatId)), before, 'the source conversation is untouched');
});

test('feedback, archive and export work on the shown path and only for the owner', async () => {
  const { chatId, a1, q2 } = await twoTurnChat();
  await say(chatId, 'user', 'Edited question two', {
    userMessageId: crypto.randomUUID(),
    parentId: a1.id,
  });
  await say(chatId, 'assistant', 'Edited answer two');

  assert.equal(history.setMessageFeedback(a1.id, owner, { rating: 'up' }), 'up');
  assert.equal(path(chatId)[1].feedback, 'up');
  assert.equal(history.setMessageFeedback(a1.id, owner, { rating: null }), null);
  assert.equal(path(chatId)[1].feedback, null);
  assert.throws(() => history.setMessageFeedback(a1.id, stranger, { rating: 'down' }), /not found/);

  const md = history.exportConversation(chatId, owner, 'md').body;
  assert.match(md, /Edited answer two/);
  assert.doesNotMatch(md, /10 sick leaves/, 'other versions are not exported');
  const json = JSON.parse(history.exportConversation(chatId, owner, 'json').body);
  assert.equal(json.messages.length, 4);

  await history.updateConversation(chatId, owner, { isArchived: true });
  assert.ok(
    !(await history.getConversations(owner)).some((c) => c.id === chatId),
    'archived chats are hidden',
  );
  assert.ok(
    (await history.getConversations(owner, { includeArchived: true })).some((c) => c.id === chatId),
  );

  assert.throws(() => history.switchBranch(chatId, q2.id, stranger), /Conversation not found/);
  assert.throws(() => history.forkConversation(chatId, q2.id, stranger), /Conversation not found/);
  assert.throws(() => history.exportConversation(chatId, stranger), /Conversation not found/);
  const other = await twoTurnChat();
  await assert.rejects(
    say(chatId, 'user', 'x', { parentId: other.a1.id }),
    /Message not found in this conversation/,
    'a parent from another chat is rejected',
  );
});

test('emoji reactions: one per user per message, owner only, allowlisted', async () => {
  const { chatId, a1 } = await twoTurnChat();
  assert.equal(history.setMessageReaction(a1.id, owner, '🎉'), '🎉');
  assert.equal(path(chatId)[1].reaction, '🎉');
  assert.equal(history.setMessageReaction(a1.id, owner, '❤️'), '❤️', 'a new emoji replaces the old');
  assert.equal(path(chatId)[1].reaction, '❤️');
  assert.equal(history.setMessageReaction(a1.id, owner, null), null);
  assert.equal(path(chatId)[1].reaction, null);
  assert.throws(() => history.setMessageReaction(a1.id, owner, '<script>'), /Unsupported reaction/);
  assert.throws(() => history.setMessageReaction(a1.id, stranger, '👍'), /not found/);
});

test('cross-chat recall links text chats only, never chats with uploaded documents', async () => {
  const text = await twoTurnChat();
  const withDocs = await twoTurnChat();
  db.prepare(
    `INSERT INTO documents (id, userId, name, purpose, conversationId, createdAt)
     VALUES (?, ?, 'policy.pdf', 'attachment', ?, ?)`,
  ).run(crypto.randomUUID(), owner, withDocs.chatId, new Date().toISOString());
  const current = crypto.randomUUID();
  const ids = history.recentOtherChats(owner, current).map((c) => c.id);
  assert.ok(ids.includes(text.chatId), 'a text chat is offered');
  assert.ok(!ids.includes(withDocs.chatId), 'a document chat is not');
});
