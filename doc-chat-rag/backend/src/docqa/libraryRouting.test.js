import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'library-routing-e2e-'));
process.env.APP_DATA_PATH = dataDir;
process.env.INDICTRANS_SERVICE_URL = 'http://127.0.0.1:1';

// Deterministic bag-of-words embeddings so semantic similarity works realistically without live Ollama.
const STOP = new Set(
  'the a an is are was were of in on to and or what who how did does do for by it this that about details'.split(
    ' ',
  ),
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
    if (request.url === '/api/generate') return json({ response: '{}', done: true });
    if (request.url === '/api/chat') {
      chatBodies.push(body);
      const reply = 'Grounded answer.';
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
const { chatRouter } = await import('../routes/chat.js');
const { uploadRouter } = await import('../routes/upload.js');
const { db } = await import('../services/db.js');
const { createSession } = await import('../services/sessionService.js');
const { boundedEditDistance, fuzzyTokenMatch } = await import('./structuredStore.js');
const { namedDocuments } = await import('./conversationScope.js');
const { ragInlet } = await import('./ragPipeline.js');
const { ANSWER_MODES, QUERY_TYPES, classifyQuery, refineWithModel, verifyRetrievedLibraryRelevance } =
  await import('./queryRouter.js');
const { getMessages } = await import('../services/historyService.js');
const { routeDocumentTask } = await import('../docintel/router.js');

const users = [crypto.randomUUID(), crypto.randomUUID()];
for (const [i, id] of users.entries())
  db.prepare(
    "INSERT INTO users (id, username, displayName, passwordHash, salt) VALUES (?, ?, 'Tester', 'x', 'y')",
  ).run(id, `libuser${i}`);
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
  server.closeAllConnections?.();
  server.close();
  ollama.closeAllConnections?.();
  ollama.close();
  try {
    db.close();
  } catch {}
  try {
    fs.rmSync(dataDir, { recursive: true, force: true });
  } catch {}
});

async function uploadLibraryDoc(text, name, token = tokens[0]) {
  const form = new FormData();
  form.append('purpose', 'knowledge');
  form.append('documents', new Blob([text], { type: 'text/plain' }), name);
  const r = await fetch(`${base}/api/upload`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  });
  const body = await r.json();
  assert.equal(r.status, 201, JSON.stringify(body));
  return body.documents[0].id;
}

async function ask(
  conversationId,
  message,
  { token = tokens[0], history = [], sourceMode = 'auto', regenerate = false, userMessageId } = {},
) {
  const before = chatBodies.length;
  const r = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      conversationId,
      message,
      history,
      sourceMode,
      ...(regenerate ? { regenerate: true } : {}),
      ...(userMessageId ? { userMessageId } : {}),
    }),
  });
  const events = (await r.text())
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const body = chatBodies.slice(before).at(-1);
  const route = events.filter((e) => e.type === 'route').at(-1);
  const done = events.filter((e) => e.type === 'done').at(-1);
  return {
    status: r.status,
    route,
    done,
    provenance: done?.provenance || done?.message?.provenance || route?.provenance || null,
    errors: events.filter((e) => e.type === 'error'),
    text: events
      .filter((e) => e.type === 'token')
      .map((e) => e.text)
      .join(''),
    system: body?.messages?.find((m) => m.role === 'system')?.content || '',
  };
}

test('fuzzyTokenMatch handles typos on long names without false positives on short/unrelated words', () => {
  assert.equal(boundedEditDistance('deenthayalan', 'deenathayalan', 2), 1);
  assert.equal(boundedEditDistance('deenthayala', 'deenathayalan', 2), 2);
  assert.equal(fuzzyTokenMatch('deenthayalan', 'deenathayalan'), true);
  assert.equal(fuzzyTokenMatch('deenthayala', 'deenathayalan'), true);
  assert.equal(fuzzyTokenMatch('remedation', 'remediation'), true);
  assert.equal(fuzzyTokenMatch('france', 'finance'), false);
  assert.equal(fuzzyTokenMatch('code', 'node'), false);
  assert.equal(fuzzyTokenMatch('python', 'cython'), false);
});

