// End-to-end: real upload route (PDF extraction, chunking, LanceDB + FTS indexes), real chat route,
// real SQLite and sessions, fake local Ollama. Proves an uploaded document no longer locks the
// conversation: each message is routed to the documents, to general chat, or to both, and the
// prompt the model receives carries document rules only when the question needs them.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'query-routing-e2e-'));
process.env.APP_DATA_PATH = dataDir;
process.env.INDICTRANS_SERVICE_URL = 'http://127.0.0.1:1';
process.env.TOOL_ENGINE_SESSION_SECRET = 'e2e-test-secret-for-signing-proposals-0123456789';

// Bag-of-words embeddings: texts sharing words are close, unrelated texts are not — enough for
// the relevance cut-off and the router's semantic probe to behave as with a real model.
const STOP = new Set(
  'the a an is was of in on to and or what who how did does do for by it this that'.split(' '),
);
function embedText(text) {
  const vector = new Array(256).fill(0);
  for (const word of String(text)
    .toLowerCase()
    .match(/[a-z0-9]+/g) || []) {
    if (STOP.has(word) || word.length < 3) continue;
    const stem = word.slice(0, 5);
    let h = 0;
    for (const c of stem) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    vector[h % 256] += 1;
  }
  const norm = Math.hypot(...vector) || 1;
  return vector.map((v) => v / norm);
}

const chatBodies = [];
const generateBodies = [];
let generateRoute = null;
const ollama = http.createServer((request, response) => {
  const chunks = [];
  request.on('data', (c) => chunks.push(c));
  request.on('end', () => {
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    const json = (v) => {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(v));
    };
    if (request.url === '/api/tags')
      return json({ models: [{ name: 'qwen3.5:4b', digest: 'd', size: 3e9 }] });
    if (request.url === '/api/show')
      return json({
        capabilities: ['completion', 'tools'],
        model_info: { 'x.context_length': 16384 },
        details: { family: 'qwen35', parameter_size: '4B', quantization_level: 'Q4' },
      });
    if (request.url === '/api/ps') return json({ models: [] });
    if (request.url === '/api/generate') {
      generateBodies.push(body);
      if (!generateRoute) return json({ response: '{}', done: true });
      return json({ response: JSON.stringify({ route: generateRoute }), done: true });
    }
    if (request.url === '/api/chat') {
      chatBodies.push(body);
      const reply = 'Model answer.';
      if (body.stream === false)
        return json({ message: { role: 'assistant', content: reply }, done: true });
      response.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      response.write(
        `${JSON.stringify({ message: { role: 'assistant', content: reply }, done: false })}\n`,
      );
      return response.end(`${JSON.stringify({ done: true, eval_count: 3 })}\n`);
    }
    if (request.url === '/api/embed') {
      const input = Array.isArray(body.input) ? body.input : [body.input];
      return json({ embeddings: input.map(embedText) });
    }
    if (request.url === '/api/embeddings') return json({ embedding: embedText(body.prompt) });
    response.writeHead(404);
    response.end('{}');
  });
});
await new Promise((resolve) => ollama.listen(0, '127.0.0.1', resolve));
process.env.OLLAMA_URL = `http://127.0.0.1:${ollama.address().port}`;

const { default: express } = await import('express');
const { chatRouter } = await import('../src/routes/chat.js');
const { uploadRouter } = await import('../src/routes/upload.js');
const { db } = await import('../src/services/db.js');
const { createSession } = await import('../src/services/sessionService.js');
const { makePdf } = await import('../test/docintel/fixtures.mjs');

const users = [crypto.randomUUID(), crypto.randomUUID()];
for (const [i, id] of users.entries())
  db.prepare(
    "INSERT INTO users (id, username, displayName, passwordHash, salt) VALUES (?, ?, 'Tester', 'x', 'y')",
  ).run(id, `router${i}`);
const tokens = users.map((id) => createSession(id).token);

