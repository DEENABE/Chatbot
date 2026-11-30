import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-chat-rag-learning-'));
process.env.APP_DATA_PATH = tmpDir;

const { db } = await import('./db.js');
const { appendHistory, setMessageFeedback } = await import('./historyService.js');
const {
  learnFromFeedback,
  listLearningRules,
  deleteLearningRule,
  buildFeedbackLearningContext,
  extractTopicKeywords,
} = await import('./feedbackLearningService.js');

test('self-learning engine learns from live thumbs-down reasons, custom notes, and thumbs-up style', async () => {
  const userId = crypto.randomUUID();
  const chatId = crypto.randomUUID();
  const now = new Date().toISOString();
  db.prepare(
    'INSERT INTO users (id, username, passwordHash, salt, createdAt) VALUES (?, ?, ?, ?, ?)',
  ).run(userId, 'learner', 'hash', 'salt', now);

  await appendHistory(
    { conversationId: chatId, role: 'user', content: 'Explain quarterly revenue forecast for Chennai region' },
    userId,
  );
  const a1 = await appendHistory(
    {
      conversationId: chatId,
      role: 'assistant',
      content: 'Revenue was high across the board. '.repeat(60),
    },
    userId,
  );

  // Thumbs down with chip + custom guidance
  setMessageFeedback(a1.id, userId, {
    rating: 'down',
    comment: 'Too verbose — Always show numbers in a bullet summary first',
  });
  const res1 = learnFromFeedback({
    userId,
    messageId: a1.id,
    rating: 'down',
    comment: 'Too verbose — Always show numbers in a bullet summary first',
  });
  assert.ok(res1.learnedSummary?.startsWith('AI learned:'));
  assert.ok(res1.totalLessons >= 2);

  // Prompt built for a related follow-up query includes both learned length & custom guidance
  const prompt = buildFeedbackLearningContext(userId, 'Show quarterly revenue forecast breakdown');
  assert.ok(prompt.includes('ADAPTIVE SELF-LEARNING FROM USER FEEDBACK'));
  assert.ok(prompt.includes('concise'));
  assert.ok(prompt.includes('Always show numbers in a bullet summary first'));

  // Thumbs up on a table response reinforces table preference
  await appendHistory(
    { conversationId: chatId, role: 'user', content: 'Compare Q1 and Q2' },
    userId,
  );
  const a2 = await appendHistory(
    {
      conversationId: chatId,
      role: 'assistant',
      content: '| Quarter | Revenue |\n| --- | --- |\n| Q1 | 10L |\n| Q2 | 12L |',
    },
    userId,
  );
  const res2 = learnFromFeedback({ userId, messageId: a2.id, rating: 'up' });
  assert.ok(res2.learnedSummary?.includes('tables'));

  // Removing rating removes rules tied to that message
  const beforeCount = listLearningRules(userId).length;
  learnFromFeedback({ userId, messageId: a2.id, rating: null });
  const afterRules = listLearningRules(userId);
  assert.equal(afterRules.length, beforeCount - 1);

  // Deleting a single rule works
  deleteLearningRule(afterRules[0].id, userId);
  assert.equal(listLearningRules(userId).length, afterRules.length - 1);

  // Topic keyword extraction ignores stopwords
  const kw = extractTopicKeywords('Explain the quarterly revenue forecast for Chennai');
  assert.ok(kw.includes('quarterly') && kw.includes('revenue') && kw.includes('chennai'));
  assert.ok(!kw.includes('the') && !kw.includes('explain'));

  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
