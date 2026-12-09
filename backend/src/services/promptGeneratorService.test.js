import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

// Isolate DB and uploads in a temporary directory before importing config/db/services.
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'chanakya-promptgen-test-'));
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

test('Prompt engine formats all 5 platforms and matches reference ChatGPT layout', () => {
  assert.equal(PLATFORMS.length, 5);
  assert.deepEqual(
    PLATFORMS.map((p) => p.name),
    ['ChatGPT', 'Gemini', 'Google AI Studio', 'Claude', 'Microsoft Copilot'],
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
  assert.ok(populated.includes('## Constraints\n- Keep it concise\n- Include 1 hands-on exercise'));
  assert.ok(populated.includes('## Example\nInput: Topic -> Output: Outline'));
  assert.ok(populated.includes('## Output Format\nBullet points'));
  assert.ok(populated.endsWith('Tone: Professional.'));

  const preview = compactPromptPreview(populated);
  assert.ok(preview.startsWith('You are a Training Instructor. ## Task learn llm ## Context within one day'));

  const claude = buildPrompt('claude', {
    role: 'Software Engineer',
    task: 'Audit this code',
    tone: 'Technical',
  });
  assert.ok(claude.includes('<role>') && claude.includes('<task>') && claude.includes('<tone>Technical</tone>'));

  const gemini = buildPrompt('gemini', { role: 'Analyst', task: 'Summarize report', tone: 'Formal' });
  assert.ok(gemini.includes('Act as an Analyst.') && gemini.includes('Goal:\nSummarize report'));

  const copilot = buildPrompt('microsoft_copilot', {
    role: 'Writer',
    task: 'Draft memo',
    context: 'Q4 launch',
    tone: 'Friendly',
  });
  assert.ok(copilot.includes('Goal: Draft memo') && copilot.includes('Expectations:'));
});

test('PromptGeneratorService seeds defaults, enforces user isolation, CRUD, export/import, and reset', () => {
  const userA = seedUser('alice');
  const userB = seedUser('bob');

  const initial = getPromptState(userA);
  assert.equal(initial.categories.length, DEFAULT_CATEGORIES.length);
  assert.equal(initial.templates.length, DEFAULT_TEMPLATES.length);
  assert.equal(initial.stats.promptsGenerated, 0);
  assert.equal(initial.stats.templatesCount, 6);
  assert.equal(initial.stats.categoriesCount, 5);

  // Save history items & verify per-platform dashboard stats
  const h1 = savePromptHistory(userA, {
    platform: 'chatgpt',
    category: 'Training & Education',
    role: 'Training Instructor',
    task: 'Create a 45-minute lesson plan',
    generatedPrompt: 'You are a Training Instructor.\n\n## Task\nCreate a 45-minute lesson plan',
    tone: 'Professional',
  });
  const h2 = savePromptHistory(userA, {
    platform: 'chatgpt',
    category: 'Training & Education',
    role: 'Training Instructor',
    task: 'learn llm',
    generatedPrompt: 'You are a Training Instructor.\n\n## Task\nlearn llm',
    tone: 'Professional',
  });
  assert.ok(h1.id && h2.id);

  const afterHistory = getPromptState(userA);
  assert.equal(afterHistory.stats.promptsGenerated, 2);
  assert.equal(afterHistory.stats.usageByPlatform.chatgpt, 2);
  assert.equal(afterHistory.stats.usageByPlatform.gemini, 0);

  // User B is completely isolated from User A
  const stateB = getPromptState(userB);
  assert.equal(stateB.stats.promptsGenerated, 0);
  assert.throws(() => deleteHistoryItem(userB, h1.id), /not found/i);

  // Category CRUD + cascade rename
  const cat = createCategory(userA, {
    name: 'Legal Ops',
    description: 'Contracts and compliance',
    color: '#ef4444',
  });
  const tpl = createTemplate(userA, {
    name: 'NDA Review',
    platform: 'claude',
    category: 'Legal Ops',
    role: 'Legal & Compliance Advisor',
    task: 'Review mutual NDA clauses',
    tone: 'Formal',
  });
  assert.throws(() => updateTemplate(userB, tpl.id, { name: 'Hijack' }), /not found/i);
  assert.throws(() => deleteTemplate(userB, tpl.id), /not found/i);
  assert.throws(() => deleteCategory(userB, cat.id), /not found/i);

  updateCategory(userA, cat.id, { name: 'Legal & Policy' });
  const afterRename = getPromptState(userA);
  const renamedTpl = afterRename.templates.find((t) => t.id === tpl.id);
  assert.equal(renamedTpl.category, 'Legal & Policy');

  // Export & import into User B
  const exported = exportPromptData(userA);
  assert.equal(exported.history.length, 2);
  const importResult = importPromptData(userB, exported, 'merge');
  assert.equal(importResult.imported.history, 2);
  assert.equal(importResult.state.stats.promptsGenerated, 2);

  // Cleanup / reset
  deleteHistoryItem(userA, h1.id);
  assert.equal(getPromptState(userA).stats.promptsGenerated, 1);
  clearPromptHistory(userA);
  assert.equal(getPromptState(userA).stats.promptsGenerated, 0);

  deleteTemplate(userA, tpl.id);
  deleteCategory(userA, cat.id);
  const reset = resetPromptDefaults(userB, { clearHistory: true });
  assert.equal(reset.stats.categoriesCount, 5);
  assert.equal(reset.stats.templatesCount, 6);
  assert.equal(reset.stats.promptsGenerated, 0);
});

test('extractPromptAttachment extracts CSV/text files and cleans up temporary upload', async () => {
  const samplePath = path.join(tmpRoot, 'notes.csv');
  fs.writeFileSync(samplePath, 'Name,Role,Score\nAsha,Engineer,95\nVikram,Analyst,89\n', 'utf8');

  const extracted = await extractPromptAttachment({
    filePath: samplePath,
    originalName: 'notes.csv',
    mimeType: 'text/csv',
    size: fs.statSync(samplePath).size,
  });

  assert.equal(extracted.name, 'notes.csv');
  assert.ok(extracted.text.includes('Asha'));
  assert.ok(extracted.text.includes('Vikram'));
  assert.equal(fs.existsSync(samplePath), false, 'Temporary file must be deleted after extraction');
});

test.after(() => {
  try {
    db.close();
  } catch {
    // ignore
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});