const app = express();
app.use(express.json({ limit: '5mb' }));
app.use('/api/upload', uploadRouter);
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
    /* closed */
  }
  try {
    fs.rmSync(dataDir, { recursive: true, force: true });
  } catch {
    /* harmless */
  }
});

const REPORT = makePdf([
  [
    'Northwind Solar Annual Report 2024',
    'Northwind Solar reported revenue of 42 crore rupees in 2024.',
    'The main operational risk is delayed delivery of photovoltaic panels from suppliers.',
    'The company installed rooftop systems in Chennai, Madurai and Coimbatore.',
  ],
]);
const POLICY = makePdf([
  [
    'Employee Leave Policy',
    'Every employee receives twelve days of casual leave per calendar year.',
    'Unused casual leave cannot be carried forward to the next year.',
    'Maternity leave is granted for twenty six weeks.',
  ],
]);
const SECRET = makePdf([
  [
    'Project Falcon Budget',
    'The confidential Falcon budget is 990 lakh rupees for the drone programme.',
  ],
]);

async function upload(bytes, name, token = tokens[0]) {
  const form = new FormData();
  form.append('purpose', 'attachment');
  form.append('documents', new Blob([bytes], { type: 'application/pdf' }), name);
  const r = await fetch(`${base}/api/upload`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  });
  const body = await r.json();
  assert.equal(r.status, 201, JSON.stringify(body));
  return body.documents[0].id;
}

/** One chat turn; returns the stream events, the reply and the prompt the model received. */
async function ask(
  conversationId,
  message,
  { attachmentIds = [], token = tokens[0], history = [] } = {},
) {
  const before = chatBodies.length;
  const r = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ conversationId, message, attachmentIds, history }),
  });
  const events = (await r.text())
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const body = chatBodies.slice(before).at(-1);
  const route = events.find((e) => e.type === 'route');
  return {
    status: r.status,
    events,
    route,
    errors: events.filter((e) => e.type === 'error'),
    text: events
      .filter((e) => e.type === 'token')
      .map((e) => e.text)
      .join(''),
    system: body?.messages?.find((m) => m.role === 'system')?.content || '',
    prompt: (body?.messages || []).map((m) => m.content).join('\n'),
    sources: (events.find((e) => e.type === 'sources')?.sources || []).map((s) => s.filename),
  };
}

/** The client sends the conversation so far; keep it like the app does. */
function conversation() {
  const id = crypto.randomUUID();
  const history = [];
  return {
    id,
    async ask(message, options = {}) {
      const turn = await ask(id, message, { ...options, history: [...history] });
      history.push({ role: 'user', content: message }, { role: 'assistant', content: turn.text });
      return turn;
    },
  };
}

const assertDocumentTurn = (turn, file) => {
  assert.deepEqual(turn.errors, []);
  assert.match(turn.system, /DOCUMENT CONTEXT/);
  assert.ok(turn.sources.includes(file), `sources ${JSON.stringify(turn.sources)}`);
};
const assertGeneralTurn = (turn) => {
  assert.deepEqual(turn.errors, []);
  assert.equal(turn.route?.answerMode, 'general', JSON.stringify(turn.route));
  assert.doesNotMatch(turn.system, /DOCUMENT CONTEXT/);
  assert.doesNotMatch(turn.system, /not found in those documents|do not contain|No passage/);
  // Earlier file-grounded answers must not hold the model back from answering.
  assert.match(turn.system, /Answer it fully from your general knowledge/);
  assert.deepEqual(turn.sources, []);
  assert.equal(turn.text, 'Model answer.');
};

test('A: PDF question → general question → another PDF question', async () => {
  const chat = conversation();
  const reportId = await upload(REPORT, 'northwind-report.pdf');
  const first = await chat.ask('What revenue did the company report in 2024?', {
    attachmentIds: [reportId],
  });
  assertDocumentTurn(first, 'northwind-report.pdf');
  assert.match(first.prompt, /42 crore/);

  const general = await chat.ask('Who invented the Python programming language?');
  assert.equal(general.route.queryType, 'GENERAL_QUERY');
  assertGeneralTurn(general);
  assert.doesNotMatch(general.prompt, /Northwind|42 crore/);

  const again = await chat.ask('What is the main operational risk for the suppliers?');
  assert.equal(again.route.queryType, 'DOCUMENT_QUERY');
  assertDocumentTurn(again, 'northwind-report.pdf');
  assert.match(again.prompt, /photovoltaic panels/);
});

