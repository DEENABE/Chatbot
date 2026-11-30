// End-to-end: POST /api/chat and POST /api/routing/* with the hybrid intent router, real SQLite/auth and a fake
// local Ollama that also answers the router's fallback (/api/generate, format json).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hybrid-e2e-'));
process.env.APP_DATA_PATH = dataDir;
process.env.INDICTRANS_SERVICE_URL = 'http://127.0.0.1:1';
process.env.TOOL_ENGINE_SESSION_SECRET = 'e2e-test-secret-for-signing-proposals-0123456789';
process.env.INTENT_ROUTER_MODE = 'hybrid';

const INSTALLED = { 'qwen3.5:4b': { caps: ['completion', 'tools'], family: 'qwen35' } };
const generateBodies = [];
let generateReply = {
  intent: 'DOCUMENT_INTELLIGENCE',
  subIntent: 'READ',
  confidence: 0.8,
  entities: {},
  steps: [],
};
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
    if (request.url === '/api/show')
      return json({
        capabilities: INSTALLED[body.model]?.caps || [],
        model_info: { 'x.context_length': 16384 },
        details: { family: 'qwen35', parameter_size: '4B', quantization_level: 'Q4' },
      });
    if (request.url === '/api/ps') return json({ models: [] });
    if (request.url === '/api/generate') {
      generateBodies.push(body);
      return json({ response: JSON.stringify(generateReply), done: true });
    }
    if (request.url === '/api/chat') {
      response.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      response.write(
        `${JSON.stringify({ message: { role: 'assistant', content: 'ok' }, done: false })}\n`,
      );
      return response.end(`${JSON.stringify({ done: true, eval_count: 1 })}\n`);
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
const { routingRouter } = await import('../src/routes/routing.js');
const { db } = await import('../src/services/db.js');
const { createSession } = await import('../src/services/sessionService.js');

const userId = crypto.randomUUID();
db.prepare(
  "INSERT INTO users (id, username, displayName, passwordHash, salt) VALUES (?, 'tester', 'Tester', 'x', 'y')",
).run(userId);
const { token } = createSession(userId);
const app = express();
app.use(express.json());
app.use('/api/chat', chatRouter);
app.use('/api/routing', routingRouter);
const server = await new Promise((resolve) => {
  const s = app.listen(0, '127.0.0.1', () => resolve(s));
});
const base = `http://127.0.0.1:${server.address().port}`;
test.after(() => {
  server.close();
  ollama.close();
  try {
    db.close();
  } catch {}
  try {
    fs.rmSync(dataDir, { recursive: true, force: true });
  } catch {}
});

const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
async function chat(message) {
  const response = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ message, history: [] }),
  });
  const events = (await response.text())
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  return { status: response.status, events, route: events.find((e) => e.type === 'route') };
}

test('a repair symptom is routed to the Windows Repair agent on the tool-free route', async () => {
  const { status, events, route } = await chat('my laptop keeps losing internet every few minutes');
  assert.equal(status, 200);
  assert.deepEqual(
    events.filter((e) => e.type === 'error'),
    [],
  );
  assert.equal(route.route, 'general');
  assert.equal(route.agent, 'windows-repair');
  assert.equal(route.intentRoute.intent, 'WINDOWS_REPAIR');
  assert.equal(route.intentRoute.mode, 'hybrid');
  assert.ok(route.intentRoute.feedbackId, 'decision logged for feedback');
});

test('an action intent the admission policy did not admit is answered without tools', async () => {
  const { route, events } = await chat('how much ram do i have');
  assert.equal(route.route, 'general');
  assert.equal(route.intentRoute.intent, 'SYSTEM_INFORMATION');
  assert.equal(route.intentRoute.actionNotAdmitted, true);
  assert.deepEqual(
    events.filter((e) => e.type === 'tool_call'),
    [],
  );
});

test('an uncertain query uses the local model fallback through the existing Ollama client', async () => {
  generateBodies.length = 0;
  const { route } = await chat('can you help me with excel');
  assert.equal(generateBodies.length, 1);
  assert.equal(generateBodies[0].format, 'json');
  assert.equal(generateBodies[0].model, 'qwen3.5:4b');
  assert.equal(route.intentRoute.source, 'qwen');
});

test('invalid fallback output is never used', async () => {
  generateReply = { intent: 'EXECUTE_POWERSHELL', confidence: 1, steps: [] };
  const { route } = await chat('check my printer');
  generateReply = { intent: 'DOCUMENT_INTELLIGENCE', confidence: 0.8, steps: [] };
  assert.notEqual(route.intentRoute.intent, 'EXECUTE_POWERSHELL');
  assert.equal(route.intentRoute.decision, 'safe-default');
  // The existing router's own decision stands.
  const { classifyIntent } = await import('../src/services/intentRouter.js');
  assert.equal(route.agent, classifyIntent({ message: 'check my printer' }).agentId);
});

test('feedback is stored only for the owner, and appears in recent routings', async () => {
  const { route } = await chat('what is dns');
  const id = route.intentRoute.feedbackId;
  const ok = await fetch(`${base}/api/routing/feedback`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ feedbackId: id, intent: 'GENERAL_KNOWLEDGE' }),
  });
  assert.equal(ok.status, 200);
  const bad = await fetch(`${base}/api/routing/feedback`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ feedbackId: id, intent: 'NOT_AN_INTENT' }),
  });
  assert.equal(bad.status, 400);
  const recent = await (await fetch(`${base}/api/routing/recent`, { headers })).json();
  const row = recent.routings.find((r) => r.id === id);
  assert.equal(row.userCorrection, 'GENERAL_KNOWLEDGE');
  assert.equal(row.verified, 1);
});

test('status and route preview endpoints; admin-only model management', async () => {
  const status = await (await fetch(`${base}/api/routing/status`, { headers })).json();
  assert.equal(status.mode, 'hybrid');
  assert.match(status.classifier.version, /^v\d+$/);
  const preview = await (
    await fetch(`${base}/api/routing/route`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ message: 'open vlc' }),
    })
  ).json();
  assert.equal(preview.intent, 'APP_CONTROL');
  const empty = await fetch(`${base}/api/routing/route`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ message: '' }),
  });
  assert.equal(empty.status, 400);
  const retrain = await fetch(`${base}/api/routing/models/retrain`, {
    method: 'POST',
    headers,
    body: '{}',
  });
  assert.equal(retrain.status, 403);
});
