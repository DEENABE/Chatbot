// End-to-end: query-based model routing through the real POST /api/chat (routing, SQLite history, streaming) with
// a fake local Ollama that has exactly the installed model set (four hf.co chat models + two embedding models).
// Proves: FAST/SMART turns call ONE model; SMART checks run only when the task needs them; MULTI runs two
// specialists and no judge; EXPERT runs at most three plus one cross-check; embedding models never generate;
// statuses never name models; the execution summary reaches provenance; failures fall back to ONE model.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'routing-modes-e2e-'));
process.env.APP_DATA_PATH = dataDir;
process.env.INDICTRANS_SERVICE_URL = 'http://127.0.0.1:1';
process.env.TOOL_ENGINE_SESSION_SECRET = 'e2e-test-secret-for-signing-proposals-0123456789';
process.env.ORCHESTRATOR_ANALYZER_LLM = 'off';
process.env.ORCHESTRATOR_LOG = 'off';
process.env.GPU_PROFILE = 'off';
process.env.OPT_RESPONSE_CACHE = 'off';
process.env.ORCHESTRATOR_MEMORY_BUDGET_GB = '64';
process.env.QUERY_ROUTING_ENABLED = 'true';
process.env.ORCHESTRATOR_ENABLED = 'true';
process.env.MULTI_MODEL_ENABLED = 'true';
for (const k of ['DEFAULT_MODEL', 'ORCHESTRATOR_DEFAULT_MODEL', 'FAST_MODEL', 'REASONING_MODEL', 'ORCHESTRATOR_CODING_MODEL', 'CODE_MODEL', 'ANSWER_MERGE', 'ANSWER_MERGE_MODE', 'ANSWER_MERGE_PANEL'])
  process.env[k] = '';

const QWEN35 = 'hf.co/bartowski/Qwen_Qwen3.5-9B-GGUF:Q5_K_M';
const QWEN3 = 'hf.co/Qwen/Qwen3-14B-GGUF:Q5_K_M';
const DEEPSEEK = 'hf.co/bartowski/DeepSeek-R1-Distill-Qwen-14B-GGUF:Q5_K_M';
const PHI = 'hf.co/bartowski/microsoft_Phi-4-mini-instruct-GGUF:Q5_K_M';
const EMBEDDERS = ['embeddinggemma:latest', 'nomic-embed-text:latest'];
// Tiny fake sizes keep routing independent of this machine's free memory (memory fit is unit-tested).
const GB = 0.05e9;
const INSTALLED = {
  [QWEN35]: { caps: ['completion', 'tools', 'thinking'], family: 'qwen35', size: 7.5 * GB },
  [QWEN3]: { caps: ['completion', 'tools', 'thinking'], family: 'qwen3', size: 9.8 * GB },
  [DEEPSEEK]: { caps: ['completion', 'thinking'], family: 'qwen2', size: 9.8 * GB },
  [PHI]: { caps: ['completion', 'tools'], family: 'phi3', size: 2.7 * GB },
  'embeddinggemma:latest': { caps: ['embedding'], family: 'gemma3', size: 0.6 * GB },
  'nomic-embed-text:latest': { caps: ['embedding'], family: 'nomic-bert', size: 0.27 * GB },
};
let replies = {};
let failModels = new Set();
let failOrchestration = false;
const chatCalls = [];
const ORCHESTRATION_PROMPT = /specialist in a team|independent verifier|decompose a user request|^QUESTION:/m;
const ollama = http.createServer((request, response) => {
  const chunks = [];
  request.on('data', (chunk) => chunks.push(chunk));
  request.on('end', () => {
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    const json = (value) => {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(value));
    };
    if (request.url === '/api/tags')
      return json({ models: Object.entries(INSTALLED).map(([name, m]) => ({ name, digest: `d-${name}`, size: m.size })) });
    if (request.url === '/api/show') {
      const entry = INSTALLED[body.model];
      if (!entry) {
        response.writeHead(404);
        return response.end('{"error":"not found"}');
      }
      return json({ capabilities: entry.caps, model_info: { 'x.context_length': 32768 }, details: { family: entry.family, parameter_size: '9B', quantization_level: 'Q5_K_M' } });
    }
    if (request.url === '/api/ps') return json({ models: [] });
    if (request.url === '/api/generate') return json({ done: true }); // unload (keep_alive: 0)
    if (request.url === '/api/chat') {
      chatCalls.push(body);
      const promptText = (body.messages || []).map((m) => m.content).join('\n');
      if (failModels.has(body.model) || (failOrchestration && ORCHESTRATION_PROMPT.test(promptText))) {
        response.writeHead(500, { 'Content-Type': 'application/json' });
        response.end('{"error":"model failed"}');
        return;
      }
      const prompt = (body.messages || []).map((m) => m.content).join('\n');
      let reply = replies[body.model]?.length ? replies[body.model].shift() : null;
      if (!reply) reply = /independent verifier/.test(prompt) ? PASS : `Reply from ${short(body.model)}: a complete, specific answer.`;
      response.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      for (const piece of reply.match(/.{1,12}/gs) || [])
        response.write(`${JSON.stringify({ message: { role: 'assistant', content: piece }, done: false })}\n`);
      response.end(`${JSON.stringify({ done: true, eval_count: 9, prompt_eval_count: 40, load_duration: 3e6 })}\n`);
      return;
    }
    if (request.url === '/api/embed' || request.url === '/api/embeddings')
      return json({ embeddings: [[0.1, 0.2, 0.3]], embedding: [0.1, 0.2, 0.3] });
    response.writeHead(404);
    response.end('{}');
  });
});
await new Promise((resolve) => ollama.listen(0, '127.0.0.1', resolve));
process.env.OLLAMA_URL = `http://127.0.0.1:${ollama.address().port}`;

