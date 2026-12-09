import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'thinking-level-root-'));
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
      // Simulate real Ollama 400 error if `think` is sent to a non-thinking model.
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
const { buildContextSignature } = await import('../optimization/ResponseCache.js');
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

test('validateModelPreferences supports low/medium/high globally and per-model while preserving legacy boolean contracts', () => {
  const models = [
    { id: 'qwen3.5:9b', capabilities: ['completion', 'tools', 'thinking'], size: 6e9 },
    { id: 'phi4-mini:latest', capabilities: ['completion', 'tools'], size: 2.5e9 },
  ];

  assert.equal(validateModelPreferences({ thinking: false }, models).thinkingLevel, 'low');
  assert.equal(validateModelPreferences({ thinking: false }, models).thinking, false);
  assert.equal(validateModelPreferences({ thinking: true }, models).thinkingLevel, 'medium');
  assert.equal(validateModelPreferences({ thinkingLevel: 'high' }, models).thinking, true);
  assert.equal(validateModelPreferences({ thinkingLevel: 'low' }, models).thinking, false);

  const perModel = validateModelPreferences(
    {
      thinkingLevel: 'medium',
      modelThinkingLevels: {
        auto: 'low',
        'qwen3.5:9b': 'high',
        'phi4-mini:latest': 'high',
      },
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
  assert.throws(
    () => validateModelPreferences({ modelThinkingLevels: { 'phi4-mini:latest': 'ultra' } }, models),
    /Thinking level/,
  );
});

test('resolveThinkingLevel and selectModelRoute honor per-model levels for every model', () => {
  const models = [
    { id: 'qwen3.5:9b', capabilities: ['completion', 'tools', 'thinking'], size: 6e9 },
    { id: 'phi4-mini:latest', capabilities: ['completion', 'tools'], size: 2.5e9 },
  ];
  const prefs = {
    ...DEFAULT_MODEL_PREFERENCES,
    thinkingLevel: 'medium',
    modelThinkingLevels: {
      auto: 'low',
      'qwen3.5:9b': 'high',
      'phi4-mini:latest': 'high',
    },
  };

  assert.equal(resolveThinkingLevel({ preferences: prefs, modelId: 'qwen3.5:9b', automatic: true }), 'low');
  assert.equal(resolveThinkingLevel({ preferences: prefs, modelId: 'phi4-mini:latest', automatic: false }), 'high');
  assert.equal(resolveThinkingLevel({ preferences: prefs, modelId: 'phi4-mini:latest', requestedLevel: 'low' }), 'low');

  const routePhi = selectModelRoute({
    models,
    preferences: { ...prefs, generalModel: 'phi4-mini:latest' },
  });
  assert.equal(routePhi.model, 'phi4-mini:latest');
  assert.equal(routePhi.thinkingLevel, 'high');
  assert.equal(routePhi.thinking, true);

  const routeAuto = selectModelRoute({ models, preferences: prefs });
  assert.equal(routeAuto.thinkingLevel, 'low');
  assert.equal(routeAuto.thinking, false);
});

test('low / medium / high measurably change effectiveThink, prompt guidance, token budgets, verification, and cache keys', () => {
  // Thinking model native control
  assert.deepEqual(
    resolveEffectiveThink({ level: 'low', capabilities: ['completion', 'thinking'], isSimpleDirect: false }),
    { effort: 'low', supportsThinking: true, sendThink: false, effectiveThink: false, headroom: 0 },
  );
  assert.deepEqual(
    resolveEffectiveThink({ level: 'medium', capabilities: ['completion', 'thinking'], isSimpleDirect: true }),
    { effort: 'medium', supportsThinking: true, sendThink: false, effectiveThink: false, headroom: 0 },
  );
  assert.equal(
    resolveEffectiveThink({ level: 'medium', capabilities: ['completion', 'thinking'], isSimpleDirect: false }).headroom,
    640,
  );
  assert.equal(
    resolveEffectiveThink({ level: 'high', capabilities: ['completion', 'thinking'], isSimpleDirect: true }).sendThink,
    true,
  );
  assert.equal(
    resolveEffectiveThink({ level: 'high', capabilities: ['completion', 'thinking'], isSimpleDirect: true }).headroom,
    1280,
  );

  // Non-thinking model never sends `think` to Ollama
  for (const level of ['low', 'medium', 'high']) {
    const plan = resolveEffectiveThink({ level, capabilities: ['completion', 'tools'] });
    assert.equal(plan.sendThink, undefined);
    assert.equal(plan.headroom, 0);
  }

  // Prompt guidance differs across levels for every model
  assert.match(thinkingPromptGuidance('low', { supportsThinking: false }), /LOW/i);
  assert.equal(thinkingPromptGuidance('medium', { supportsThinking: false }), '');
  assert.match(thinkingPromptGuidance('high', { supportsThinking: false }), /HIGH/i);

  // Token budgets scale monotonically low < medium < high
  const lowB = calculateTokenBudget({ intent: 'GENERAL_QA', complexity: 'NORMAL', thinkingLevel: 'low' });
  const medB = calculateTokenBudget({ intent: 'GENERAL_QA', complexity: 'NORMAL', thinkingLevel: 'medium' });
  const highB = calculateTokenBudget({ intent: 'GENERAL_QA', complexity: 'NORMAL', thinkingLevel: 'high' });
  assert.ok(lowB.maxOutputTokens < medB.maxOutputTokens, `${lowB.maxOutputTokens} < ${medB.maxOutputTokens}`);
  assert.ok(medB.maxOutputTokens < highB.maxOutputTokens, `${medB.maxOutputTokens} < ${highB.maxOutputTokens}`);
  assert.ok(lowB.inferenceOptions.temperature < medB.inferenceOptions.temperature);

  // Verification adapts per level
  assert.equal(decideVerificationMode({ intent: 'GENERAL_QA', complexity: 'COMPLEX', thinkingLevel: 'low' }).mode, VERIFICATION_MODES.NONE);
  assert.equal(decideVerificationMode({ intent: 'GENERAL_QA', complexity: 'NORMAL', thinkingLevel: 'medium' }).mode, VERIFICATION_MODES.SELF_CHECK);
  assert.equal(decideVerificationMode({ intent: 'GENERAL_QA', complexity: 'NORMAL', thinkingLevel: 'high' }).mode, VERIFICATION_MODES.LIGHTWEIGHT);
  assert.equal(decideVerificationMode({ intent: 'GENERAL_QA', complexity: 'SIMPLE', thinkingLevel: 'high' }).mode, VERIFICATION_MODES.SELF_CHECK);

  // Cache signatures stay isolated between low, medium, high
  const sigLow = buildContextSignature({ userId: 'u', model: 'm', thinking: false, thinkingLevel: 'low' });
  const sigMed = buildContextSignature({ userId: 'u', model: 'm', thinking: true, thinkingLevel: 'medium' });
  const sigHigh = buildContextSignature({ userId: 'u', model: 'm', thinking: true, thinkingLevel: 'high' });
  assert.equal(new Set([sigLow, sigMed, sigHigh]).size, 3);

  // Greeting with "today" stays DIRECT instead of launching WEB_RAG_VERIFY
  const greet = analyzeQueryDeterministic('how are you today');
  assert.equal(greet.workflow, 'DIRECT');
  assert.equal(greet.freshnessRequired, false);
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

test('E2E /api/chat: thinking model (qwen3.5:9b) changes think, num_predict, temperature, and prompt across low/medium/high', async () => {
  modelPreferencesRepository().save(userId, {
    ...DEFAULT_MODEL_PREFERENCES,
    generalModel: 'qwen3.5:9b',
    agentModels: {},
    modelThinkingLevels: {},
  });

  const captured = {};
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
    captured[level] = chatCalls[0];
  }

  assert.equal(captured.low.think, false);
  assert.equal(captured.medium.think, false, 'simple query at medium skips hidden thinking to avoid CPU stalls');
  assert.equal(captured.high.think, true, 'explicit high engages full native thinking even on simple queries');

  assert.ok(captured.low.options.num_predict < captured.medium.options.num_predict);
  assert.ok(captured.medium.options.num_predict < captured.high.options.num_predict);
  assert.match(captured.low.messages[0].content, /THINKING LEVEL: LOW/);
  assert.match(captured.high.messages[0].content, /THINKING LEVEL: HIGH/);
});

test('E2E /api/chat: non-thinking model (phi4-mini) works cleanly across low/medium/high without sending `think` and changes real request options & prompt', async () => {
  modelPreferencesRepository().save(userId, {
    ...DEFAULT_MODEL_PREFERENCES,
    generalModel: 'phi4-mini:latest',
    agentModels: {},
    modelThinkingLevels: {},
  });

  const captured = {};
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
    assert.equal(chatCalls[0].think, undefined, 'never sends unsupported `think` to phi4-mini');
    captured[level] = chatCalls[0];
  }

  assert.ok(captured.low.options.num_predict < captured.medium.options.num_predict);
  assert.ok(captured.medium.options.num_predict < captured.high.options.num_predict);
  assert.ok(captured.low.options.temperature < captured.high.options.temperature);
  assert.match(captured.low.messages[0].content, /THINKING LEVEL: LOW/);
  assert.doesNotMatch(captured.medium.messages[0].content, /THINKING LEVEL:/);
  assert.match(captured.high.messages[0].content, /THINKING LEVEL: HIGH/);
});
