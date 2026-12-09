import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'thinking-level-docchat-'));
process.env.APP_DATA_PATH = dataDir;
process.env.OPT_MIN_CTX = '2048';
delete process.env.OPT_MIN_OUTPUT_TOKENS;

const chatCalls = [];
const ollama = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    const body = raw ? JSON.parse(raw) : {};
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          models: [
            { name: 'qwen3.5:9b', size: 6.6e9, digest: 'd1', details: { family: 'qwen35', parameter_size: '9B' } },
            { name: 'qwen3:14b', size: 9.3e9, digest: 'd2', details: { family: 'qwen3', parameter_size: '14B' } },
            { name: 'phi4-mini:latest', size: 2.5e9, digest: 'd3', details: { family: 'phi3', parameter_size: '3.8B' } },
          ],
        }),
      );
    }
    if (req.url === '/api/show') {
      const caps =
        body.model === 'phi4-mini:latest'
          ? ['completion', 'tools']
          : ['completion', 'tools', 'thinking'];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          capabilities: caps,
          details: { family: body.model.startsWith('phi4') ? 'phi3' : 'qwen3' },
          model_info: { 'general.context_length': 32768 },
        }),
      );
    }
    if (req.url === '/api/ps') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ models: [] }));
    }
    if (req.url === '/api/chat') {
      if (body.model === 'phi4-mini:latest' && body.think !== undefined) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: `"${body.model}" does not support thinking` }));
      }
      chatCalls.push(body);
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.write(JSON.stringify({ message: { role: 'assistant', content: `Reply from ${body.model}` }, done: false }) + '\n');
      return res.end(JSON.stringify({ message: { role: 'assistant', content: '' }, done: true, eval_count: 10, prompt_eval_count: 40 }) + '\n');
    }
    res.writeHead(404);
    res.end();
  });
});
await new Promise((resolve) => ollama.listen(0, '127.0.0.1', resolve));
process.env.OLLAMA_URL = `http://127.0.0.1:${ollama.address().port}`;

const {
  resolveEffectiveThink,
  resolveThinkingLevel,
  thinkingPromptGuidance,
} = await import('./thinkingLevel.js');
const {
  DEFAULT_MODEL_PREFERENCES,
  modelPreferencesRepository,
  selectModelRoute,
  validateModelPreferences,
} = await import('./modelRouter.js');
const { calculateTokenBudget } = await import('../optimization/TokenBudgetManager.js');
const { decideVerificationMode, VERIFICATION_MODES } = await import('../optimization/AdaptiveVerification.js');
const { analyzeQueryDeterministic } = await import('../orchestration/queryAnalyzer.js');
const { default: express } = await import('express');
const { chatRouter } = await import('../routes/chat.js');
const { db } = await import('./db.js');
const { createSession } = await import('./sessionService.js');

const userId = crypto.randomUUID();
db.prepare("INSERT INTO users (id, username, displayName, passwordHash, salt) VALUES (?, 'tluser', 'TL', 'x', 'y')").run(userId);
const { token } = createSession(userId);

const app = express();
app.use(express.json({ limit: '2mb' }));
app.use('/api/chat', chatRouter);
const server = await new Promise((resolve) => {
  const s = app.listen(0, '127.0.0.1', () => resolve(s));
});
const base = `http://127.0.0.1:${server.address().port}`;

test.after(() => {
  server.closeAllConnections?.();
  server.close();
  ollama.closeAllConnections?.();
  ollama.close();
  try { db.close(); } catch {}
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
});

test('doc-chat-rag: validateModelPreferences supports low/medium/high globally and per-model', () => {
  const models = [
    { id: 'qwen3.5:9b', capabilities: ['completion', 'tools', 'thinking'], size: 6e9 },
    { id: 'phi4-mini:latest', capabilities: ['completion', 'tools'], size: 2.5e9 },
  ];

  assert.equal(validateModelPreferences({ thinking: false }, models).thinkingLevel, 'low');
  assert.equal(validateModelPreferences({ thinkingLevel: 'high' }, models).thinking, true);
  assert.equal(validateModelPreferences({ thinkingLevel: 'low' }, models).thinking, false);

  const perModel = validateModelPreferences(
    {
      thinkingLevel: 'medium',
      modelThinkingLevels: { auto: 'low', 'qwen3.5:9b': 'high', 'phi4-mini:latest': 'high' },
    },
    models,
  );
  assert.deepEqual(perModel.modelThinkingLevels, {
    auto: 'low',
    'qwen3.5:9b': 'high',
    'phi4-mini:latest': 'high',
  });
  assert.throws(() => validateModelPreferences({ thinking: 'yes' }, models), /Thinking/);
  assert.throws(() => validateModelPreferences({ thinkingLevel: 'turbo' }, models), /Thinking level/);
});