const { default: express } = await import('express');
const { chatRouter } = await import('../src/routes/chat.js');
const { orchestrationRouter } = await import('../src/routes/orchestration.js');
const { db } = await import('../src/services/db.js');
const { createSession } = await import('../src/services/sessionService.js');
const { modelPreferencesRepository, DEFAULT_MODEL_PREFERENCES } = await import('../src/services/modelRouter.js');
const { resetModelHealth } = await import('../src/intelligence/modelRoles.js');
const { orchestrationTelemetry } = await import('../src/orchestration/index.js');

const userId = crypto.randomUUID();
db.prepare("INSERT INTO users (id, username, displayName, passwordHash, salt) VALUES (?, 'route', 'Route', 'x', 'y')").run(userId);
const { token } = createSession(userId);

const app = express();
app.use(express.json({ limit: '5mb' }));
app.use('/api/chat', chatRouter);
app.use('/api/orchestration', orchestrationRouter);
const server = await new Promise((resolve) => {
  const s = app.listen(0, '127.0.0.1', () => resolve(s));
});
const base = `http://127.0.0.1:${server.address().port}`;
test.after(() => {
  server.close();
  ollama.close();
  try {
    db.close();
  } catch {
    /* already closed */
  }
  try {
    fs.rmSync(dataDir, { recursive: true, force: true });
  } catch {
    /* harmless */
  }
});
test.beforeEach(() => {
  replies = {};
  failModels = new Set();
  failOrchestration = false;
  chatCalls.length = 0;
  resetModelHealth();
  modelPreferencesRepository().save(userId, { ...DEFAULT_MODEL_PREFERENCES, agentModels: {} });
});

async function chat(message, extra = {}) {
  const response = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ message, history: [], conversationId: crypto.randomUUID(), ...extra }),
  });
  const events = (await response.text())
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  return { status: response.status, events };
}
const of = (events, type) => events.filter((event) => event.type === type);
const text = (events) => of(events, 'token').map((event) => event.text).join('');
const called = () => chatCalls.map((call) => call.model);
const distinct = () => [...new Set(called())];
const execution = (events) => of(events, 'done')[0]?.provenance?.execution || null;
const short = (id) => String(id).split('/').pop();
const PASS = '{"status":"pass","confidence":0.9,"issues":[],"corrections":[]}';
const MODEL_NAME = /qwen|deepseek|phi|gemma|nomic/i;

function assertNoEmbeddingGeneration() {
  for (const model of called()) assert.ok(!EMBEDDERS.includes(model), `embedding model ${model} must never generate chat text`);
}

