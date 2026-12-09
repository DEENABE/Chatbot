// doc-chat-rag copy of backend/tests/adaptiveOrchestration.e2e.test.mjs (paths relative to src/orchestration).
// End-to-end: real POST /api/chat (routing, SQLite history, inference gate) with a fake local Ollama that has the
// full Chanakya model set and answers per model. Proves the Adaptive Multi-Model Orchestrator inside the existing
// chat route: simple questions stay on ONE model, complex ones run the selected workflow (solver → independent
// verifier → finalizer, parallel compare, web-less freshness handling), only the final answer streams, statuses
// never name models, workflow metadata is stored in provenance, and failures fall back without crashing.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orch-chat-e2e-'));
process.env.APP_DATA_PATH = dataDir;
process.env.INDICTRANS_SERVICE_URL = 'http://127.0.0.1:1';
process.env.TOOL_ENGINE_SESSION_SECRET = 'e2e-test-secret-for-signing-proposals-0123456789';
process.env.ORCHESTRATOR_ANALYZER_LLM = 'off'; // deterministic analysis only (the LLM refinement is unit-tested)
process.env.ORCHESTRATOR_LOG = 'off';
process.env.GPU_PROFILE = 'off';
process.env.OPT_RESPONSE_CACHE = 'off';
process.env.ORCHESTRATOR_MEMORY_BUDGET_GB = '64';
// These scenarios cover the workflow engine on its own (QUERY_ROUTING_ENABLED=false, still a supported setting).
// The query-based router on top of it is covered by tests/queryRoutingModes.e2e.test.mjs.
process.env.QUERY_ROUTING_ENABLED = 'false';

// Tiny fake sizes + an explicit budget keep routing independent of the test machine's free memory (a loaded 14B
// model elsewhere must not change these results). Memory-fit routing itself is unit-tested.
const GB = 0.05e9;
const INSTALLED = {
  'qwen3:14b': { caps: ['completion', 'tools', 'thinking'], family: 'qwen3', size: 9.3 * GB },
  'qwen3.5:9b': { caps: ['completion', 'tools', 'thinking'], family: 'qwen35', size: 6.6 * GB },
  'deepseek-r1:14b': { caps: ['completion', 'tools', 'thinking'], family: 'qwen2', size: 9 * GB },
  'gemma4:e4b': { caps: ['completion', 'tools', 'thinking'], family: 'gemma4', size: 6.6 * GB },
  'devstral:latest': { caps: ['completion', 'tools'], family: 'mistral', size: 14 * GB },
  'granite4.2:8b': { caps: ['completion', 'tools'], family: 'granite', size: 5 * GB },
  'qwen2.5-coder:14b': { caps: ['completion', 'tools'], family: 'qwen2', size: 9 * GB },
  'phi4-mini:latest': { caps: ['completion', 'tools'], family: 'phi3', size: 2.5 * GB },
  'nomic-embed-text:latest': { caps: ['embedding'], family: 'nomic-bert', size: 0.27 * GB },
};
let replies = {};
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
      return json({
        capabilities: entry.caps,
        model_info: { 'x.context_length': 32768 },
        details: { family: entry.family, parameter_size: '14B', quantization_level: 'Q4_K_M' },
      });
    }
    if (request.url === '/api/ps') return json({ models: [] });
    if (request.url === '/api/chat') {
      chatCalls.push(body);
      const prompt = (body.messages || []).map((m) => m.content).join('\n');
      if (failOrchestration && ORCHESTRATION_PROMPT.test(prompt)) {
        response.writeHead(500, { 'Content-Type': 'application/json' });
        response.end('{"error":"model failed"}');
        return;
      }
      const reply = replies[body.model]?.length ? replies[body.model].shift() : `Reply from ${body.model}.`;
      if (reply && typeof reply === 'object') {
        response.writeHead(reply.status || 500, { 'Content-Type': 'application/json' });
        response.end('{"error":"model failed"}');
        return;
      }
      response.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      for (const piece of reply.match(/.{1,12}/gs) || [])
        response.write(`${JSON.stringify({ message: { role: 'assistant', content: piece }, done: false })}\n`);
      response.end(`${JSON.stringify({ done: true, eval_count: 7, prompt_eval_count: 40, load_duration: 2e6 })}\n`);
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
const { chatRouter } = await import('../routes/chat.js');
const { orchestrationRouter } = await import('../routes/orchestration.js');
const { db } = await import('../services/db.js');
const { createSession } = await import('../services/sessionService.js');
const { modelPreferencesRepository, DEFAULT_MODEL_PREFERENCES } = await import('../services/modelRouter.js');
const { resetModelHealth } = await import('../intelligence/modelRoles.js');
const { orchestrationTelemetry } = await import('../orchestration/index.js');

const userId = crypto.randomUUID();
db.prepare("INSERT INTO users (id, username, displayName, passwordHash, salt) VALUES (?, 'orch', 'Orch', 'x', 'y')").run(userId);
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
  failOrchestration = false;
  chatCalls.length = 0;
  resetModelHealth();
  modelPreferencesRepository().save(userId, { ...DEFAULT_MODEL_PREFERENCES, agentModels: {} });
});