test('namedDocuments matches suffix-stripped and typo-tolerant filenames without matching generic words', () => {
  const docs = [
    { id: 'd1', name: 'Deenathayalan_S-edited.pdf' },
    { id: 'd2', name: 'Vulnerability_Analysis_and_Remediation_Guide.docx' },
    { id: 'd3', name: 'leave-policy.pdf' },
  ];
  assert.deepEqual(
    namedDocuments(docs, 'what about deenthayala details').map((d) => d.id),
    ['d1'],
  );
  assert.deepEqual(
    namedDocuments(docs, 'what about deenthayalan details').map((d) => d.id),
    ['d1'],
  );
  assert.deepEqual(
    namedDocuments(docs, 'when did my friend leave?').map((d) => d.id),
    [],
  );
  assert.deepEqual(
    namedDocuments(docs, 'what is a vulnerability in software?').map((d) => d.id),
    [],
  );
});

test('ragInlet recognizes #library inline mention', () => {
  const res = ragInlet({
    message: '#library summarize everything',
    scopes: {
      knowledgeDocuments: [{ id: 'k1', name: 'Deenathayalan_S-edited.pdf' }],
    },
  });
  assert.equal(res.wantsKnowledge, true);
  assert.deepEqual(res.matchedDocumentIds, ['k1']);
  assert.equal(res.cleanMessage, 'summarize everything');
});

test('classifyQuery in knowledge scope never hijacks bare file operations or unrelated coding questions', () => {
  const docs = [{ id: 'k1', name: 'Deenathayalan_S-edited.pdf' }];
  const genPdf = classifyQuery({
    message: 'Generate PDF',
    documents: docs,
    lexical: { tokens: 1, coverage: 0, matched: 0, rowMatch: false },
    scope: 'knowledge',
  });
  assert.equal(genPdf.mode, ANSWER_MODES.GENERAL);

  const pythonFile = classifyQuery({
    message: 'how do I read the file line by line in python?',
    documents: docs,
    lexical: { tokens: 3, coverage: 0, matched: 0, rowMatch: false },
    scope: 'knowledge',
  });
  assert.equal(pythonFile.type, QUERY_TYPES.GENERAL);
  assert.equal(pythonFile.useDocuments, false);
});

