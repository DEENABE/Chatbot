import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'chanakya-docrag-promptgen-test-'));
process.env.APP_DATA_PATH = tmpRoot;
process.env.DB_FILE = path.join(tmpRoot, 'test.sqlite');
process.env.UPLOAD_DIR = path.join(tmpRoot, 'uploads');

const { db } = await import('./db.js');
const {
  DEFAULT_CATEGORIES,
  DEFAULT_TEMPLATES,
  clearPromptHistory,
  createCategory,
  createTemplate,
  deleteCategory,
  deleteHistoryItem,
  deleteTemplate,
  exportPromptData,
  extractPromptAttachment,
  getPromptState,
  importPromptData,
  resetPromptDefaults,
  savePromptHistory,
  updateCategory,
  updateTemplate,
} = await import('./promptGeneratorService.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const enginePath = path.resolve(__dirname, '../../../frontend/src/prompts/promptEngine.js');
const { PLATFORMS, buildPrompt, compactPromptPreview } = await import(`file://${enginePath.replace(/\\/g, '/')}`);

function seedUser(username) {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO users (id, username, displayName, passwordHash, salt)
     VALUES (?, ?, ?, 'hash', 'salt')`,
  ).run(id, username, username);
  return id;
}

test('Prompt engine formats all 6 platforms and matches reference ChatGPT layout (doc-chat-rag)', () => {
  assert.equal(PLATFORMS.length, 6);
  assert.deepEqual(
    PLATFORMS.map((p) => p.name),
    ['HAL GPT', 'ChatGPT', 'Gemini', 'Google AI Studio', 'Claude', 'Microsoft Copilot'],
  );

  const defaultChatGpt = buildPrompt('chatgpt', { tone: 'Professional' });
  assert.equal(defaultChatGpt, 'Tone: Professional.');
  assert.equal(defaultChatGpt.length, 19);

  const populated = buildPrompt('chatgpt', {
    role: 'Training Instructor',
    task: 'learn llm',
    context: 'within one day',
    constraints: 'Keep it concise\nInclude 1 hands-on exercise',
    example: 'Input: Topic -> Output: Outline',
    outputFormat: 'Bullet points',
    tone: 'Professional',
  });
  assert.ok(populated.startsWith('You are a Training Instructor.'));
  assert.ok(populated.includes('## Task\nlearn llm'));
  assert.ok(populated.includes('## Context\nwithin one day'));
  assert.ok(compactPromptPreview(populated).includes('## Task learn llm'));
});

test('PromptGeneratorService CRUD, isolation, export/import, and extraction (doc-chat-rag)', async () => {
  const userA = seedUser('alice');
  const userB = seedUser('bob');

  const initial = getPromptState(userA);
  assert.equal(initial.categories.length, DEFAULT_CATEGORIES.length);
  assert.equal(initial.templates.length, DEFAULT_TEMPLATES.length);

  const h1 = savePromptHistory(userA, {
    platform: 'chatgpt',
    category: 'Writing',
    task: 'Summarize Q4 report',
    generatedPrompt: '## Task\nSummarize Q4 report',
  });
  assert.equal(getPromptState(userA).stats.usageByPlatform.chatgpt, 1);
  assert.throws(() => deleteHistoryItem(userB, h1.id), /not found/i);

  const cat = createCategory(userA, { name: 'Ops', description: 'Operations', color: '#10b981' });
  const tpl = createTemplate(userA, { name: 'Runbook', platform: 'hal_gpt', category: 'Ops', task: 'Write runbook' });
  updateCategory(userA, cat.id, { name: 'Operations' });
  updateTemplate(userA, tpl.id, { description: 'Updated runbook' });
  assert.equal(getPromptState(userA).templates.find((t) => t.id === tpl.id).category, 'Operations');

  const exported = exportPromptData(userA);
  const imported = importPromptData(userB, exported, 'merge');
  assert.equal(imported.imported.history, 1);

  clearPromptHistory(userA);
  deleteTemplate(userA, tpl.id);
  deleteCategory(userA, cat.id);
  const reset = resetPromptDefaults(userB, { clearHistory: true });
  assert.equal(reset.stats.categoriesCount, 5);
  assert.equal(reset.stats.templatesCount, 6);
  assert.equal(reset.stats.promptsGenerated, 0);

  const samplePath = path.join(tmpRoot, 'memo.txt');
  fs.writeFileSync(samplePath, 'Quarterly target achieved.', 'utf8');
  const extracted = await extractPromptAttachment({
    filePath: samplePath,
    originalName: 'memo.txt',
    mimeType: 'text/plain',
    size: fs.statSync(samplePath).size,
  });
  assert.equal(extracted.text, 'Quarterly target achieved.');
  assert.equal(fs.existsSync(samplePath), false);
});

test.after(() => {
  try {
    db.close();
  } catch {
    // ignore
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});