test('FAST: a greeting and a simple fact each use exactly ONE model (Qwen3.5 9B), no judge', async () => {
  await chat('hello'); // warm-up: discovery and migrations are not part of the measurement
  for (const q of ['hi', 'What is the capital of Australia?', 'Write a Python function to reverse a string.']) {
    chatCalls.length = 0;
    const { events } = await chat(q);
    assert.deepEqual(of(events, 'error'), [], q);
    assert.equal(chatCalls.length, 1, `${q}: exactly one model call`);
    assert.equal(called()[0], QWEN35, `${q}: the primary model answers`);
    const ex = execution(events);
    assert.equal(ex?.mode, 'FAST', q);
    assert.equal(ex.modelsExecuted, 1);
    assert.equal(ex.verification, 'not-required');
    assert.ok(text(events).length > 0, 'never an empty answer');
  }
  assertNoEmbeddingGeneration();
});

test('FAST: extraction goes to the lightweight worker (Phi-4 mini) alone', async () => {
  const { events } = await chat('Extract all email addresses from this text: contact ravi@example.com for sales or priya@example.org for support.');
  assert.deepEqual(of(events, 'error'), []);
  assert.deepEqual(called(), [PHI]);
  assert.equal(execution(events)?.mode, 'FAST');
});

test('SMART without a check: a technical explanation is one model call', async () => {
  const { events } = await chat('Explain how DNS resolution works.');
  assert.deepEqual(of(events, 'error'), []);
  assert.equal(chatCalls.length, 1);
  assert.equal(execution(events)?.mode, 'SMART');
  assert.equal(execution(events).verification, 'not-required');
});

test('SMART with an independent check: maths → DeepSeek solves, Qwen3.5 verifies, ONE streamed answer', async () => {
  replies[DEEPSEEK] = ['Distance 450 m at 10 m/s.\nFinal answer: 45 seconds'];
  replies[QWEN35] = [PASS, 'The train takes 45 seconds.'];
  const { events } = await chat('Solve the aptitude problem: A train 150 m long passes a pole in 15 seconds. How long will it take to cross a 300 m platform?');
  assert.deepEqual(of(events, 'error'), []);
  assert.equal(called()[0], DEEPSEEK, 'the reasoning specialist solves first');
  assert.deepEqual(new Set(distinct()), new Set([DEEPSEEK, QWEN35]), 'two models: solver and an independent verifier/synthesis');
  assert.ok(chatCalls.length <= 3, `at most solve + verify + synthesis (got ${chatCalls.length})`);
  const ex = execution(events);
  assert.equal(ex.mode, 'SMART');
  assert.equal(ex.verification, 'pass');
  assert.equal(ex.verificationKind, 'independent');
  assert.match(text(events), /45 seconds/);
  assert.ok(of(events, 'stage').every((e) => !MODEL_NAME.test(e.label || '')), 'statuses never name models');
  assertNoEmbeddingGeneration();
});

test('MULTI: a three-way technical decision runs two specialists independently and NO judge', async () => {
  const { events } = await chat('Compare three technical approaches for live dashboard updates and recommend one: (1) REST polling, (2) WebSockets, (3) Server-Sent Events.');
  assert.deepEqual(of(events, 'error'), []);
  assert.deepEqual(new Set(distinct()), new Set([QWEN35, QWEN3]), 'Qwen3.5 9B + Qwen3 14B only');
  assert.ok(!chatCalls.some((c) => /independent verifier/.test((c.messages || []).map((m) => m.content).join('\n'))), 'no verifier/judge in MULTI');
  assert.equal(chatCalls.length, 3, 'two specialists + one synthesis');
  const ex = execution(events);
  assert.equal(ex.mode, 'MULTI');
  assert.equal(ex.modelsExecuted, 2);
  assertNoEmbeddingGeneration();
});

test('EXPERT: enterprise architecture uses at most three models and one cross-verification', async () => {
  const { events } = await chat('Design an enterprise architecture for a multi-tenant SaaS billing platform: services, data model, event flow, security, scalability, disaster recovery, and a phased migration plan from our monolith.');
  assert.deepEqual(of(events, 'error'), []);
  assert.ok(distinct().length <= 3, `at most three models (got ${distinct().join(', ')})`);
  assert.deepEqual(new Set(distinct()), new Set([QWEN35, QWEN3, DEEPSEEK]));
  const verifierCalls = chatCalls.filter((c) => /independent verifier/.test((c.messages || []).map((m) => m.content).join('\n')));
  assert.equal(verifierCalls.length, 1, 'one cross-verification');
  const ex = execution(events);
  assert.equal(ex.mode, 'EXPERT');
  assert.ok(['pass', 'fail', 'needs_revision', 'unverified'].includes(ex.verification));
  assertNoEmbeddingGeneration();
});