test('e2e: Library uploads answer direct questions, typos, follow-ups, and #library while leaving general chat clean', async () => {
  const RESUME = [
    'Deenathayalan S - Resume',
    'Full Stack Developer | AI Engineer (GenAI & Agentic AI) | System Administrator',
    'Location: Bangalore | Email: deenathayalan9039@gmail.com | Phone: +91 93618 72670',
    'Experience: Built an IT Asset Management System reducing manual effort by 40 percent.',
    'Projects: Chanakya AI - Offline Desktop AI Assistant and Agent Platform using React, Node.js, Ollama and RAG.',
  ].join('\n\n');

  const SECURITY_GUIDE = [
    'Vulnerability Analysis and Remediation Guide',
    'CVE-2026-4410 SMB Signing Disabled: Enable mandatory SMB message signing via Group Policy.',
    'CVE-2026-5521 Weak TLS Cipher Suites: Disable TLS 1.0 and TLS 1.1 and enforce TLS 1.3.',
  ].join('\n\n');

  await uploadLibraryDoc(RESUME, 'Deenathayalan_S-edited.txt');
  await uploadLibraryDoc(SECURITY_GUIDE, 'Vulnerability_Analysis_and_Remediation_Guide.txt');

  // 1) Direct question with typo — no paperclip attachment, no magic "from my documents" phrase.
  const chatId = crypto.randomUUID();
  const history = [];
  const turn1 = await ask(chatId, 'what about deenthayala details', { history });
  assert.deepEqual(turn1.errors, []);
  assert.equal(turn1.route?.answerMode, 'document', JSON.stringify(turn1.route));
  assert.match(turn1.system, /DOCUMENT CONTEXT/);
  assert.match(turn1.system, /deenathayalan9039@gmail\.com/);
  assert.doesNotMatch(turn1.system, /CVE-2026-4410/);

  // 2) Follow-up turn stays focused on the Library document that answered Turn 1.
  history.push(
    { role: 'user', content: 'what about deenthayala details' },
    { role: 'assistant', content: turn1.text },
  );
  const turn2 = await ask(chatId, 'what projects did he build?', { history });
  assert.deepEqual(turn2.errors, []);
  assert.equal(turn2.route?.answerMode, 'document', JSON.stringify(turn2.route));
  assert.match(turn2.system, /DOCUMENT CONTEXT/);
  assert.match(turn2.system, /Chanakya AI/);

  // 3) Content-based question about the second Library document in a brand-new chat.
  const secTurn = await ask(
    crypto.randomUUID(),
    'how do I remediate SMB signing vulnerability?',
  );
  assert.deepEqual(secTurn.errors, []);
  assert.equal(secTurn.route?.answerMode, 'document', JSON.stringify(secTurn.route));
  assert.match(secTurn.system, /DOCUMENT CONTEXT/);
  assert.match(secTurn.system, /CVE-2026-4410/);
  assert.doesNotMatch(secTurn.system, /deenathayalan9039@gmail\.com/);

  // 4) Explicit "in my library" and "#library" queries include Library documents
  //    (either answered directly by Document Intelligence inspect or via RAG DOCUMENT CONTEXT).
  const explicitLib = await ask(crypto.randomUUID(), 'what is in my library?');
  assert.deepEqual(explicitLib.errors, []);
  assert.equal(explicitLib.route?.answerMode, 'document', JSON.stringify(explicitLib.route));
  assert.match(
    `${explicitLib.text}\n${explicitLib.system}`,
    /Deenathayalan_S-edited\.txt|Deenathayalan/,
  );

  const explicitLibRag = await ask(
    crypto.randomUUID(),
    'from my library, which email address is listed?',
  );
  assert.deepEqual(explicitLibRag.errors, []);
  assert.equal(explicitLibRag.route?.answerMode, 'document', JSON.stringify(explicitLibRag.route));
  assert.match(explicitLibRag.system, /DOCUMENT CONTEXT/);
  assert.match(explicitLibRag.system, /deenathayalan9039@gmail\.com/);

  const hashLib = await ask(crypto.randomUUID(), '#library which TLS versions should be disabled?');
  assert.deepEqual(hashLib.errors, []);
  assert.equal(hashLib.route?.answerMode, 'document', JSON.stringify(hashLib.route));
  assert.match(hashLib.system, /DOCUMENT CONTEXT/);
  assert.match(hashLib.system, /CVE-2026-5521/);

  // 5) Ordinary general chat & tech concept questions (even mentioning words like "code" / "Ollama" / "React"
  //    that appear in the user's resume) are NOT hijacked by Library documents or DocIntel explain.
  for (const generalPrompt of [
    'What is the capital of France?',
    'explain how claude code is working',
    'how to install ollama models',
    'explain how React hooks work',
  ]) {
    const general = await ask(crypto.randomUUID(), generalPrompt);
    assert.deepEqual(general.errors, [], generalPrompt);
    assert.doesNotMatch(general.system, /DOCUMENT CONTEXT/, generalPrompt);
    assert.doesNotMatch(general.system, /Deenathayalan|CVE-2026-4410/, generalPrompt);
  }

  // 6) Another user cannot see User 1's Library documents.
  const otherUser = await ask(crypto.randomUUID(), 'what about deenathayalan details', {
    token: tokens[1],
  });
  assert.deepEqual(otherUser.errors, []);
  assert.doesNotMatch(otherUser.system, /DOCUMENT CONTEXT/);
  assert.doesNotMatch(otherUser.system, /deenathayalan9039@gmail\.com/);
});