async function chat(message, history = []) {
  const response = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ message, history, conversationId: crypto.randomUUID() }),
  });
  const events = (await response.text())
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  return { status: response.status, events };
}
const of = (events, type) => events.filter((event) => event.type === type);
const text = (events) => of(events, 'token').map((event) => event.text).join('');
const models = () => chatCalls.map((call) => call.model);
const PASS = '{"status":"pass","confidence":0.9,"issues":[],"corrections":[]}';
const MODEL_NAME = /qwen|deepseek|gemma|devstral|granite|phi4|coder/i;

test('SIMPLE "What is RAM?" → exactly one fast model, no multi-step statuses', async () => {
  await chat('hello'); // warm-up: first-request model discovery / migrations are not part of the measurement
  chatCalls.length = 0;
  const started = Date.now();
  const { events } = await chat('What is RAM?');
  const ms = Date.now() - started;
  assert.deepEqual(of(events, 'error'), []);
  assert.equal(chatCalls.length, 1, 'exactly one model call');
  assert.equal(models()[0], of(events, 'route')[0].model, 'the routed model answers directly');
  assert.ok(of(events, 'stage').every((e) => !e.phase), 'no orchestration phases for a simple question');
  const route = of(events, 'route')[0];
  assert.equal(route.orchestration.workflow, 'DIRECT');
  assert.equal(route.orchestration.tier, 'SIMPLE');
  console.log(`[latency] simple query via chat route: ${ms}ms (fake model)`);
});

test('MEDIUM "Explain Docker." → one model (no multi-model workflow)', async () => {
  const { events } = await chat('Explain Docker.');
  assert.deepEqual(of(events, 'error'), []);
  assert.equal(chatCalls.length, 1);
  assert.equal(of(events, 'route')[0].orchestration.tier, 'MEDIUM');
});

test('CODING "Write a Python REST API." → the coding specialist answers alone', async () => {
  replies['qwen2.5-coder:14b'] = ['```python\nfrom flask import Flask\n```'];
  const { events } = await chat('Write a Python REST API.');
  assert.deepEqual(of(events, 'error'), []);
  assert.deepEqual(models(), ['qwen2.5-coder:14b']);
});

