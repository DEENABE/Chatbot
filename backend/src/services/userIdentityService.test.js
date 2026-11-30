import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-chat-rag-identity-'));
process.env.APP_DATA_PATH = tmpDir;

const { db } = await import('./db.js');
const {
  extractDirectNameUpdate,
  isNameQuestion,
  isAssistantNameQuestion,
  isAssistantNameConfirmation,
  sanitizeAssistantIdentity,
  getAccountIdentity,
  applyDirectNameUpdate,
  buildUserIdentityPrompt,
} = await import('./userIdentityService.js');

test('extractDirectNameUpdate detects direct name statements and rejects non-names', () => {
  assert.deepEqual(extractDirectNameUpdate('my name is Karthik'), {
    name: 'Karthik',
    standalone: true,
  });
  assert.deepEqual(extractDirectNameUpdate('Update my name to Priya Kumar please'), {
    name: 'Priya Kumar',
    standalone: true,
  });
  assert.deepEqual(extractDirectNameUpdate('call me Arun'), {
    name: 'Arun',
    standalone: true,
  });
  assert.deepEqual(extractDirectNameUpdate('Hi, my name is Karthik'), {
    name: 'Karthik',
    standalone: true,
  });
  assert.deepEqual(extractDirectNameUpdate('My name is Ravi, explain photosynthesis'), {
    name: 'Ravi',
    standalone: false,
  });
  // Questions and ordinary phrases should NOT trigger updates
  assert.equal(extractDirectNameUpdate('what is my name?'), null);
  assert.equal(extractDirectNameUpdate('call me later'), null);
  assert.equal(extractDirectNameUpdate('call me back tomorrow'), null);
});

test('isNameQuestion detects user name queries and isAssistantNameQuestion detects AI name queries', () => {
  assert.equal(isNameQuestion('what is my name?'), true);
  assert.equal(isNameQuestion("What's my name"), true);
  assert.equal(isNameQuestion('do you know my name?'), true);
  assert.equal(isNameQuestion('who am i?'), true);
  assert.equal(isNameQuestion('en peyar enna?'), true);
  assert.equal(isNameQuestion('what is the capital of France?'), false);
  assert.equal(isNameQuestion('what is your name'), false);

  assert.equal(isAssistantNameQuestion('what is your name'), true);
  assert.equal(isAssistantNameQuestion("What's your name?"), true);
  assert.equal(isAssistantNameQuestion('your name'), true);
  assert.equal(isAssistantNameQuestion('who are you?'), true);
  assert.equal(isAssistantNameQuestion('what is your model name'), true);
  assert.equal(isAssistantNameQuestion('un peyar enna'), true);
  assert.equal(isAssistantNameQuestion('what is my name'), false);

  assert.equal(isAssistantNameConfirmation('so today onwards your name chanakya rembember'), true);
  assert.equal(isAssistantNameConfirmation('i can change your name chanakya'), true);
  assert.equal(isAssistantNameConfirmation('your name is chanakya'), true);
  assert.equal(extractDirectNameUpdate('so today onwards your name chanakya rembember'), null);
  assert.equal(extractDirectNameUpdate('your name is chanakya'), null);

  assert.equal(
    sanitizeAssistantIdentity(
      'My name is **ChatGPT-004**, a digital assistant created by Microsoft. How can I assist you further?',
    ),
    'My name is **Chanakya**, your private on-device AI assistant. How can I assist you further?',
  );
});

test('account identity reads username/displayName, stores chat name updates in long-term memory without mutating account profile', async () => {
  const userId = crypto.randomUUID();
  const now = new Date().toISOString();
  db.prepare(
    'INSERT INTO users (id, username, displayName, passwordHash, salt, createdAt) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(userId, 'deena', 'deena', 'hash', 'salt', now);

  const before = getAccountIdentity(userId);
  assert.equal(before.preferredName, 'deena');
  assert.equal(before.memoryName, null);
  assert.ok(buildUserIdentityPrompt(before).includes('Name: deena'));

  const updated = await applyDirectNameUpdate(userId, 'dd');
  assert.equal(updated.newName, 'dd');
  assert.equal(updated.memorySaved, true);

  // Account profile in users table MUST remain untouched ("deena")
  const dbUser = db.prepare('SELECT username, displayName FROM users WHERE id = ?').get(userId);
  assert.equal(dbUser.username, 'deena');
  assert.equal(dbUser.displayName, 'deena');

  // Conversational preferredName now resolves from long-term memory ("dd")
  const after = getAccountIdentity(userId);
  assert.equal(after.preferredName, 'dd');
  assert.equal(after.memoryName, 'dd');
  assert.equal(after.username, 'deena');
  assert.equal(after.displayName, 'deena');
  assert.ok(buildUserIdentityPrompt(after).includes('Name: dd'));

  // Deleting profile.name from long-term memory cleanly falls back to the untouched account profile ("deena")
  const { memoryManager } = await import('../memory/runtime.js');
  const saved = memoryManager.longTerm.getLongTermMemories(userId).find((m) => m.key === 'profile.name');
  assert.ok(saved, 'profile.name should be saved in long-term memory');
  memoryManager.longTerm.deleteLongTermMemory(userId, saved.id);
  const afterDelete = getAccountIdentity(userId);
  assert.equal(afterDelete.memoryName, null);
  assert.equal(afterDelete.preferredName, 'deena');

  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