test('MULTI: one specialist fails → the other continues, one answer, no false verification claim', async () => {
  failModels = new Set([QWEN3]);
  const { events } = await chat('Compare three technical approaches for live dashboard updates and recommend one: (1) REST polling, (2) WebSockets, (3) Server-Sent Events.');
  assert.deepEqual(of(events, 'error'), []);
  assert.ok(text(events).length > 0, 'the user still gets one answer');
  assert.ok(distinct().every((m) => [QWEN35, QWEN3].includes(m)), 'no unrouted model is pulled in');
  const ex = execution(events);
  assert.ok(ex, 'execution summary present');
  assert.notEqual(ex.verification, 'pass', 'nothing was verified, so nothing is claimed');
});

test('MULTI: every specialist fails before any token → ONE model answers (never a second panel)', async () => {
  failOrchestration = true; // every specialist and synthesis call fails; the ordinary chat call works
  const { events } = await chat('Compare three technical approaches for live dashboard updates and recommend one: (1) REST polling, (2) WebSockets, (3) Server-Sent Events.');
  assert.deepEqual(of(events, 'error'), []);
  assert.match(text(events), /Reply from/, 'never an empty response');
  const single = chatCalls.filter((c) => !ORCHESTRATION_PROMPT.test((c.messages || []).map((m) => m.content).join('\n')));
  assert.equal(single.length, 1, 'exactly one ordinary answer after the failed run');
  assert.equal(single[0].model, QWEN35, 'the primary (synthesis) model answers alone');
  const ex = execution(events);
  assert.equal(ex.modelsExecuted, 1, 'single-model fallback');
  assert.equal(ex.mode, 'MULTI', 'the decision is still reported');
  assert.match(ex.fallback || '', /one model/);
});

test('MULTI: a specialist that fails does not fall back to the other panel member (no duplicate perspective)', async () => {
  failModels = new Set([QWEN3]);
  await chat('Compare three technical approaches for live dashboard updates and recommend one: (1) REST polling, (2) WebSockets, (3) Server-Sent Events.');
  const panelCalls = chatCalls.filter((c) => /specialist in a team/.test((c.messages || []).map((m) => m.content).join('\n')));
  const qwen35Perspectives = panelCalls.filter((c) => c.model === QWEN35).length;
  assert.equal(qwen35Perspectives, 1, 'Qwen3.5 writes its own perspective once, not Qwen3 14B\'s as well');
});

test('the person\'s own model choice still wins over the router', async () => {
  const { events } = await chat('hi', { model: QWEN3 });
  assert.deepEqual(of(events, 'error'), []);
  assert.deepEqual(called(), [QWEN3]);
});

test('router telemetry: decisions are recorded without prompt text; /api/orchestration/models validates the registry', async () => {
  await chat('What is the capital of Australia?');
  const recent = orchestrationTelemetry.recent(5);
  assert.ok(recent.some((r) => r.kind === 'single' && r.mode === 'FAST' && r.executedModels.includes(QWEN35)));
  assert.doesNotMatch(JSON.stringify(recent), /Australia|capital/i, 'telemetry stores no prompt content');
  const headers = { Authorization: `Bearer ${token}` };
  const reg = await (await fetch(`${base}/api/orchestration/models`, { headers })).json();
  const byId = Object.fromEntries(reg.models.map((m) => [m.id, m]));
  assert.equal(byId.primary_model.ollamaName, QWEN35);
  assert.equal(byId.technical_model.ollamaName, QWEN3);
  assert.equal(byId.reasoning_model.ollamaName, DEEPSEEK);
  assert.equal(byId.light_model.ollamaName, PHI);
  assert.equal(byId.embedding_primary.ollamaName, 'embeddinggemma:latest');
  assert.equal(byId.embedding_primary.generation, null, 'embedding models carry no generation parameters');
  assert.equal(reg.validation.missing.length, 0);
  const cfg = await (await fetch(`${base}/api/orchestration/config`, { headers })).json();
  assert.deepEqual(cfg.routing.thresholds, { fastMax: 30, smartMax: 60, multiMax: 80 });
  assert.equal(Math.round(Object.values(cfg.routing.weights).reduce((a, b) => a + b, 0)), 100);
});