test('MATH aptitude → deepseek-r1 solves, qwen3 verifies independently, qwen3 streams the only visible answer', async () => {
  replies['deepseek-r1:14b'] = ['<think>INTERNAL-CHAIN</think>Total distance 450 m, speed 10 m/s.\nFinal answer: 45 s'];
  replies['qwen3:14b'] = [PASS, 'The train needs **45 seconds** to cross the platform.'];
  const started = Date.now();
  const { events } = await chat(
    'Solve the following aptitude problem: A train 150 m long passes a pole in 15 seconds. How long will it take to cross a 300 m platform?',
  );
  const ms = Date.now() - started;
  assert.deepEqual(of(events, 'error'), []);
  assert.deepEqual(models(), ['deepseek-r1:14b', 'qwen3:14b', 'qwen3:14b']);
  assert.equal(text(events), 'The train needs **45 seconds** to cross the platform.', 'only the final answer streams');
  assert.doesNotMatch(JSON.stringify(events), /INTERNAL-CHAIN/, 'hidden reasoning never reaches the client');
  const phases = of(events, 'stage').filter((e) => e.phase);
  assert.ok(phases.some((e) => e.label === 'Verifying answer'));
  assert.ok(phases.every((e) => !MODEL_NAME.test(e.label)), 'progress labels never name a model');
  const saved = of(events, 'done')[0].message;
  assert.equal(saved.provenance.multiModel, true);
  assert.equal(saved.provenance.orchestration.workflow, 'REASON_VERIFY');
  assert.equal(saved.provenance.orchestration.verification, 'pass');
  assert.deepEqual([...saved.provenance.orchestration.modelsUsed].sort(), ['deepseek-r1:14b', 'qwen3:14b']);
  console.log(`[latency] complex (REASON_VERIFY, 3 model calls) via chat route: ${ms}ms (fake models)`);
});

test('MULTI-MODEL compare → parallel independent perspectives, then one judge/finalizer answer', async () => {
  replies['qwen3:14b'] = ['Analysis A. Recommendation: Server-Sent Events — simple one-way push.', 'Use **Server-Sent Events**.'];
  replies['deepseek-r1:14b'] = ['Analysis B. Recommendation: Server-Sent Events — fewer moving parts.'];
  replies['granite4.2:8b'] = ['Analysis C. Recommendation: Server-Sent Events — HTTP friendly.'];
  const { events } = await chat(
    'Compare three technical approaches for live dashboard updates and recommend one: (1) REST polling, (2) WebSockets, (3) Server-Sent Events.',
  );
  assert.deepEqual(of(events, 'error'), []);
  assert.deepEqual(models().slice(0, 3).sort(), ['deepseek-r1:14b', 'granite4.2:8b', 'qwen3:14b']);
  assert.equal(models().at(-1), 'qwen3:14b');
  assert.equal(text(events), 'Use **Server-Sent Events**.');
  assert.ok(of(events, 'stage').some((e) => e.label === 'Running 3 tasks'));
  assert.match(chatCalls.at(-1).messages.at(-1).content, /<result id="perspective_1"/);
});

test('LATEST "What is the latest AI model?" (web off) → freshness workflow states it cannot verify current facts', async () => {
  replies['qwen3:14b'] = ['Based on training data only: several frontier models exist.', 'I can\'t verify the latest releases right now.'];
  replies['deepseek-r1:14b'] = [PASS];
  const { events } = await chat('What is the latest AI model?');
  assert.deepEqual(of(events, 'error'), []);
  assert.equal(of(events, 'route')[0].orchestration.workflow, 'WEB_RAG_VERIFY');
  assert.equal(of(events, 'route')[0].orchestration.freshness, true);
  const finalPrompt = chatCalls.at(-1).messages.at(-1).content;
  assert.match(finalPrompt, /cannot verify the latest\/current facts/);
  const saved = of(events, 'done')[0].message;
  assert.equal(saved.provenance.orchestration.web.ok, false);
});

test('COMPLEX CODING → planner, coding agent, coder, static check, independent verifier, finalizer', async () => {
  replies['qwen3:14b'] = [
    '{"tasks":[{"id":"locate","type":"repo_analysis","goal":"Find where add() is wrong and why"},{"id":"fix","type":"implementation","goal":"Write the corrected add() function","dependsOn":["locate"]}]}',
    'Fixed: `add` now returns `a + b`. Run `npm test` to confirm.',
  ];
  replies['devstral:latest'] = ['add() subtracts instead of adding: root cause is the `-` operator.'];
  replies['qwen2.5-coder:14b'] = ['```js\nexport function add(a, b) {\n  return a + b;\n}\n```'];
  replies['deepseek-r1:14b'] = [PASS];
  const { events } = await chat('Find and fix this backend bug:\n```js\nexport function add(a, b) { return a - b; }\n```');
  assert.deepEqual(of(events, 'error'), []);
  assert.deepEqual(models(), ['qwen3:14b', 'devstral:latest', 'qwen2.5-coder:14b', 'deepseek-r1:14b', 'qwen3:14b']);
  assert.equal(text(events), 'Fixed: `add` now returns `a + b`. Run `npm test` to confirm.');
  const verifierPrompt = chatCalls[3].messages.at(-1).content;
  assert.match(verifierPrompt, /Static checks: 1 passed/);
  assert.match(chatCalls.at(-1).messages.at(-1).content, /Tests were NOT executed here/);
});