test('B: PDF uploaded with a general question → it is not refused; then a PDF question', async () => {
  const chat = conversation();
  const reportId = await upload(REPORT, 'northwind-b.pdf');
  const general = await chat.ask('Who invented the Python programming language?', {
    attachmentIds: [reportId],
  });
  assert.deepEqual(general.errors, []);
  // The attachment is consulted, but the answer may come from general knowledge.
  assert.equal(general.route.answerMode, 'hybrid', JSON.stringify(general.route));
  assert.doesNotMatch(general.system, /do not fill that gap with general knowledge/);
  assert.match(general.system, /General knowledge/);
  assert.equal(general.text, 'Model answer.');

  const document = await chat.ask('Which cities got rooftop systems installed?');
  assert.equal(document.route.queryType, 'DOCUMENT_QUERY');
  assertDocumentTurn(document, 'northwind-b.pdf');
  assert.match(document.prompt, /Coimbatore/);
});

test('C: two PDFs in one chat → each question is answered from the right one', async () => {
  const chat = conversation();
  const reportId = await upload(REPORT, 'northwind-c.pdf');
  const policyId = await upload(POLICY, 'leave-policy-c.pdf');
  await chat.ask('Summarize the report.', { attachmentIds: [reportId] });
  await chat.ask('Summarize the policy.', { attachmentIds: [policyId] });

  const leave = await chat.ask('How many days of casual leave does every employee receive?');
  assertDocumentTurn(leave, 'leave-policy-c.pdf');
  assert.ok(!leave.sources.includes('northwind-c.pdf'), JSON.stringify(leave.sources));

  // Not named, not the latest upload: the content decides.
  const revenue = await chat.ask('What revenue did Northwind Solar report?');
  assertDocumentTurn(revenue, 'northwind-c.pdf');
  assert.ok(!revenue.sources.includes('leave-policy-c.pdf'), JSON.stringify(revenue.sources));

  const named = await chat.ask('What does the leave policy say about maternity?');
  assertDocumentTurn(named, 'leave-policy-c.pdf');
});

test('D: general question → follow-up to it stays general', async () => {
  const chat = conversation();
  const reportId = await upload(REPORT, 'northwind-d.pdf');
  await chat.ask('Summarize this document.', { attachmentIds: [reportId] });
  const general = await chat.ask('Who invented the Python programming language?');
  assertGeneralTurn(general);
  const followUp = await chat.ask('When was it first released?');
  assert.equal(followUp.route.queryType, 'FOLLOW_UP_QUERY');
  assertGeneralTurn(followUp);
  // The conversation itself is kept for the follow-up.
  assert.match(followUp.prompt, /Python programming language/);
});

test('E: question the PDF does not cover → says so; then an unrelated general question', async () => {
  const chat = conversation();
  const reportId = await upload(REPORT, 'northwind-e.pdf');
  await chat.ask('What revenue did the company report?', { attachmentIds: [reportId] });
  const missing = await chat.ask("Does this report mention the CEO's salary?");
  assert.deepEqual(missing.errors, []);
  assert.equal(missing.route.queryType, 'DOCUMENT_QUERY');
  assert.match(missing.system, /DOCUMENT CONTEXT/);
  // Nothing relevant is not "unreadable": the model is told the file lacks it.
  assert.doesNotMatch(missing.text, /could not retrieve readable text/);
  assert.match(missing.system, /do not contain the requested information/);

  const general = await chat.ask('What is the capital of France?');
  assertGeneralTurn(general);
});

