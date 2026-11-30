import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { db } from './db.js';
import { appendHistory, getConversations, switchBranch } from './historyService.js';
import { isAllowedLocalOrigin, isLoopbackHost } from '../middleware/localOrigin.js';
import { isValidUuid } from '../lib/validateUuid.js';

function createTempUser() {
  const id = crypto.randomUUID();
  const username = `audit_user_${id.slice(0, 8)}`;
  const now = new Date().toISOString();
  db.prepare(
    'INSERT INTO users (id, username, displayName, passwordHash, salt, createdAt) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(id, username, 'Audit Tester', 'hash', 'salt', now);
  return { id, username };
}

function cleanupUser(userId) {
  db.prepare('DELETE FROM messages WHERE chatId IN (SELECT id FROM chats WHERE userId = ?)').run(userId);
  db.prepare('DELETE FROM chats WHERE userId = ?').run(userId);
  db.prepare('DELETE FROM users WHERE id = ?').run(userId);
}

test('appendHistory with regenerate=true tolerates whitespace/attachment adjustments and branches sibling answers', async () => {
  const user = createTempUser();
  try {
    const conversationId = crypto.randomUUID();
    const userMessageId = crypto.randomUUID();

    // 1. Original turn (with trailing whitespace in saved content)
    await appendHistory(
      {
        conversationId,
        role: 'user',
        content: '  Explain enterprise RAG security  ',
        userMessageId,
      },
      user.id,
    );
    const firstAnswer = await appendHistory(
      {
        conversationId,
        role: 'assistant',
        content: 'First answer version.',
      },
      user.id,
    );

    // 2. Regenerate turn where client sends trimmed message and empty attachmentIds
    const reusedUser = await appendHistory(
      {
        conversationId,
        role: 'user',
        content: 'Explain enterprise RAG security',
        userMessageId,
        regenerate: true,
        attachmentIds: [],
      },
      user.id,
    );
    assert.equal(reusedUser.id, userMessageId);

    const secondAnswer = await appendHistory(
      {
        conversationId,
        role: 'assistant',
        content: 'Second regenerated answer version with deeper audit details.',
      },
      user.id,
    );
    assert.notEqual(secondAnswer.id, firstAnswer.id);
    assert.equal(secondAnswer.siblingCount, 2);
    assert.equal(secondAnswer.siblingIndex, 1);

    // 3. Verify active branch shows second answer and can switch back to first answer
    const chats = await getConversations(user.id);
    const chat = chats.find((c) => c.id === conversationId);
    assert.ok(chat);
    assert.equal(chat.messages.length, 2);
    assert.equal(chat.messages[1].id, secondAnswer.id);

    const switchedMessages = switchBranch(conversationId, firstAnswer.id, user.id);
    assert.equal(switchedMessages[1].id, firstAnswer.id);
  } finally {
    cleanupUser(user.id);
  }
});

test('localOrigin and UUID guards block external origins and malformed IDs', () => {
  assert.equal(isLoopbackHost('127.0.0.1:3001'), true);
  assert.equal(isLoopbackHost('localhost:3001'), true);
  assert.equal(isLoopbackHost('evil.example.com'), false);

  assert.equal(
    isAllowedLocalOrigin('http://localhost:5173', {
      frontendOrigin: 'http://localhost:5173',
      desktop: false,
      localPort: 3001,
    }),
    true,
  );
  assert.equal(
    isAllowedLocalOrigin('https://attacker.example.com', {
      frontendOrigin: 'http://localhost:5173',
      desktop: false,
      localPort: 3001,
    }),
    false,
  );

  assert.equal(isValidUuid(crypto.randomUUID()), true);
  assert.equal(isValidUuid('../etc/passwd'), false);
  assert.equal(isValidUuid('temp-id-123'), false);
});
