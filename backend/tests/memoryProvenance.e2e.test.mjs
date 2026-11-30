// MEM-01 / MEM-02 acceptance tests (Enterprise Architecture Blueprint §13): a fact from an earlier
// chat is retrieved in a new chat with the conversation and message it came from; contradicting
// facts are never merged silently. Real schema and memory manager on a temporary database.
import '../test/helpers/isolatedAppData.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

const { db } = await import('../src/services/db.js');
const { registerUser } = await import('../src/services/authService.js');
const { appendHistory } = await import('../src/services/historyService.js');
const { MemoryManager } = await import('../src/memory/MemoryManager.js');

const memory = new MemoryManager(db);
const owner = (await registerUser('memory-owner', 'Owner', 'correct horse 12')).id;
const stranger = (await registerUser('memory-stranger', 'Stranger', 'correct horse 13')).id;

/** One user turn as chat.js handles it: the message is saved, then facts are extracted from it. */
async function say(conversationId, text) {
  const messageId = crypto.randomUUID();
  await appendHistory(
    { conversationId, role: 'user', content: text, userMessageId: messageId },
    owner,
  );
  const outcomes = memory.processUserMessage({
    userId: owner,
    message: text,
    conversationId,
    messageId,
  });
  return { messageId, outcomes };
}
const longTerm = (key) => memory.longTerm.getLongTermMemories(owner).find((m) => m.key === key);
const recall = (message, conversationId) =>
  memory.retriever.retrieve({ userId: owner, conversationId, message }).context.longTerm;

test('MEM-01: an earlier project decision is recalled in a new chat with its provenance', async () => {
  const planning = crypto.randomUUID();
  const { messageId } = await say(planning, 'Remember that the billing project uses PostgreSQL 16');
  const saved = memory.longTerm
    .getLongTermMemories(owner)
    .find((m) => /PostgreSQL 16/.test(m.value));
  assert.equal(saved.sourceConversationId, planning);
  assert.equal(saved.sourceMessageId, messageId);
  assert.equal(saved.userCorrection, true, '"remember that" is an explicit statement');

  const later = crypto.randomUUID();
  await appendHistory({ conversationId: later, role: 'user', content: 'hi' }, owner);
  const hit = recall('Which database did we pick for the billing project?', later).find((m) =>
    /PostgreSQL 16/.test(m.value),
  );
  assert.ok(hit, 'the decision is retrieved in another chat');
  assert.equal(hit.sourceConversationId, planning);
  assert.equal(hit.sourceMessageId, messageId);
});

test('MEM-02: a contradicting inferred fact is kept as uncertain, never merged silently', async () => {
  const chatA = crypto.randomUUID();
  await say(chatA, 'I work as a data analyst at the Chennai office.');
  assert.equal(longTerm('profile.role').value, 'data analyst');

  const chatB = crypto.randomUUID();
  const { messageId, outcomes } = await say(chatB, 'I work as a project manager these days.');
  assert.equal(outcomes[0].decision, 'CONFLICT');
  const role = longTerm('profile.role');
  assert.equal(role.value, 'data analyst', 'the saved value is not overwritten');
  assert.equal(role.status, 'uncertain');
  assert.deepEqual(
    role.alternatives.map((a) => [a.value, a.sourceConversationId, a.sourceMessageId]),
    [['project manager these days', chatB, messageId]],
  );
  // The model sees both and is told to ask.
  const profile = memory.retriever.profile(owner).find((f) => f.key === 'profile.role');
  assert.match(profile.value, /data analyst \(uncertain: .*project manager.*ask which is right/);

  // Repeating the same alternative does not pile up duplicates.
  await say(chatB, 'I work as a project manager these days.');
  assert.equal(longTerm('profile.role').alternatives.length, 1);

  // The user settles it by choosing the alternative; the old value is kept as superseded.
  const resolved = memory.longTerm.resolveConflict(owner, role.id, {
    useVersionId: role.alternatives[0].id,
  }).memory;
  assert.deepEqual(
    [resolved.value, resolved.status, resolved.userCorrection],
    ['project manager these days', 'active', true],
  );
  assert.equal(resolved.sourceConversationId, chatB, 'provenance follows the chosen value');
  const history = db
    .prepare(
      'SELECT value, status FROM long_term_memory_versions WHERE memory_id = ? ORDER BY created_at, rowid',
    )
    .all(role.id);
  assert.deepEqual(history.map((v) => v.status).sort(), ['accepted', 'superseded']);
  assert.ok(history.some((v) => v.value === 'data analyst' && v.status === 'superseded'));
});

test('MEM-02: an explicit correction wins over inferred facts and keeps the old value', async () => {
  const chat = crypto.randomUUID();
  await say(chat, 'My favourite city is Madurai.');
  await say(chat, 'Remember that my favourite city is Chennai');
  const city = longTerm('preference.favorite_city');
  assert.deepEqual(
    [city.value, city.status, city.userCorrection],
    ['Favourite city: Chennai', 'active', true],
  );

  // A later inferred statement does not unsettle a user correction.
  const { outcomes } = await say(chat, 'My favourite city is Coimbatore.');
  assert.equal(outcomes[0].decision, 'CONFLICT');
  const after = longTerm('preference.favorite_city');
  assert.equal(after.value, 'Favourite city: Chennai');
  assert.equal(after.status, 'active', 'a correction is preferred over an inferred candidate');
  assert.equal(after.alternatives.length, 1, 'the other statement is still kept, not dropped');

  // Keeping the current value closes the alternative.
  const kept = memory.longTerm.resolveConflict(owner, after.id).memory;
  assert.deepEqual([kept.value, kept.alternatives.length], ['Favourite city: Chennai', 0]);
});

test('memories and their alternatives stay private to their owner', async () => {
  const role = longTerm('profile.role');
  assert.throws(() => memory.longTerm.resolveConflict(stranger, role.id), /not found/i);
  assert.ok(!memory.longTerm.getLongTermMemories(stranger).length);
});