test('F: two users with different documents stay strictly isolated', async () => {
  const mine = conversation();
  const reportId = await upload(REPORT, 'northwind-f.pdf');
  await mine.ask('What revenue did the company report?', { attachmentIds: [reportId] });

  const secretId = await upload(SECRET, 'falcon-budget.pdf', tokens[1]);
  const theirs = crypto.randomUUID();
  const own = await ask(theirs, 'What is the Falcon budget?', {
    attachmentIds: [secretId],
    token: tokens[1],
  });
  assert.deepEqual(own.errors, []);
  assert.match(own.prompt, /990 lakh/);
  assert.doesNotMatch(own.prompt, /Northwind|42 crore/);

  // User 1 cannot attach, route to, or retrieve user 2's file — not even by asking about it.
  const foreignAttach = await ask(mine.id, 'What is the Falcon budget?', {
    attachmentIds: [secretId],
  });
  assert.equal(foreignAttach.status, 400);
  const probe = await mine.ask('What is the Falcon budget for the drone programme?');
  assert.doesNotMatch(probe.prompt, /990 lakh|Falcon budget is/);
  assert.ok(!probe.sources.includes('falcon-budget.pdf'));

  // Using the other user's conversation id gives no access to its documents.
  const hijack = await ask(theirs, 'What is the Falcon budget?');
  assert.ok(hijack.errors.length, 'a foreign conversation is refused');
  assert.doesNotMatch(hijack.prompt, /990 lakh/);
});

test('HYBRID: the document set against outside knowledge, each part labelled', async () => {
  const chat = conversation();
  const reportId = await upload(REPORT, 'northwind-hybrid.pdf');
  await chat.ask('What revenue did the company report?', { attachmentIds: [reportId] });
  const turn = await chat.ask('Compare this document with current solar technology.');
  assert.deepEqual(turn.errors, []);
  assert.equal(turn.route.queryType, 'HYBRID_QUERY');
  assertDocumentTurn(turn, 'northwind-hybrid.pdf');
  assert.match(turn.prompt, /photovoltaic panels/);
  assert.match(turn.system, /"From the documents"/);
  assert.match(turn.system, /"General knowledge"/);
  assert.doesNotMatch(turn.system, /do not fill that gap with general knowledge/);
});

test('an inconclusive question asks the local model once, at the chat context size', async () => {
  const chat = conversation();
  const reportId = await upload(REPORT, 'northwind-g.pdf');
  await chat.ask('What revenue did the company report?', { attachmentIds: [reportId] });
  generateRoute = 'general';
  const before = generateBodies.length;
  // Half its subject words occur in the report ("photovoltaic"), the other half do not.
  const turn = await chat.ask('Explain photovoltaic chemistry');
  generateRoute = null;
  assert.equal(generateBodies.length, before + 1, 'one tie-break call');
  const tieBreak = generateBodies.at(-1);
  // Same model and context size as the chat call, so Ollama does not reload the model.
  assert.equal(tieBreak.model, chatBodies.at(-1).model);
  assert.equal(tieBreak.options.num_ctx, chatBodies.at(-1).options.num_ctx);
  assert.match(tieBreak.prompt, /northwind-g\.pdf/);
  const routes = turn.events.filter((e) => e.type === 'route');
  assert.equal(routes[0].answerMode, 'hybrid');
  assert.equal(routes.at(-1).answerMode, 'general', 'the refined route is announced');
  assertGeneralTurn({ ...turn, route: routes.at(-1) });
});

test('without a usable model verdict an inconclusive question is answered hybrid, never refused', async () => {
  const chat = conversation();
  const reportId = await upload(REPORT, 'northwind-h.pdf');
  await chat.ask('What revenue did the company report?', { attachmentIds: [reportId] });
  generateRoute = null; // the fake model returns "{}"
  const turn = await chat.ask('Explain photovoltaic chemistry');
  assert.deepEqual(turn.errors, []);
  assert.equal(turn.route.answerMode, 'hybrid');
  assert.doesNotMatch(turn.system, /do not fill that gap with general knowledge/);
  assert.match(turn.system, /General knowledge/);
});
