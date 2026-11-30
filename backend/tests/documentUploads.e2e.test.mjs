// End-to-end: the existing upload section's backend (resumable chunked sessions, background
// indexing jobs, archives, new formats, incremental re-indexing) and the existing chat using
// Knowledge uploads for exact data requests and exporting the previous answer. Real routes,
// real SQLite/FTS5, fake local Ollama.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import JSZip from 'jszip';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-uploads-e2e-'));
process.env.APP_DATA_PATH = dataDir;
process.env.INDICTRANS_SERVICE_URL = 'http://127.0.0.1:1';
process.env.TOOL_ENGINE_SESSION_SECRET = 'e2e-test-secret-for-signing-proposals-0123456789';
process.env.UPLOAD_CHUNK_SIZE_MB = String(64 / 1024); // 64 KB chunks: several per test file

let chatReplies = [];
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
    if (request.url === '/api/chat') {
      const reply = chatReplies.length ? chatReplies.shift() : 'Model answer.';
      if (body.stream === false)
        return json({ message: { role: 'assistant', content: reply }, done: true });
      response.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      response.write(
        `${JSON.stringify({ message: { role: 'assistant', content: reply }, done: false })}\n`,
      );
      return response.end(`${JSON.stringify({ done: true, eval_count: 3 })}\n`);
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
const { fileAgentRouter } = await import('../src/routes/fileAgent.js');
const { db } = await import('../src/services/db.js');
const { createSession } = await import('../src/services/sessionService.js');
const { getDocument } = await import('../src/services/documentsStore.js');
const { getAllDocumentChunks } = await import('../src/docqa/structuredStore.js');
const { parseDocument } = await import('../src/docintel/parser.js');
const { folderDocumentIds } = await import('../src/docintel/knowledgeScope.js');
const { parseListing, findArchiveTool } = await import('../src/services/archiveExtractor.js');
const { routeAnswerExport } = await import('../src/docintel/agent.js');
const { ValidationError } = await import('../src/lib/validate.js');

const users = [crypto.randomUUID(), crypto.randomUUID()];
for (const [i, id] of users.entries())
  db.prepare(
    "INSERT INTO users (id, username, displayName, passwordHash, salt) VALUES (?, ?, 'Tester', 'x', 'y')",
  ).run(id, `uploader${i}`);
const tokens = users.map((id) => createSession(id).token);

const app = express();
app.use(express.json({ limit: '5mb' }));
app.use('/api/upload', uploadRouter);
app.use('/api/chat', chatRouter);
app.use('/api/file-agent', fileAgentRouter);
app.use((error, _request, response, _next) =>
  response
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

const auth = (token = tokens[0]) => ({ Authorization: `Bearer ${token}` });
async function api(method, url, body, token = tokens[0], headers = {}) {
  const r = await fetch(`${base}/api${url}`, {
    method,
    headers: {
      ...auth(token),
      ...(body && !Buffer.isBuffer(body) ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body),
  });
  const text = await r.text();
  return { status: r.status, body: text ? JSON.parse(text) : null };
}

/** The frontend's resumable flow: session → chunks (any order) → job → poll. */
async function resumableUpload(files, { purpose = 'knowledge', token = tokens[0] } = {}) {
  const sessionIds = [];
  for (const file of files) {
    const s = await api(
      'POST',
      '/upload/sessions',
      {
        name: file.name,
        size: file.bytes.length,
        relativePath: file.relativePath,
        fingerprint: `${file.relativePath || file.name}|${file.bytes.length}|1`,
      },
      token,
    );
    assert.equal(s.status, 201, JSON.stringify(s.body));
    const order = [...Array(s.body.totalChunks).keys()].reverse();
    for (const n of order) {
      if (s.body.received.includes(n)) continue;
      const part = file.bytes.subarray(n * s.body.chunkSize, (n + 1) * s.body.chunkSize);
      const put = await api('PUT', `/upload/sessions/${s.body.id}/chunks/${n}`, part, token, {
        'Content-Type': 'application/octet-stream',
      });
      assert.equal(put.status, 200, JSON.stringify(put.body));
    }
    sessionIds.push(s.body.id);
  }
  const job = await api('POST', '/upload/jobs', { sessionIds, purpose }, token);
  assert.equal(job.status, 202, JSON.stringify(job.body));
  for (;;) {
    const state = await api('GET', `/upload/jobs/${job.body.id}`, undefined, token);
    assert.equal(state.status, 200);
    if (!['queued', 'running'].includes(state.body.status)) return state.body;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function chat(body, token = tokens[0]) {
  const r = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...auth(token) },
    body: JSON.stringify({ history: [], conversationId: crypto.randomUUID(), ...body }),
  });
  const events = (await r.text())
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  return {
    status: r.status,
    events,
    text: events
      .filter((e) => e.type === 'token')
      .map((e) => e.text)
      .join(''),
  };
}

// Sales ledger: P101–P130, Amount = id × 10 (P110–P115 total = 6,750).
const ledger = Buffer.from(
  [
    'Invoice ID,Customer,Region,Amount',
    ...Array.from({ length: 30 }, (_, i) => {
      const n = 101 + i;
      return `P${n},Customer ${n},${n % 2 ? 'Chennai' : 'Madurai'},${n * 10}`;
    }),
  ].join('\n'),
);
// > 3 chunks of 64 KB.
const bigText = Buffer.from(
  Array.from({ length: 4000 }, (_, i) => `Line ${i}: the quarterly compliance note ${i}.`).join(
    '\n',
  ),
);

async function pptx() {
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
  );
  zip.file(
    'ppt/presentation.xml',
    '<p:presentation xmlns:p="p" xmlns:r="r"><p:sldIdLst><p:sldId id="257" r:id="rId3"/><p:sldId id="256" r:id="rId2"/></p:sldIdLst></p:presentation>',
  );
  zip.file(
    'ppt/_rels/presentation.xml.rels',
    '<Relationships><Relationship Id="rId2" Type="slide" Target="slides/slide1.xml"/><Relationship Id="rId3" Type="slide" Target="slides/slide2.xml"/></Relationships>',
  );
  const slide = (title, body) =>
    `<p:sld><p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>${title}</a:t></a:r></a:p></p:txBody></p:sp><p:sp><p:txBody><a:p><a:r><a:t>${body}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`;
  zip.file('ppt/slides/slide1.xml', slide('Roadmap', 'Launch in Coimbatore &amp; Salem'));
  zip.file('ppt/slides/slide2.xml', slide('Welcome', 'Agenda for the quarterly review'));
  zip.file(
    'ppt/slides/_rels/slide1.xml.rels',
    '<Relationships><Relationship Id="rId9" Type="http://x/notesSlide" Target="../notesSlides/notesSlide1.xml"/></Relationships>',
  );
  zip.file(
    'ppt/notesSlides/notesSlide1.xml',
    '<p:notes><p:sp><p:nvSpPr><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Mention the budget</a:t></a:r></a:p></p:txBody></p:sp></p:notes>',
  );
  return zip.generateAsync({ type: 'nodebuffer' });
}

let ledgerId;

test('resumable upload: chunks in any order, resume returns received chunks, owner-only, validated', async () => {
  const s = await api('POST', '/upload/sessions', {
    name: 'notes.txt',
    size: bigText.length,
    fingerprint: 'notes.txt|x|1',
  });
  assert.equal(s.status, 201);
  assert.ok(s.body.totalChunks >= 3);
  const first = bigText.subarray(0, s.body.chunkSize);
  assert.equal((await api('PUT', `/upload/sessions/${s.body.id}/chunks/0`, first)).status, 200);
  // The same file again resumes the same session with chunk 0 already stored.
  const again = await api('POST', '/upload/sessions', {
    name: 'notes.txt',
    size: bigText.length,
    fingerprint: 'notes.txt|x|1',
  });
  assert.equal(again.body.id, s.body.id);
  assert.deepEqual(again.body.received, [0]);
  // Another user cannot see or write it.
  assert.equal(
    (await api('GET', `/upload/sessions/${s.body.id}`, undefined, tokens[1])).status,
    400,
  );
  assert.equal(
    (await api('PUT', `/upload/sessions/${s.body.id}/chunks/1`, first, tokens[1])).status,
    400,
  );
  // Wrong size and wrong checksum are rejected.
  assert.equal(
    (await api('PUT', `/upload/sessions/${s.body.id}/chunks/1`, Buffer.from('short'))).status,
    400,
  );
  const second = bigText.subarray(s.body.chunkSize, 2 * s.body.chunkSize);
  assert.equal(
    (
      await api('PUT', `/upload/sessions/${s.body.id}/chunks/1`, second, tokens[0], {
        'X-Chunk-Sha256': '0'.repeat(64),
      })
    ).status,
    400,
  );
  // A job cannot start before every chunk arrived.
  const early = await api('POST', '/upload/jobs', { sessionIds: [s.body.id] });
  assert.equal(early.status, 400);
  assert.match(early.body.error, /not finished uploading/);
  await api('DELETE', `/upload/sessions/${s.body.id}`);
  // Empty / unsafe input.
  assert.equal((await api('POST', '/upload/sessions', { name: 'a.txt', size: 0 })).status, 400);
  assert.equal(
    (await api('POST', '/upload/sessions', { name: 'a.txt', size: 5, relativePath: '../x/a.txt' }))
      .status,
    400,
  );
});

test('folder upload runs as a background job, keeps the hierarchy and indexes every file', async () => {
  const job = await resumableUpload([
    { name: 'ledger.csv', relativePath: 'Finance/Invoices/ledger.csv', bytes: ledger },
    { name: 'notes.txt', relativePath: 'Finance/notes.txt', bytes: bigText },
    { name: 'empty.bin', relativePath: 'Finance/empty.bin', bytes: Buffer.from('xx') },
  ]);
  assert.equal(job.status, 'done', JSON.stringify(job));
  assert.equal(job.total, 3);
  const byName = Object.fromEntries(job.documents.map((d) => [d.name, d]));
  assert.equal(byName['ledger.csv'].relativePath, 'Finance/Invoices/ledger.csv');
  assert.equal(byName['ledger.csv'].folder, 'Finance/Invoices');
  assert.equal(byName['notes.txt'].characters, bigText.toString().length);
  assert.deepEqual(
    job.skipped.map((s) => s.name),
    ['empty.bin'],
  );
  ledgerId = byName['ledger.csv'].id;
  assert.ok(getDocument(ledgerId, users[0]).contentHash);
  assert.deepEqual(await folderDocumentIds(users[0], 'what is in the Invoices folder?'), [
    ledgerId,
  ]);
  assert.equal((await folderDocumentIds(users[0], 'summarize the Finance folder')).length, 2);
  assert.deepEqual(await folderDocumentIds(users[0], 'what is an invoice?'), []);
});

test('incremental indexing: an unchanged re-upload is reused, a changed file replaces its index', async () => {
  const same = await resumableUpload([
    { name: 'ledger.csv', relativePath: 'Finance/Invoices/ledger.csv', bytes: ledger },
  ]);
  assert.equal(same.documents[0].id, ledgerId);
  assert.equal(same.documents[0].unchanged, true);
  const changed = Buffer.concat([ledger, Buffer.from('\nP131,Customer 131,Chennai,1310')]);
  const next = await resumableUpload([
    { name: 'ledger.csv', relativePath: 'Finance/Invoices/ledger.csv', bytes: changed },
  ]);
  assert.notEqual(next.documents[0].id, ledgerId);
  assert.equal(getDocument(ledgerId, users[0]), null, 'previous index retired');
  ledgerId = next.documents[0].id;
});

test('ZIP archives expand into searchable member documents with their archive paths', async () => {
  const zip = new JSZip();
  zip.file('reports/summary.txt', 'Quarterly summary: revenue grew in Salem.');
  zip.file(
    'reports/page.html',
    '<html><body><h1>Policy</h1><p>Leave &amp; travel rules</p><script>x()</script></body></html>',
  );
  zip.file('photo.png', Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  zip.file('inner.zip', Buffer.from('PK\x03\x04nested'));
  zip.file('__MACOSX/._summary.txt', 'junk');
  const bytes = await zip.generateAsync({ type: 'nodebuffer' });
  const form = new FormData();
  form.append('purpose', 'knowledge');
  form.append('documents', new Blob([bytes]), 'pack.zip');
  const r = await fetch(`${base}/api/upload`, { method: 'POST', headers: auth(), body: form });
  const body = await r.json();
  assert.equal(r.status, 201, JSON.stringify(body));
  assert.deepEqual(body.documents.map((d) => d.relativePath).sort(), [
    'pack.zip/reports/page.html',
    'pack.zip/reports/summary.txt',
  ]);
  assert.deepEqual(body.skipped.map((s) => s.name).sort(), [
    'pack.zip/inner.zip',
    'pack.zip/photo.png',
  ]);
  const html = body.documents.find((d) => d.name === 'page.html');
  const text = getAllDocumentChunks(html.id, users[0]).join('\n');
  assert.match(text, /# Policy/);
  assert.match(text, /Leave & travel rules/);
  assert.doesNotMatch(text, /x\(\)/);
  // No extraction folders are left behind.
  const uploads = path.join(dataDir, 'storage', 'uploads');
  assert.deepEqual(
    fs.readdirSync(uploads).filter((n) => n.startsWith('extract-')),
    [],
  );
});

test('archives: wrong signatures are rejected; listings with links are refused', async () => {
  const form = new FormData();
  form.append('purpose', 'knowledge');
  form.append('documents', new Blob([Buffer.from('not a rar')]), 'fake.rar');
  const r = await fetch(`${base}/api/upload`, { method: 'POST', headers: auth(), body: form });
  const body = await r.json();
  assert.equal(body.documents.length, 0);
  assert.match(body.skipped[0].reason, /does not match its \.rar extension/);
  assert.throws(
    () => parseListing('lrwxr-xr-x  0 0 0 0 Jan  1 00:00 link -> /etc/passwd\n'),
    /links/,
  );
  assert.deepEqual(
    parseListing(
      '-rw-r--r--  0 0 0 12 Jan  1 00:00 a b.txt\ndrwxr-xr-x  0 0 0 0 Jan  1 00:00 dir/\n',
    ),
    { entries: 2, expanded: 12 },
  );
  assert.ok((await findArchiveTool()) === null || typeof (await findArchiveTool()) === 'string');
});

test('PPTX: slides in presentation order with notes, slide-tagged chunks', async () => {
  const bytes = await pptx();
  const file = path.join(dataDir, 'deck.pptx');
  fs.writeFileSync(file, bytes);
  const doc = await parseDocument(file, 'deck.pptx');
  assert.equal(doc.metadata.slides, 2);
  assert.deepEqual(
    doc.blocks.filter((b) => b.type === 'heading').map((b) => b.text),
    ['Slide 1: Welcome', 'Slide 2: Roadmap'],
  );
  assert.match(doc.text, /Launch in Coimbatore & Salem/);
  assert.match(doc.text, /Speaker notes: Mention the budget/);
  const job = await resumableUpload([{ name: 'deck.pptx', bytes }]);
  assert.equal(job.documents.length, 1, JSON.stringify(job));
  const chunks = getAllDocumentChunks(job.documents[0].id, users[0]);
  assert.ok(
    chunks.some((c) => /^\[Slide 2\] .*Coimbatore/s.test(c)),
    chunks.join('\n'),
  );
});

test('chat uses Knowledge uploads for exact data requests: filter, calculate, then Generate PDF', async () => {
  chatReplies = ['THE MODEL SHOULD NOT BE ASKED'];
  const range = await chat({ message: 'Show P110 to P115' });
  assert.deepEqual(
    range.events.filter((e) => e.type === 'error'),
    [],
  );
  for (const id of ['P110', 'P111', 'P112', 'P113', 'P114', 'P115'])
    assert.match(range.text, new RegExp(`\\| ${id} \\|`), range.text);
  assert.doesNotMatch(range.text, /\| P116 \|/);
  assert.doesNotMatch(range.text, /THE MODEL SHOULD NOT BE ASKED/);
  const sources = range.events.find((e) => e.type === 'sources')?.sources || [];
  assert.equal(sources[0]?.filename, 'ledger.csv');
  assert.equal(sources[0]?.scope, 'knowledge');

  const history = [
    { role: 'user', content: 'Show P110 to P115' },
    { role: 'assistant', content: range.text },
  ];
  // Right after the range, the total covers those rows: (110 + … + 115) × 10.
  // (The desktop app's history also ends with the message being sent.)
  const total = await chat({
    message: 'Calculate total amount',
    history: [...history, { role: 'user', content: 'Calculate total amount' }],
  });
  assert.match(total.text, /\*\*SUM of Amount \(column D\) = 6,750\*\*/, total.text);
  assert.match(total.text, /Only P110–P115 from your previous request/);
  // Without that context (or when asked for all rows) it is the whole sheet: (101 + … + 131) × 10.
  const whole = await chat({ message: 'Calculate total amount' });
  assert.match(whole.text, /\*\*SUM of Amount \(column D\) = 35,960\*\*/, whole.text);
  const all = await chat({ message: 'Calculate the total amount for all rows', history });
  assert.match(all.text, /= 35,960\*\*/, all.text);

  const pdf = await chat({
    message: 'Generate PDF',
    history: [
      { role: 'user', content: 'Show P110 to P115' },
      { role: 'assistant', content: range.text },
    ],
  });
  const outputId = pdf.text.match(/#chanakya-output=([0-9a-f-]{36})/)?.[1];
  assert.ok(outputId, pdf.text);
  assert.match(pdf.text, /✓/);
  const file = await fetch(`${base}/api/file-agent/outputs/${outputId}`, { headers: auth() });
  assert.equal(file.status, 200);
  assert.equal(
    Buffer.from(await file.arrayBuffer())
      .subarray(0, 5)
      .toString(),
    '%PDF-',
  );
  // The other user's chat never sees this user's Knowledge files.
  chatReplies = ['Other user answer.'];
  const other = await chat({ message: 'Show P110 to P115' }, tokens[1]);
  assert.doesNotMatch(other.text, /\| P110 \|/);
  chatReplies = [];
});

test('ordinary chat is unchanged: no Knowledge lookups without real IDs or columns', async () => {
  chatReplies = ['Paris.'];
  const plain = await chat({ message: 'What is the capital of France?' });
  assert.equal(plain.text, 'Paris.');
  chatReplies = ['Twelve.'];
  const count = await chat({ message: 'how many months are in a year?' });
  assert.equal(count.text, 'Twelve.');
  assert.equal(routeAnswerExport('create a leave letter in Word'), null);
  assert.equal(routeAnswerExport('Generate PDF').action, 'export');
  // The verb can come anywhere; a request that names a new topic is not an export.
  assert.equal(routeAnswerExport('above response give to pdf format')?.output, 'pdf');
  assert.equal(routeAnswerExport('Chandrayaan-3 pathi oru PDF venum'), null);
  chatReplies = [];
});

test('a document request about a topic is generated as a file, questions are not', async () => {
  const { routeTask } = await import('../src/docintel/agent.js');
  for (const [phrase, output] of [
    ['Chandrayaan-3 pathi oru PDF venum', 'pdf'],
    ['create a document about Chandrayaan-3', 'pdf'],
    ['Can you make a PDF about solar energy?', 'pdf'],
    ['give me a word document on climate change', 'docx'],
    ['I need a ppt on photosynthesis', 'pptx'],
  ]) {
    const task = routeTask(phrase, []);
    assert.equal(task?.action, 'generate', phrase);
    assert.equal(task.output, output, phrase);
  }
  for (const phrase of ['pdf venum', 'How do I make a PDF?', 'can I convert word to pdf?'])
    assert.equal(routeTask(phrase, []), null, phrase);
});

test('"PDF venum" after a code answer exports that answer, code lines intact', async () => {
  for (const phrase of [
    'pdf venum',
    'I need this in PDF',
    'give this code as pdf',
    'PDF la kudu',
    'convert it to pdf',
  ])
    assert.equal(routeAnswerExport(phrase)?.output, 'pdf', phrase);
  assert.equal(routeAnswerExport('write a VBA macro that sorts a sheet'), null);
  const vba = [
    'Here is the VBA macro:',
    '',
    '```vba',
    'Sub SortSheet()',
    '',
    '    Range("A1").Sort Key1:=Range("A2")',
    'End Sub',
    '```',
    '',
    'Run it with Alt+F8.',
  ].join('\n');
  chatReplies = ['THE MODEL SHOULD NOT BE ASKED'];
  const r = await chat({
    message: 'pdf venum',
    history: [
      { role: 'user', content: 'write a VBA macro that sorts a sheet' },
      { role: 'assistant', content: vba },
    ],
  });
  chatReplies = [];
  const id = r.text.match(/#chanakya-output=([0-9a-f-]{36})/)?.[1];
  assert.ok(id, r.text);
  const word = await chat({
    message: 'save it as word',
    history: [
      { role: 'user', content: 'write a VBA macro that sorts a sheet' },
      { role: 'assistant', content: vba },
    ],
  });
  const wordId = word.text.match(/#chanakya-output=([0-9a-f-]{36})/)?.[1];
  const file = await fetch(`${base}/api/file-agent/outputs/${wordId}`, { headers: auth() });
  const docx = await JSZip.loadAsync(Buffer.from(await file.arrayBuffer()));
  const xml = await docx.file('word/document.xml').async('string');
  assert.match(xml, /Sub SortSheet\(\)/);
  assert.match(xml, /xml:space="preserve">    Range\(&quot;A1&quot;\)/);
});

test('a follow-up without new files answers from the latest upload, not an earlier one', async () => {
  const conversationId = crypto.randomUUID();
  const policy = await resumableUpload(
    [
      {
        name: 'leave-policy.txt',
        bytes: Buffer.from('Casual leave: every employee gets 12 days of casual leave a year.'),
      },
    ],
    { purpose: 'attachment' },
  );
  const staff = await resumableUpload(
    [
      {
        name: 'staff.csv',
        bytes: Buffer.from(
          'Employee,Department,Casual Leave Taken\nKavya,Sales,8\nRavi,Accounts,3\n',
        ),
      },
    ],
    { purpose: 'attachment' },
  );
  const sourceNames = (reply) =>
    (reply.events.find((e) => e.type === 'sources')?.sources || []).map((s) => s.filename);

  chatReplies = ['Twelve days.'];
  const first = await chat({
    conversationId,
    message: 'how many casual leave days do employees get?',
    attachmentIds: [policy.documents[0].id],
  });
  assert.deepEqual([...new Set(sourceNames(first))], ['leave-policy.txt']);
  chatReplies = ['Kavya took 8.'];
  const second = await chat({
    conversationId,
    message: 'how much casual leave did Kavya take?',
    attachmentIds: [staff.documents[0].id],
  });
  assert.deepEqual([...new Set(sourceNames(second))], ['staff.csv']);

  // No files on this turn: the earlier policy text matches "casual leave" too, but the
  // question belongs to the spreadsheet uploaded last.
  chatReplies = ['Ravi took 3.'];
  const followUp = await chat({ conversationId, message: 'how much casual leave did Ravi take?' });
  assert.deepEqual([...new Set(sourceNames(followUp))], ['staff.csv'], followUp.text);

  // Naming the earlier file brings it back.
  chatReplies = ['Twelve days.'];
  const named = await chat({
    conversationId,
    message: 'what does the leave policy say about casual leave?',
  });
  assert.deepEqual([...new Set(sourceNames(named))], ['leave-policy.txt'], named.text);
  chatReplies = [];
});
