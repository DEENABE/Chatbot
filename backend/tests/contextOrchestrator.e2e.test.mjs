// End-to-end: the ten Context Orchestrator scenarios through POST /api/chat with the REAL route, real SQLite, real
// auth/sessions, real upload pipeline and memory system, and a fake local Ollama that records every request. Assertions
// look at what actually reached the model (messages, system prompt) and what the user received (tokens, sources).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'context-e2e-'));
process.env.APP_DATA_PATH = dataDir;
process.env.INDICTRANS_SERVICE_URL = 'http://127.0.0.1:1';
process.env.TOOL_ENGINE_SESSION_SECRET = 'e2e-test-secret-for-signing-proposals-0123456789';
process.env.UPLOAD_CHUNK_SIZE_MB = String(64 / 1024);
process.env.CONTEXT_ORCHESTRATOR = 'on';
process.env.OPT_RESPONSE_CACHE = 'off'; // every turn must reach the (fake) model so its prompt can be inspected

let chatReplies = [];
let generateReplies = [];
const chatBodies = [];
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
    if (request.url === '/api/generate')
      return json({
        response: generateReplies.length ? generateReplies.shift() : '{}',
        done: true,
      });
    if (request.url === '/api/chat') {
      chatBodies.push(body);
      const reply = chatReplies.length ? chatReplies.shift() : 'Model answer.';
      if (body.stream === false)
        return json({ message: { role: 'assistant', content: reply }, done: true });
      response.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      response.write(
        `${JSON.stringify({ message: { role: 'assistant', content: reply }, done: false })}\n`,
      );
      return response.end(
        `${JSON.stringify({ done: true, eval_count: 3, prompt_eval_count: 0 })}\n`,
      );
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
const { uploadRouter } = await import('../src/routes/upload.js');
const { db } = await import('../src/services/db.js');
const { createSession } = await import('../src/services/sessionService.js');
const { contextOrchestrator } = await import('../src/context/runtime.js');
const { estimateTokens } = await import('../src/lib/chunking/index.js');
const { ValidationError } = await import('../src/lib/validate.js');

const newUser = (name) => {
  const id = crypto.randomUUID();
  db.prepare(
    "INSERT INTO users (id, username, displayName, passwordHash, salt) VALUES (?, ?, 'Tester', 'x', 'y')",
  ).run(id, name);
  return { id, token: createSession(id).token };
};
const ravi = newUser('ravi');
const other = newUser('someone-else');

const app = express();
app.use(express.json({ limit: '5mb' }));
app.use('/api/upload', uploadRouter);
app.use('/api/chat', chatRouter);
app.use((error, _req, res, _next) =>
  res
    .status(error instanceof ValidationError ? 400 : error.status || 500)
    .json({ error: error.message }),
);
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

async function api(method, url, body, user = ravi, headers = {}) {
  const r = await fetch(`${base}/api${url}`, {
    method,
    headers: {
      Authorization: `Bearer ${user.token}`,
      ...(body && !Buffer.isBuffer(body) ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body),
  });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null };
}

async function upload(name, bytes, user = ravi) {
  const s = await api(
    'POST',
    '/upload/sessions',
    { name, size: bytes.length, fingerprint: `${name}|${bytes.length}|1` },
    user,
  );
  assert.equal(s.status, 201, JSON.stringify(s.body));
  for (let n = 0; n < s.body.totalChunks; n += 1) {
    const part = bytes.subarray(n * s.body.chunkSize, (n + 1) * s.body.chunkSize);
    assert.equal(
      (
        await api('PUT', `/upload/sessions/${s.body.id}/chunks/${n}`, part, user, {
          'Content-Type': 'application/octet-stream',
        })
      ).status,
      200,
    );
  }
  const job = await api(
    'POST',
    '/upload/jobs',
    { sessionIds: [s.body.id], purpose: 'attachment' },
    user,
  );
  assert.equal(job.status, 202, JSON.stringify(job.body));
  for (;;) {
    const state = await api('GET', `/upload/jobs/${job.body.id}`, undefined, user);
    if (!['queued', 'running'].includes(state.body.status)) return state.body.documents[0];
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** A one-page text PDF (valid xref) so the real PDF parser reads it. */
function pdf(lines) {
  const content = `BT /F1 12 Tf 72 720 Td 14 TL ${lines.map((l) => `(${l.replace(/[()\\]/g, '')}) Tj T*`).join(' ')} ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets = objects.map((object, i) => {
    const at = out.length;
    out += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return at;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

/** One conversation as the frontend drives it: the client keeps and sends the history. */
function conversation(user = ravi) {
  const conversationId = crypto.randomUUID();
  const history = [];
  return {
    conversationId,
    history,
    async say(message, { reply, attachmentIds } = {}) {
      if (reply !== undefined) chatReplies.push(reply);
      const callsBefore = chatBodies.length;
      const r = await fetch(`${base}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.token}` },
        body: JSON.stringify({
          message,
          history: [...history],
          conversationId,
          ...(attachmentIds ? { attachmentIds } : {}),
        }),
      });
      const events = (await r.text())
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l));
      assert.equal(r.status, 200);
      assert.deepEqual(
        events.filter((e) => e.type === 'error'),
        [],
        JSON.stringify(events.filter((e) => e.type === 'error')),
      );
      const text = events
        .filter((e) => e.type === 'token')
        .map((e) => e.text)
        .join('');
      const done = events.find((e) => e.type === 'done');
      history.push(
        { role: 'user', content: message },
        { role: 'assistant', content: done?.message?.content || text },
      );
      const calls = chatBodies.slice(callsBefore);
      chatReplies = [];
      return {
        events,
        text,
        route: events.find((e) => e.type === 'route'),
        context: events.find((e) => e.type === 'route')?.context,
        sources: events.find((e) => e.type === 'sources')?.sources || [],
        modelCalled: calls.length > 0,
        sent: calls.at(-1)?.messages || [],
      };
    },
  };
}
const chart = (type, labels, values, note = 'These figures are estimates.') =>
  `\`\`\`chart\n${JSON.stringify({ chartType: type, title: 'Revenue benchmark', labels, series: [{ name: 'Revenue (USD bn)', values }] })}\n\`\`\`\n${note}`;
const allText = (messages) => messages.map((m) => String(m.content || '')).join('\n');

// --------------------------------------------------------------------------------------------- the ten tests

let benchmark; // TEST 1 → 3 → 6 share one conversation, as in the specification

test('TEST 1: "2023 to 2026" after a chart request is the period of the active task, not subtraction', async () => {
  benchmark = conversation();
  await benchmark.say('Create a pie chart for Indian software development companies.', {
    reply: chart('pie', ['TCS', 'Infosys', 'HCLTech'], [29, 18, 13]),
  });
  await benchmark.say('Which years?', {
    reply: 'The chart uses FY2025 figures. Which years would you like?',
  });
  const turn = await benchmark.say('2023 to 2026', {
    reply: chart(
      'pie',
      ['2023', '2024', '2025', '2026'],
      [27, 28, 29, 31],
      'Estimates; 2026 is a projection.',
    ),
  });
  assert.equal(turn.context.intent, 'FOLLOW_UP');
  assert.equal(turn.context.taskIntent, 'CHART_GENERATION');
  assert.equal(turn.context.operation, 'UPDATE_DATE_RANGE');
  assert.ok(turn.modelCalled, 'the chart is regenerated by the model, not answered as arithmetic');
  const sent = allText(turn.sent);
  assert.match(sent, /ACTIVE TASK/);
  assert.match(sent, /"start_year":2023,"end_year":2026/);
  assert.match(sent, /"previous_output":"pie_chart"/);
  assert.doesNotMatch(turn.sent[0].content, /COMPUTED RESULT/);
  assert.doesNotMatch(turn.text, /= -3/);
});

test('TEST 1b (root cause): the same follow-up written "2023-2026" was answered "-3" without the orchestrator', async () => {
  const before = process.env.CONTEXT_ORCHESTRATOR;
  try {
    process.env.CONTEXT_ORCHESTRATOR = 'off';
    const legacy = conversation();
    await legacy.say('Create a pie chart for Indian software development companies.', {
      reply: chart('pie', ['A', 'B'], [1, 2]),
    });
    const old = await legacy.say('2023-2026');
    assert.equal(old.text, '**2023-2026 = -3**', 'baseline behaviour (the bug)');
    assert.equal(old.modelCalled, false);
  } finally {
    process.env.CONTEXT_ORCHESTRATOR = before;
  }
  const fixed = conversation();
  await fixed.say('Create a pie chart for Indian software development companies.', {
    reply: chart('pie', ['A', 'B'], [1, 2]),
  });
  const now = await fixed.say('2023-2026', { reply: chart('pie', ['2023', '2026'], [1, 2]) });
  assert.equal(now.context.operation, 'UPDATE_DATE_RANGE');
  assert.notEqual(now.text, '**2023-2026 = -3**');
});

test('TEST 2: "Calculate 2023 minus 2026" is computed exactly (-3) without a model call', async () => {
  const turn = await conversation().say('Calculate 2023 minus 2026');
  assert.equal(turn.text, '**2023 - 2026 = -3**');
  assert.equal(turn.modelCalled, false);
  assert.equal(turn.context.intent, 'MATH');
  // Inside a chart conversation too.
  const inChart = await benchmark.say('Calculate 2023 minus 2026');
  assert.equal(inChart.text, '**2023 - 2026 = -3**');
});

test('TEST 3: "Make it a bar chart" keeps the topic, period and data, and changes only the chart type', async () => {
  const turn = await benchmark.say('Make it a bar chart', {
    reply: chart(
      'bar',
      ['2023', '2024', '2025', '2026'],
      [27, 28, 29, 31],
      'Estimates; 2026 is a projection.',
    ),
  });
  assert.equal(turn.context.operation, 'UPDATE_CHART_TYPE');
  const block = turn.sent.find((m) => /^ACTIVE TASK/.test(m.content))?.content || '';
  assert.match(block, /"chart_type":"bar"/);
  assert.match(block, /"topic":"indian software development companies"/);
  assert.match(block, /"date_range":\{"start":\{[^}]*"year":2023/);
  // The previous chart (its data and its format) reaches the model exactly once.
  assert.equal(
    (allText(turn.sent).match(/"labels":\["2023","2024","2025","2026"\]/g) || []).length,
    1,
  );
  assert.match(block, /Output: Open the reply with a code fence whose tag is the word chart/);
  assert.match(block, /unchanged: [^\n]*topic/);
  const compare = await benchmark.say('Compare with Infosys', {
    reply: chart('bar', ['2023', '2026'], [27, 31]),
  });
  assert.equal(compare.context.operation, 'ADD_COMPARISON');
  assert.match(allText(compare.sent), /"comparison_targets":\["infosys"\]/i);
});

test('TEST 4: a PDF uploaded in chat 1 answers a question in chat 3 (after an unrelated chat 2)', async () => {
  const doc = await upload(
    'leave-policy.pdf',
    pdf([
      'Leave policy of Chanakya Labs.',
      'Every employee gets 12 days of casual leave per year.',
      'The notice period is 60 days.',
    ]),
  );
  const chat1 = conversation();
  await chat1.say('Summarize this PDF', {
    attachmentIds: [doc.id],
    reply: 'It is a leave policy.',
  });
  await conversation().say('What is the capital of France?', { reply: 'Paris.' });
  const chat3 = await conversation().say('What does the PDF I uploaded say about casual leave?', {
    reply: 'It grants 12 days of casual leave per year.',
  });
  assert.ok(
    chat3.sources.some((s) => s.filename === 'leave-policy.pdf'),
    JSON.stringify(chat3.sources),
  );
  assert.match(allText(chat3.sent), /12 days of casual leave/);
  // Implicit mixing stays off: a chat that does not refer to an upload gets none.
  const plain = await conversation().say('Tell me about casual leave in general', {
    reply: 'General answer.',
  });
  assert.equal(plain.sources.length, 0);
  test.pdfId = doc.id;
  test.pdfChat = chat1;
});

test('TEST 5: "My name is Ravi" in chat 1 is known in chat 5', async () => {
  await conversation().say('My name is Ravi.', { reply: 'Nice to meet you, Ravi.' });
  for (let i = 0; i < 3; i += 1)
    await conversation().say(`Unrelated question number ${i + 2} about tea`, {
      reply: 'Tea answer.',
    });
  const turn = await conversation().say('What is my name?', { reply: 'Your name is Ravi.' });
  assert.match(turn.sent[0].content, /Name: Ravi\b/);
  assert.equal(turn.context.intent, 'MEMORY_RETRIEVAL');
});

test('TEST 6: "Explain VLSI" after the benchmark starts a new topic without the benchmark context', async () => {
  const turn = await benchmark.say('Explain VLSI', {
    reply: 'VLSI (very-large-scale integration) is ...',
  });
  assert.equal(turn.context.dialogueAct, 'NEW_TOPIC');
  const sent = allText(turn.sent.slice(1));
  assert.doesNotMatch(sent, /software development|pie chart|ACTIVE TASK|Revenue benchmark/i);
  assert.equal(
    turn.sent.filter((m) => m.role === 'assistant').length,
    0,
    'no earlier turns are re-sent',
  );
});

test('TEST 7: "Convert this to Word using the same formatting" converts the uploaded PDF', async () => {
  const turn = await test.pdfChat.say('Convert this to Word using the same formatting');
  assert.match(turn.text, /#chanakya-(?:output|docintel)=/, turn.text);
  assert.match(turn.text, /\.docx/i);
  assert.equal(
    turn.modelCalled,
    false,
    'the document engine converts it; the model does not write instructions',
  );
  assert.ok(
    ['DOCUMENT_CONVERSION', 'FOLLOW_UP'].includes(turn.context.intent),
    JSON.stringify(turn.context),
  );
});

test('TEST 8: "Make it better" refines the active task, or asks exactly one question when there is none', async () => {
  const fresh = await conversation().say('Make it better');
  assert.equal(fresh.modelCalled, false);
  assert.equal(fresh.context.operation, 'CLARIFY');
  assert.equal((fresh.text.match(/\?/g) || []).length, 1, fresh.text);
  const letter = conversation();
  await letter.say('Write a short leave request email to my manager', {
    reply: 'Dear Sir, I request leave on Friday. Regards.',
  });
  const better = await letter.say('Make it better', {
    reply: 'Dear Mr. Kumar, I would like to request ...',
  });
  assert.equal(better.context.operation, 'REFINE');
  assert.match(allText(better.sent), /leave request email/i);
});

test("TEST 9: two users never see each other's memory, context or documents", async () => {
  const name = await conversation(other).say('What is my name?', {
    reply: 'I do not know your name yet.',
  });
  assert.doesNotMatch(name.sent[0].content, /Ravi/);
  const pdfQuestion = await conversation(other).say(
    'What does the PDF I uploaded say about casual leave?',
    { reply: 'I cannot find a PDF.' },
  );
  assert.equal(pdfQuestion.sources.length, 0);
  assert.doesNotMatch(allText(pdfQuestion.sent), /12 days of casual leave/);
  const chartRef = await conversation(other).say('make the benchmark chart a line chart', {
    reply: chart('line', ['x'], [1]),
  });
  assert.doesNotMatch(allText(chartRef.sent), /Indian software|HCLTech/);
  const store = contextOrchestrator.store();
  assert.equal(
    store.searchMemories(other.id, 'software development companies benchmark').length,
    0,
  );
  assert.equal(store.listTasks(other.id, benchmark.conversationId).length, 0);
});

test('TEST 10: selective context vs the full history — token report', async () => {
  const long = conversation();
  const topics = [
    'monsoon patterns',
    'Chola temple architecture',
    'Rust ownership',
    'compound interest',
    'the Silk Road',
    'protein folding',
  ];
  for (let i = 0; i < 12; i += 1)
    await long.say(`Explain ${topics[i % topics.length]} in detail, part ${i + 1}`, {
      reply: `${topics[i % topics.length]}: ${'A detailed explanation sentence. '.repeat(45)}`,
    });
  await long.say('Draw a line chart of rice production by year', {
    reply: chart('line', ['2019', '2020', '2021'], [7.1, 7.4, 7.9]),
  });
  const followUp = 'from 2015 to 2021';
  const tokensOf = (messages) =>
    messages.reduce((sum, m) => sum + estimateTokens(String(m.content || '')), 0);
  const historyBefore = [...long.history];
  const on = await long.say(followUp, { reply: chart('line', ['2015', '2021'], [6.5, 7.9]) });
  const onTokens = tokensOf(on.sent);
  // Same request with the orchestrator off (existing ContextSelector only) and with the naive full history.
  const before = process.env.CONTEXT_ORCHESTRATOR;
  let offTokens;
  try {
    process.env.CONTEXT_ORCHESTRATOR = 'off';
    const replay = conversation();
    for (let i = 0; i < 12; i += 1)
      await replay.say(`Explain ${topics[i % topics.length]} in detail, part ${i + 1}`, {
        reply: `${topics[i % topics.length]}: ${'A detailed explanation sentence. '.repeat(45)}`,
      });
    await replay.say('Draw a line chart of rice production by year', {
      reply: chart('line', ['2019', '2020', '2021'], [7.1, 7.4, 7.9]),
    });
    const off = await replay.say(followUp, { reply: 'ok' });
    offTokens = tokensOf(off.sent);
    if (process.env.DEBUG_TOKENS)
      for (const [label, list] of [
        ['ON', on.sent],
        ['OFF', off.sent],
      ])
        console.log(
          label,
          list
            .map(
              (m) =>
                `${m.role}:${estimateTokens(String(m.content || ''))}:${String(m.content || '')
                  .slice(0, 70)
                  .replace(/\s+/g, ' ')}`,
            )
            .join(' || '),
        );
  } finally {
    process.env.CONTEXT_ORCHESTRATOR = before;
  }
  // Naive: the same system prompt + every earlier turn + the message (what sending the whole history would cost).
  const naive = tokensOf(on.sent.slice(0, 1)) + tokensOf(historyBefore) + estimateTokens(followUp);
  console.log(
    `[TEST 10] prompt tokens for "${followUp}" after 26 turns — naive full history ≈ ${naive}, existing ContextSelector ${offTokens}, Context Orchestrator ${onTokens} (${(100 * (1 - onTokens / naive)).toFixed(1)}% below naive, ${(100 * (1 - onTokens / offTokens)).toFixed(1)}% below ContextSelector)`,
  );
  assert.equal(on.context.operation, 'UPDATE_DATE_RANGE');
  assert.ok(onTokens < offTokens, `${onTokens} < ${offTokens}`);
  assert.ok(onTokens < naive * 0.5);
  assert.match(allText(on.sent), /rice production/);
});

test('a chart request answered in prose gets a validated chart appended (safe repair), never a fake one', async () => {
  generateReplies = [
    JSON.stringify({
      chartType: 'bar',
      title: 'Literacy',
      xTitle: 'State',
      yTitle: '%',
      labels: ['Kerala', 'Goa'],
      series: [{ name: 'Literacy rate', values: [94, 88.7] }],
      estimated: true,
    }),
  ];
  const turn = await conversation().say('Draw a bar chart of literacy rate in Kerala and Goa', {
    reply: 'Kerala has the highest literacy, followed by Goa. The bars would show Kerala higher.',
  });
  assert.match(turn.text, /```chart\n\{"chartType":"bar"/);
  assert.match(turn.text, /estimates/i);
  generateReplies = ['{"error":"no reliable data"}'];
  const none = await conversation().say('Plot the number of unicorn startups in Mars colonies', {
    reply: 'Here is a description of the chart.',
  });
  assert.match(none.text, /No chart was drawn/);
  assert.doesNotMatch(none.text, /```chart/);
});