test('knowledge-scope partial 1-token overlap & model tie-break failure stay GENERAL and topical explain never hijacks docintel', async () => {
  const docs = [{ id: 'k1', name: 'Deenathayalan_S-edited.pdf', kind: 'pdf', tables: [] }];
  // 1 of 2 tokens matched ("code" in "claude code") + moderate semantic similarity -> must stay GENERAL
  const claudeCode = classifyQuery({
    message: 'explain how claude code is working',
    documents: docs,
    lexical: { tokens: 2, matched: 1, coverage: 0.5, rowMatch: false },
    similarity: 0.72,
    scope: 'knowledge',
  });
  assert.equal(claudeCode.type, QUERY_TYPES.GENERAL);
  assert.equal(claudeCode.useDocuments, false);

  // Ambiguous knowledge-scope tie-break fails safe to GENERAL when completeJSON fails or returns invalid JSON
  const ambiguous = {
    type: QUERY_TYPES.HYBRID,
    mode: ANSWER_MODES.HYBRID,
    useDocuments: true,
    ambiguous: true,
    basis: 'library-partial-match',
    confidence: 0.52,
  };
  const fallback = await refineWithModel(ambiguous, {
    message: 'explain how claude code is working',
    documents: docs,
    scope: 'knowledge',
    completeJSON: async () => ({}),
  });
  assert.equal(fallback.mode, ANSWER_MODES.GENERAL);
  assert.equal(fallback.useDocuments, false);

  // DocIntel router: topical "explain how ..." never hijacks into whole-document explain, while explicit "explain this document" still works
  assert.equal(routeDocumentTask('explain how claude code is working', { documents: docs }), null);
  assert.equal(routeDocumentTask('explain this document', { documents: docs })?.action, 'explain');
});

test('Phase 1: Layer 3 post-retrieval self-check, multi-mode sourceMode overrides, empty-library fallback & provenance persistence', async () => {
  // 1) Layer 3 drops irrelevant resume chunks for unrelated topic, keeps genuine Claude PDF chunks
  const irrelevant = verifyRetrievedLibraryRelevance({
    message: 'explain how claude code is working',
    sources: [{ filename: 'Deenathayalan_S.pdf', text: 'Full Stack Developer skilled in React, Node.js, Qwen 2.5 Coder', similarity: 0.56 }],
  });
  assert.equal(irrelevant.keep, false);
  assert.equal(irrelevant.reason, 'no-library-match');

  const relevant = verifyRetrievedLibraryRelevance({
    message: 'explain how claude code is working',
    sources: [{ filename: 'Claude_Code_Guide.pdf', text: 'Claude Code uses an agentic tool loop to read and edit code.' }],
  });
  assert.equal(relevant.keep, true);

  // 2) sourceMode="general" skips Library even when asking about a Library file name
  const generalForced = await ask(crypto.randomUUID(), 'what about deenthayala details', {
    sourceMode: 'general',
  });
  assert.deepEqual(generalForced.errors, []);
  assert.doesNotMatch(generalForced.system, /DOCUMENT CONTEXT/);
  assert.equal(generalForced.provenance?.mode, 'general');
  assert.equal(generalForced.provenance?.requestedMode, 'general');

  // 3) sourceMode="library" persists provenance with filename in SQLite history
  const libChatId = crypto.randomUUID();
  const libForced = await ask(libChatId, 'how do I remediate SMB signing vulnerability?', {
    sourceMode: 'library',
  });
  assert.deepEqual(libForced.errors, []);
  assert.equal(libForced.provenance?.mode, 'library');
  assert.ok(libForced.provenance?.files?.includes('Vulnerability_Analysis_and_Remediation_Guide.txt'));
  const persisted = getMessages(libChatId, { userId: users[0] }).find((m) => m.role === 'assistant');
  assert.equal(persisted?.provenance?.mode, 'library');
  assert.ok(persisted?.provenance?.files?.includes('Vulnerability_Analysis_and_Remediation_Guide.txt'));

  // 4) sourceMode="hybrid" uses Library + General knowledge
  const hybridForced = await ask(crypto.randomUUID(), 'how do I remediate SMB signing vulnerability?', {
    sourceMode: 'hybrid',
  });
  assert.deepEqual(hybridForced.errors, []);
  assert.equal(hybridForced.provenance?.mode, 'hybrid');

  // 5) sourceMode="library" for user with 0 Library files falls back gracefully to General AI
  const emptyLib = await ask(crypto.randomUUID(), 'explain how claude code is working', {
    token: tokens[1],
    sourceMode: 'library',
  });
  assert.deepEqual(emptyLib.errors, []);
  assert.equal(emptyLib.provenance?.mode, 'general');
  assert.equal(emptyLib.provenance?.selfCorrected, true);
  assert.equal(emptyLib.provenance?.reason, 'no-library-files');
});