test('FAILURE: a crashing worker model falls back; the user still gets one answer', async () => {
  replies['deepseek-r1:14b'] = [{ status: 500 }, { status: 500 }, { status: 500 }];
  replies['qwen3:14b'] = ['Final answer: 45 s', 'The answer is 45 seconds.'];
  replies['qwen3.5:9b'] = [PASS];
  const { events } = await chat('Solve the aptitude problem: a 150 m train passes a pole in 15 s. How long to cross a 300 m platform?');
  assert.deepEqual(of(events, 'error'), []);
  assert.equal(text(events), 'The answer is 45 seconds.');
  assert.ok(models().filter((m) => m === 'deepseek-r1:14b').length >= 1, 'the preferred solver was tried first');
});

test('FAILURE: when the whole orchestration fails before any token, the existing single-model path answers', async () => {
  failOrchestration = true; // every orchestrated call (worker, verifier, finalizer) fails; ordinary chat prompts work
  const { events } = await chat('What is the probability of getting exactly two heads in three fair coin tosses? Show the working.');
  assert.deepEqual(of(events, 'error'), []);
  assert.equal(of(events, 'route')[0].orchestration.workflow, 'REASON_VERIFY');
  assert.ok(chatCalls.length >= 2, 'orchestration was attempted first');
  assert.match(text(events), /^Reply from /, 'the existing single-model path produced the answer');
  const saved = of(events, 'done')[0].message;
  assert.equal(saved.provenance.orchestration, undefined, 'no orchestration metadata for a fallback answer');
});

test('ORCHESTRATOR_ENABLED=false restores the previous single/merge behaviour', async () => {
  process.env.ORCHESTRATOR_ENABLED = 'false';
  try {
    const { events } = await chat('Solve the aptitude problem: what is 15% of 360?');
    assert.deepEqual(of(events, 'error'), []);
    assert.equal(of(events, 'route')[0].orchestration, undefined);
    assert.ok(of(events, 'done')[0].message.provenance.orchestration === undefined);
  } finally {
    delete process.env.ORCHESTRATOR_ENABLED;
  }
});

test('diagnostics: dry-run analysis, registry and telemetry endpoints (no prompt text in telemetry)', async () => {
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
  const analyzed = await (
    await fetch(`${base}/api/orchestration/analyze`, { method: 'POST', headers, body: JSON.stringify({ query: 'Solve the aptitude problem: two trains approach each other at 40 and 60 km/h, 300 km apart.' }) })
  ).json();
  assert.equal(analyzed.analysis.workflow, 'REASON_VERIFY');
  assert.equal(analyzed.route.solver, 'deepseek-r1:14b');
  const reg = await (await fetch(`${base}/api/orchestration/registry`, { headers })).json();
  assert.ok(reg.models.some((m) => m.id === 'qwen3:14b' && m.capabilities.reasoning === 9));
  const tel = await (await fetch(`${base}/api/orchestration/telemetry`, { headers })).json();
  assert.ok(tel.records.length >= 1);
  assert.doesNotMatch(JSON.stringify(tel), /aptitude|train|platform/i, 'telemetry stores no prompt content');
  assert.ok(orchestrationTelemetry.summary().byWorkflow.REASON_VERIFY.count >= 1);
  const unauth = await fetch(`${base}/api/orchestration/telemetry`);
  assert.equal(unauth.status, 401);
});