test('doc-chat-rag: low / medium / high scale routing, budgets, verification, and greeting safety', () => {
  const models = [
    { id: 'qwen3.5:9b', capabilities: ['completion', 'tools', 'thinking'], size: 6e9 },
    { id: 'phi4-mini:latest', capabilities: ['completion', 'tools'], size: 2.5e9 },
  ];
  const prefs = {
    ...DEFAULT_MODEL_PREFERENCES,
    modelThinkingLevels: { auto: 'low', 'phi4-mini:latest': 'high' },
  };
  assert.equal(resolveThinkingLevel({ preferences: prefs, modelId: 'phi4-mini:latest', automatic: false }), 'high');
  assert.equal(selectModelRoute({ models, preferences: { ...prefs, generalModel: 'phi4-mini:latest' } }).thinkingLevel, 'high');
  assert.equal(selectModelRoute({ models, preferences: prefs }).thinkingLevel, 'low');

  const lowB = calculateTokenBudget({ intent: 'GENERAL_QA', complexity: 'NORMAL', thinkingLevel: 'low' });
  const medB = calculateTokenBudget({ intent: 'GENERAL_QA', complexity: 'NORMAL', thinkingLevel: 'medium' });
  const highB = calculateTokenBudget({ intent: 'GENERAL_QA', complexity: 'NORMAL', thinkingLevel: 'high' });
  assert.ok(lowB.maxOutputTokens < medB.maxOutputTokens && medB.maxOutputTokens < highB.maxOutputTokens);

  assert.equal(decideVerificationMode({ intent: 'GENERAL_QA', complexity: 'COMPLEX', thinkingLevel: 'low' }).mode, VERIFICATION_MODES.NONE);
  assert.equal(decideVerificationMode({ intent: 'GENERAL_QA', complexity: 'NORMAL', thinkingLevel: 'high' }).mode, VERIFICATION_MODES.LIGHTWEIGHT);

  assert.equal(resolveEffectiveThink({ level: 'high', capabilities: ['completion', 'tools'] }).sendThink, undefined);
  assert.match(thinkingPromptGuidance('low', { supportsThinking: false }), /LOW/i);
  assert.match(thinkingPromptGuidance('high', { supportsThinking: false }), /HIGH/i);
  assert.equal(analyzeQueryDeterministic('how are you today').workflow, 'DIRECT');
});

async function postChat(payload) {
  const response = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ conversationId: crypto.randomUUID(), ...payload }),
  });
  const text = await response.text();
  return {
    status: response.status,
    events: text
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line)),
  };
}

test('doc-chat-rag E2E /api/chat: thinking model (qwen3.5:9b) & non-thinking model (phi4-mini) both respond according to low/medium/high', async () => {
  // 1. Thinking-capable model
  modelPreferencesRepository().save(userId, {
    ...DEFAULT_MODEL_PREFERENCES,
    generalModel: 'qwen3.5:9b',
    agentModels: {},
    modelThinkingLevels: {},
  });
  const qwen = {};
  for (const level of ['low', 'medium', 'high']) {
    chatCalls.length = 0;
    const { status, events } = await postChat({
      message: 'What is DNS and why does it matter?',
      thinkingLevel: level,
    });
    assert.equal(status, 200);
    assert.deepEqual(events.filter((e) => e.type === 'error'), []);
    assert.equal(events.find((e) => e.type === 'route').thinkingLevel, level);
    assert.equal(chatCalls.length, 1);
    qwen[level] = chatCalls[0];
  }
  assert.equal(qwen.low.think, false);
  assert.equal(qwen.medium.think, false);
  assert.equal(qwen.high.think, true);
  assert.ok(qwen.low.options.num_predict < qwen.medium.options.num_predict);
  assert.ok(qwen.medium.options.num_predict < qwen.high.options.num_predict);

  // 2. Non-thinking model
  modelPreferencesRepository().save(userId, {
    ...DEFAULT_MODEL_PREFERENCES,
    generalModel: 'phi4-mini:latest',
    agentModels: {},
    modelThinkingLevels: {},
  });
  const phi = {};
  for (const level of ['low', 'medium', 'high']) {
    chatCalls.length = 0;
    const { status, events } = await postChat({
      message: 'Explain how HTTP caching works in web browsers.',
      thinkingLevel: level,
    });
    assert.equal(status, 200);
    assert.deepEqual(events.filter((e) => e.type === 'error'), []);
    assert.equal(events.find((e) => e.type === 'route').thinkingLevel, level);
    assert.equal(chatCalls.length, 1);
    assert.equal(chatCalls[0].think, undefined);
    phi[level] = chatCalls[0];
  }
  assert.ok(phi.low.options.num_predict < phi.medium.options.num_predict);
  assert.ok(phi.medium.options.num_predict < phi.high.options.num_predict);
  assert.match(phi.low.messages[0].content, /THINKING LEVEL: LOW/);
  assert.match(phi.high.messages[0].content, /THINKING LEVEL: HIGH/);
});
