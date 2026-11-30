// "My name is X" said in one chat must be known in a brand-new chat. Runs POST /api/chat with the real router, real
// SQLite, real memory system and a fake local Ollama, and inspects the system prompt the second chat sends the model.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-e2e-'));
process.env.APP_DATA_PATH = dataDir;
process.env.INDICTRANS_SERVICE_URL = 'http://127.0.0.1:1';
process.env.TOOL_ENGINE_SESSION_SECRET = 'e2e-test-secret-for-signing-proposals-0123456789';

const chatBodies = [];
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
      return json({ models: [{ name: 'qwen3.5:4b', digest: 'd-qwen', size: 3e9 }] });
    if (request.url === '/api/show')
      return json({
        capabilities: ['completion', 'tools'],
        model_info: { 'x.context_length': 16384 },
        details: { family: 'qwen35', parameter_size: '4B', quantization_level: 'Q4' },
      });
    if (request.url === '/api/ps') return json({ models: [] });
    if (request.url === '/api/chat') {
      chatBodies.push(body);
      if (body.stream === false)
        return json({ message: { role: 'assistant', content: 'ok' }, done: true });
      response.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      response.write(
        `${JSON.stringify({ message: { role: 'assistant', content: 'Nice to meet you.' }, done: false })}\n`,
      );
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
const { extractMemoryCandidates } = await import('../src/memory/MemoryCandidateExtractor.js');

const newUser = (username) => {
  const id = crypto.randomUUID();
  db.prepare(
    "INSERT INTO users (id, username, displayName, passwordHash, salt) VALUES (?, ?, 'Tester', 'x', 'y')",
  ).run(id, username);
  return { id, token: createSession(id).token };
};
const deena = newUser('deena');
const other = newUser('someone-else');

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
    /* a temp folder left behind is harmless */
  }
});

async function chat(user, body) {
  const response = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.token}` },
    body: JSON.stringify(body),
  });
  const events = (await response.text())
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.equal(response.status, 200);
  assert.deepEqual(
    events.filter((e) => e.type === 'error'),
    [],
  );
  return events;
}
const systemPrompt = () => chatBodies.at(-1).messages[0].content;

test('a name and role told in chat A are in the system prompt of a brand-new chat B', async () => {
  const first = await chat(deena, {
    message: 'Hi, my name is Deena and I work as a software engineer.',
    history: [],
  });
  const chatA = first.find((e) => e.type === 'done')?.conversationId;
  assert.ok(chatA, 'chat A was created');
  assert.ok(
    first.some((e) => e.type === 'memory' && e.decision === 'SAVE'),
    'the facts were saved to long-term memory',
  );

  // Chat B: no conversationId and no history, and a message that mentions neither fact.
  const second = await chat(deena, { message: 'hello', history: [] });
  const chatB = second.find((e) => e.type === 'done')?.conversationId;
  assert.ok(chatB && chatB !== chatA, 'chat B is a different conversation');
  assert.match(systemPrompt(), /ABOUT THE USER/);
  assert.match(systemPrompt(), /- Name: Deena\b/);
  assert.match(systemPrompt(), /- Role: software engineer\b/);
  assert.ok(
    !chatBodies
      .at(-1)
      .messages.some((m) => m.role !== 'system' && /Hi, my name is/.test(m.content)),
    'chat B knows it from long-term memory, not from chat A history',
  );
});

test('a corrected name replaces the old one everywhere', async () => {
  await chat(deena, { message: 'Actually, call me Deenathayalan.', history: [] });
  await chat(deena, { message: 'what is my name?', history: [] });
  assert.match(systemPrompt(), /- Name: Deenathayalan\b/);
  assert.doesNotMatch(systemPrompt(), /- Name: Deena\n/);
});

test("one user's profile never reaches another user's chats", async () => {
  await chat(other, { message: 'hello', history: [] });
  assert.doesNotMatch(systemPrompt(), /Deena/);
  assert.doesNotMatch(systemPrompt(), /ABOUT THE USER/);
});

test('ordinary sentences are not mistaken for personal facts', () => {
  for (const message of [
    'call me later please',
    'I am a bit confused about this',
    'what is my name?',
    'I prefer the second option',
    'my name is not important',
  ])
    assert.deepEqual(extractMemoryCandidates(message), [], message);
  assert.deepEqual(
    extractMemoryCandidates('hello, en peru Arun').map((c) => [c.key, c.value]),
    [['profile.name', 'Arun']],
  );
  assert.deepEqual(
    extractMemoryCandidates('I prefer short answers with examples.').map((c) => c.value),
    ['Prefers short answers with examples'],
  );
});
