// End-to-end: real POST /api/chat (router, SQLite, sessions, memory) with a fake local Ollama that answers per model.
// Proves the intelligence layer inside the existing chat route: exact arithmetic without a model, guidance in the
// prompt, two-candidate merging for complex questions (and its fallbacks), Low effort = one model, and that the
// client receives progress stages but no internal step.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'intel-chat-e2e-'));
process.env.APP_DATA_PATH = dataDir;
process.env.INDICTRANS_SERVICE_URL = 'http://127.0.0.1:1';
process.env.TOOL_ENGINE_SESSION_SECRET = 'e2e-test-secret-for-signing-proposals-0123456789';
// These cases pin the legacy two-candidate answer merger (intelligence/answerMerger.js), which still runs whenever the
// adaptive orchestrator is off. With the orchestrator on, complex questions take its workflows instead — covered by
// tests/adaptiveOrchestration.e2e.test.mjs.
process.env.ORCHESTRATOR_ENABLED = 'false';

const INSTALLED = {
  'qwen3.5:9b': { caps: ['completion', 'tools', 'thinking'], family: 'qwen35' },
  'gemma4:e2b': { caps: ['completion'], family: 'gemma4' },
  'deepseek-r1:8b': { caps: ['completion', 'thinking'], family: 'qwen3' },
};
// model → queue of replies (string, or {status} for an HTTP failure)
let replies = {};
const chatCalls = [];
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
      return json({
        models: Object.keys(INSTALLED).map((name) => ({ name, digest: `d-${name}`, size: 3e9 })),
      });
    if (request.url === '/api/show') {
      const entry = INSTALLED[body.model];
      return json({
        capabilities: entry.caps,
        model_info: { 'x.context_length': 16384 },
        details: { family: entry.family, parameter_size: '8B', quantization_level: 'Q4' },
      });
    }
    if (request.url === '/api/ps') return json({ models: [] });
    if (request.url === '/api/chat') {
      chatCalls.push(body);
      const reply = replies[body.model]?.length ? replies[body.model].shift() : `Reply from ${body.model}.`;
      if (reply && typeof reply === 'object') {
        response.writeHead(reply.status || 500, { 'Content-Type': 'application/json' });
        response.end('{"error":"model failed"}');
        return;
      }
      response.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      for (const piece of reply.match(/.{1,12}/gs) || [])
        response.write(`${JSON.stringify({ message: { role: 'assistant', content: piece }, done: false })}\n`);
      response.end(`${JSON.stringify({ done: true, eval_count: 3 })}\n`);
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
const { db } = await import('../src/services/db.js');
const { createSession } = await import('../src/services/sessionService.js');
const { modelPreferencesRepository, DEFAULT_MODEL_PREFERENCES } = await import(
  '../src/services/modelRouter.js'
);
const { resetModelHealth } = await import('../src/intelligence/modelRoles.js');

const userId = crypto.randomUUID();
db.prepare(
  "INSERT INTO users (id, username, displayName, passwordHash, salt) VALUES (?, 'intel', 'Intel', 'x', 'y')",
).run(userId);
const { token } = createSession(userId);

const app = express();
app.use(express.json({ limit: '5mb' }));
app.use('/api/chat', chatRouter);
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
const text = (events) =>
  of(events, 'token')
    .map((event) => event.text)
    .join('');
const COMPLEX =
  'Compare microservices and a modular monolith for a five-person startup, with the trade-offs in cost, speed and reliability.';

test('plain arithmetic is answered exactly without calling any model', async () => {
  const { events } = await chat('(12.5 + 7.5) * 3');
  assert.deepEqual(of(events, 'error'), []);
  assert.equal(text(events), '**(12.5 + 7.5) * 3 = 60**');
  assert.equal(chatCalls.length, 0);
  assert.equal(of(events, 'route')[0].category, 'CALCULATION_QUERY');
});

test('a simple question uses one model; the prompt carries category, length and language guidance', async () => {
  replies['qwen3.5:9b'] = ['DNS translates names to IP addresses.'];
  const { events } = await chat('What is DNS?');
  assert.deepEqual(of(events, 'error'), []);
  assert.equal(chatCalls.length, 1);
  assert.equal(chatCalls[0].model, 'qwen3.5:9b');
  const system = chatCalls[0].messages[0].content;
  assert.match(system, /ANSWER GUIDANCE/);
  assert.match(system, /simple question/);
  assert.equal(text(events), 'DNS translates names to IP addresses.');
  assert.deepEqual(of(events, 'stage').map((e) => e.stage), ['thinking']);
});

test('a teaching request in Tanglish gets a lesson plan and Tanglish reply guidance', async () => {
  const { events } = await chat('python decorators enna nu konjam beginner ku teach pannunga');
  assert.deepEqual(of(events, 'error'), []);
  const system = chatCalls[0].messages[0].content;
  assert.match(system, /TEACHING MODE: You are teaching programming at beginner level/);
  assert.match(system, /Tanglish/);
  const route = of(events, 'route')[0];
  assert.equal(route.category, 'TEACHING_QUERY');
  assert.deepEqual(route.teaching, { level: 'beginner', mode: 'lesson' });
});

test('a complex question is answered by two candidates merged into one streamed answer', async () => {
  replies['gemma4:e2b'] = ['Microservices scale teams independently but cost more to operate; a monolith is cheaper.'];
  replies['qwen3.5:9b'] = [
    'A modular monolith is cheaper to operate and faster to ship; microservices scale teams independently.',
    'FINAL MERGED ANSWER: start with a modular monolith.',
  ];
  const { events } = await chat(COMPLEX);
  assert.deepEqual(of(events, 'error'), []);
  assert.deepEqual(
    chatCalls.map((call) => call.model),
    ['gemma4:e2b', 'qwen3.5:9b', 'qwen3.5:9b'],
    'alternate, primary, then the primary writes the final answer (no judge when they agree)',
  );
  assert.equal(text(events), 'FINAL MERGED ANSWER: start with a modular monolith.', 'only the final answer streams');
  assert.deepEqual(of(events, 'stage').map((e) => e.stage), ['thinking', 'thinking', 'generating']);
  const route = of(events, 'route')[0];
  assert.equal(route.complexity, 'complex');
  assert.match(chatCalls[2].messages.at(-1).content, /<draft_1>[\s\S]*<draft_2>/);
  const saved = of(events, 'done')[0].message;
  assert.equal(saved.content, 'FINAL MERGED ANSWER: start with a modular monolith.');
});

test('disagreeing candidates are reviewed by the reasoning model before the final answer', async () => {
  replies['gemma4:e2b'] = ['Kubernetes is mandatory for every startup from day one.'];
  replies['qwen3.5:9b'] = ['Ship one deployable; add infrastructure only when load requires it.', 'Final answer.'];
  replies['deepseek-r1:8b'] = ['Draft 1 overstates: Kubernetes is not mandatory.'];
  const { events } = await chat(COMPLEX);
  assert.deepEqual(of(events, 'error'), []);
  assert.deepEqual(chatCalls.map((call) => call.model), [
    'gemma4:e2b',
    'qwen3.5:9b',
    'deepseek-r1:8b',
    'qwen3.5:9b',
  ]);
  assert.match(chatCalls[3].messages.at(-1).content, /Kubernetes is not mandatory/);
  assert.equal(text(events), 'Final answer.');
});

test('a failing alternate model does not break the answer', async () => {
  replies['gemma4:e2b'] = [{ status: 500 }];
  replies['qwen3.5:9b'] = ['Primary draft about monoliths.', 'Final from the primary draft.'];
  const { events } = await chat(COMPLEX);
  assert.deepEqual(of(events, 'error'), []);
  assert.equal(text(events), 'Final from the primary draft.');
});

test('Low reasoning effort answers complex questions with one model', async () => {
  modelPreferencesRepository().save(userId, {
    ...DEFAULT_MODEL_PREFERENCES,
    thinking: false,
    agentModels: {},
  });
  replies['qwen3.5:9b'] = ['One quick answer.'];
  const { events } = await chat(COMPLEX);
  assert.deepEqual(of(events, 'error'), []);
  assert.equal(chatCalls.length, 1);
  assert.equal(text(events), 'One quick answer.');
});

test('ANSWER_MERGE=off keeps every answer on one model', async () => {
  process.env.ANSWER_MERGE = 'off';
  try {
    const { events } = await chat(COMPLEX);
    assert.deepEqual(of(events, 'error'), []);
    assert.equal(chatCalls.length, 1);
  } finally {
    delete process.env.ANSWER_MERGE;
  }
});
