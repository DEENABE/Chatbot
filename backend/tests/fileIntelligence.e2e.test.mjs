// End-to-end: the 14 file-intelligence scenarios through the real upload route and the real
// /api/chat route (real SQLite, sessions, ingestion, Document Intelligence agent, generators and
// verifiers), with a fake local Ollama. Every generated file is downloaded through the authenticated
// output route and re-opened. PDF output needs Edge/Chrome: run this file from PowerShell.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'file-intel-e2e-'));
process.env.APP_DATA_PATH = dataDir;
process.env.INDICTRANS_SERVICE_URL = 'http://127.0.0.1:1';
process.env.TOOL_ENGINE_SESSION_SECRET = 'e2e-test-secret-for-signing-proposals-0123456789';

let chatReplies = [];
let largestModelRequest = 0;
const ollama = http.createServer((request, response) => {
  const chunks = [];
  request.on('data', (c) => chunks.push(c));
  request.on('end', () => {
    const raw = Buffer.concat(chunks);
    const body = chunks.length ? JSON.parse(raw.toString('utf8')) : {};
    const json = (v) => {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(v));
    };
    if (request.url === '/api/tags') return json({ models: [{ name: 'qwen3.5:4b', digest: 'd', size: 3e9 }] });
    if (request.url === '/api/show')
      return json({ capabilities: ['completion', 'tools'], model_info: { 'x.context_length': 16384 }, details: { family: 'qwen35', parameter_size: '4B', quantization_level: 'Q4' } });
    if (request.url === '/api/ps') return json({ models: [] });
    if (request.url === '/api/chat') {
      largestModelRequest = Math.max(largestModelRequest, raw.length);
      const reply = chatReplies.length ? chatReplies.shift() : '- The figures above describe the data.';
      if (body.stream === false) return json({ message: { role: 'assistant', content: reply }, done: true });
      response.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      response.write(`${JSON.stringify({ message: { role: 'assistant', content: reply }, done: false })}\n`);
      return response.end(`${JSON.stringify({ done: true, eval_count: 3 })}\n`);
    }
    if (request.url === '/api/embed' || request.url === '/api/embeddings')
      return json({ embeddings: (body.input || [body.prompt]).map(() => [0.1, 0.2, 0.3]), embedding: [0.1, 0.2, 0.3] });
    response.writeHead(404);
    response.end('{}');
  });
});
await new Promise((resolve) => ollama.listen(0, '127.0.0.1', resolve));
process.env.OLLAMA_URL = `http://127.0.0.1:${ollama.address().port}`;

const { default: express } = await import('express');
const { default: ExcelJS } = await import('exceljs');
const { default: JSZip } = await import('jszip');
const { chatRouter } = await import('../src/routes/chat.js');
const { uploadRouter } = await import('../src/routes/upload.js');
const { fileAgentRouter } = await import('../src/routes/fileAgent.js');
const { db } = await import('../src/services/db.js');
const { createSession } = await import('../src/services/sessionService.js');
const { findBrowser } = await import('../src/fileagent/documents.js');
const { readAudit } = await import('../src/docintel/audit.js');
const fx = await import('../test/docintel/fixtures.mjs');

const users = [crypto.randomUUID(), crypto.randomUUID()];
for (const [i, id] of users.entries())
  db.prepare("INSERT INTO users (id, username, displayName, passwordHash, salt) VALUES (?, ?, 'Tester', 'x', 'y')").run(id, `fi-tester${i}`);
const tokens = users.map((id) => createSession(id).token);

const app = express();
app.use(express.json({ limit: '5mb' }));
app.use('/api/upload', uploadRouter);
app.use('/api/chat', chatRouter);
app.use('/api/file-agent', fileAgentRouter);
const server = await new Promise((resolve) => {
  const s = app.listen(0, '127.0.0.1', () => resolve(s));
});
const base = `http://127.0.0.1:${server.address().port}`;
const dir = await fx.tempDir('file-intel-e2e-files-');
test.after(() => {
  server.close();
  ollama.close();
  try {
    db.close();
  } catch {
    /* closed */
  }
  for (const d of [dataDir, dir])
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* harmless */
    }
});

async function upload(files, token = tokens[0]) {
  const form = new FormData();
  form.append('purpose', 'attachment');
  for (const [file, name] of files) form.append('documents', new Blob([fs.readFileSync(file)]), name);
  const r = await fetch(`${base}/api/upload`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form });
  return { status: r.status, body: await r.json() };
}
// Attachments belong to the conversation they were first sent in, as in the app.
async function chat(message, attachmentIds = [], { conversationId = crypto.randomUUID(), token = tokens[0] } = {}) {
  const r = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ history: [], conversationId, message, attachmentIds }),
  });
  const events = (await r.text()).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const errors = events.filter((e) => e.type === 'error');
  assert.deepEqual(errors, [], `chat error for "${message}"`);
  assert.equal(events.filter((e) => e.type === 'done').length, 1, 'exactly one done event');
  return { status: r.status, events, text: events.filter((e) => e.type === 'token').map((e) => e.text).join(''), statuses: events.filter((e) => e.type === 'status').map((e) => e.text) };
}
async function download(text, ext) {
  const m = text.match(new RegExp(`\\[([^\\]]+\\.${ext}) \\([^)]*\\)\\]\\(#chanakya-output=([0-9a-f-]{36})\\)`));
  assert.ok(m, `a ${ext} download link in:\n${text.slice(-1500)}`);
  assert.match(text, /✓ Verified/);
  const r = await fetch(`${base}/api/file-agent/outputs/${m[2]}`, { headers: { Authorization: `Bearer ${tokens[0]}` } });
  assert.equal(r.status, 200);
  const other = await fetch(`${base}/api/file-agent/outputs/${m[2]}`, { headers: { Authorization: `Bearer ${tokens[1]}` } });
  assert.equal(other.status, 404, 'another user cannot download it');
  return { name: m[1], buffer: Buffer.from(await r.arrayBuffer()) };
}
const write = (name, content) => {
  const f = path.join(dir, name);
  fs.writeFileSync(f, content);
  return f;
};
async function salesWorkbook(name, rows) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Sales');
  ws.addRow(['Invoice', 'Region', 'Product', 'Date', 'Qty', 'Sales']);
  for (const r of rows) ws.addRow(r);
  const f = path.join(dir, name);
  await wb.xlsx.writeFile(f);
  return f;
}
const SALES = [
  ['INV-1', 'North', 'Pen', new Date(Date.UTC(2024, 0, 5)), 10, 1200],
  ['INV-2', 'South', 'Book', new Date(Date.UTC(2024, 0, 9)), 2, 800.5],
  ['INV-3', 'North', 'Bag', new Date(Date.UTC(2024, 1, 3)), 1, 2500],
  ['INV-4', 'East', 'Pen', new Date(Date.UTC(2024, 1, 21)), 5, 600],
  ['INV-5', 'West', 'Book', new Date(Date.UTC(2024, 2, 2)), 3, 1350.25],
  ['INV-6', 'South', 'Bag', new Date(Date.UTC(2024, 2, 18)), 2, 4100],
];
const SALES_TOTAL = 1200 + 800.5 + 2500 + 600 + 1350.25 + 4100;
const salesFile = await salesWorkbook('sales.xlsx', SALES);
const ids = {};
const salesChat = crypto.randomUUID();
async function uploadOne(file, name) {
  const up = await upload([[file, name]]);
  assert.equal(up.status, 201, JSON.stringify(up.body));
  assert.deepEqual(up.body.skipped, [], JSON.stringify(up.body.skipped));
  return up.body.documents[0].id;
}

test('1. CSV "Analyze this" → exact profile, breakdown and data-quality findings in chat', async () => {
  const csv = write('orders.csv', 'OrderID,Region,Amount,Email\nO1,North,100,a@x.com\nO2,South,250,b@x.com\nO3,North,,c@x.com\nO4,East,abc,bad\nO5,South,50,e@x.com\nO5,South,50,e@x.com\n');
  ids.orders = await uploadOne(csv, 'orders.csv');
  const r = await chat('Analyze this', [ids.orders]);
  assert.match(r.text, /\*\*orders\*\*\n\n6 rows · 4 columns · [\d.]+% filled/);
  assert.match(r.text, /are not numbers and are excluded from calculations — row 5\n/);
  assert.match(r.text, /\| Measure \| Total \| Average \| Min \| Max \|\n\| --- \| --- \| --- \| --- \| --- \|\n\| Amount \| 450 \| 112\.5 \| 50 \| 250 \|/);
  assert.match(r.text, /\*\*Amount by Region\*\*/);
  assert.match(r.text, /\| South \| 350 \| 77\.8 \|/);
  assert.match(r.text, /Data quality:\*\* ⚠️ 5 things to check/);
  assert.match(r.text, /not numbers and are excluded/);
  assert.match(r.text, /not valid e-mail/);
  assert.match(r.text, /…1 more in the report/);
  assert.doesNotMatch(r.text, /\| Column \| Type \|/, 'the per-column profile stays in the report, not the chat');
  assert.ok(r.events.some((e) => e.type === 'sources' && e.sources[0]?.filename === 'orders.csv'));
  assert.ok(r.statuses.some((s) => /Analysing/.test(s)), 'progress status lines are streamed');
});

test('2. XLSX "Calculate total sales" → exact SUM from every row', async () => {
  ids.sales = await uploadOne(salesFile, 'sales.xlsx');
  chatReplies = ['THE MODEL MUST NOT ANSWER THIS'];
  const r = await chat('Calculate total sales', [ids.sales], { conversationId: salesChat });
  chatReplies = [];
  assert.match(r.text, new RegExp(`SUM of Sales \\(column F\\) = ${SALES_TOTAL.toLocaleString('en-IN').replace(/[.,]/g, '\\$&')}`));
  assert.doesNotMatch(r.text, /THE MODEL MUST NOT/);
});

test('3. XLSX → PDF report (verified PDF with the data)', { skip: !findBrowser() && 'no Edge/Chrome on this machine' }, async () => {
  const r = await chat('Create a PDF report from this workbook', [ids.sales], { conversationId: salesChat });
  const pdf = await download(r.text, 'pdf');
  assert.equal(pdf.buffer.subarray(0, 5).toString('latin1'), '%PDF-');
});

test('4. XLSX → Excel summary (Summary sheet with live formulas, filters, native charts)', async () => {
  const r = await chat('Create an Excel summary of this workbook', [ids.sales], { conversationId: salesChat });
  const x = await download(r.text, 'xlsx');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(x.buffer);
  assert.equal(wb.worksheets[0].name, 'Summary');
  const formulas = [];
  wb.worksheets[0].eachRow((row) => row.eachCell((c) => c.formula && formulas.push([c.formula, c.result])));
  assert.ok(formulas.some(([f, v]) => /^SUM\('Sales'!F2:F7\)$/.test(f) && Math.abs(v - SALES_TOTAL) < 1e-9), JSON.stringify(formulas));
  assert.ok(wb.getWorksheet('Sales').autoFilter);
  const zip = await JSZip.loadAsync(x.buffer);
  assert.ok(Object.keys(zip.files).some((n) => /^xl\/charts\/chart1\.xml$/.test(n)), 'native Excel chart');
});

test('5. Word report (DOCX with native charts and tables, verified)', async () => {
  const r = await chat('Create a Word report from this data', [ids.sales], { conversationId: salesChat });
  const d = await download(r.text, 'docx');
  const zip = await JSZip.loadAsync(d.buffer);
  assert.ok(zip.file('word/document.xml'));
  assert.ok(Object.keys(zip.files).some((n) => /^word\/charts\/chart\d+\.xml$/.test(n)), 'native Word chart');
  assert.match(await zip.file('word/document.xml').async('string'), /North/);
});

test('6. Project folder → PowerPoint architecture report (read-only scan)', async () => {
  const root = path.join(dir, 'shop-api');
  fs.mkdirSync(path.join(root, 'src', 'routes'), { recursive: true });
  fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'shop-api', main: 'src/server.js', scripts: { start: 'node src/server.js' }, dependencies: { express: '^4.21.0' } }));
  fs.writeFileSync(path.join(root, 'src', 'server.js'), 'import express from "express";\nexpress().listen(8080);\n');
  fs.writeFileSync(path.join(root, 'src', 'routes', 'orders.js'), 'export const orders = [];\n');
  fs.writeFileSync(path.join(root, 'tests', 'orders.test.js'), 'import test from "node:test";\n');
  fs.writeFileSync(path.join(root, '.env'), 'API_KEY=never-read');
  const before = fs.readdirSync(root, { recursive: true }).sort();
  const r = await chat(`Analyze the project folder ${root} and create a PowerPoint architecture report`);
  assert.match(r.text, /shop-api — architecture report/);
  assert.match(r.text, /Express/);
  const p = await download(r.text, 'pptx');
  const zip = await JSZip.loadAsync(p.buffer);
  const slides = Object.keys(zip.files).filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n));
  assert.ok(slides.length >= 6, `${slides.length} slides`);
  assert.ok(Object.keys(zip.files).some((n) => /^ppt\/charts\/chart\d+\.xml$/.test(n)), 'native PowerPoint chart');
  const all = (await Promise.all(slides.map((s) => zip.file(s).async('string')))).join('');
  assert.doesNotMatch(all, /never-read/, 'credentials are never read');
  assert.deepEqual(fs.readdirSync(root, { recursive: true }).sort(), before, 'the folder is unchanged');
});

test('7. Compare two XLSX files → added, removed and changed rows and columns', async () => {
  const v1 = await salesWorkbook('sales-v1.xlsx', SALES.slice(0, 4));
  const v2rows = [SALES[0], [...SALES[1].slice(0, 5), 999], SALES[3], SALES[4]];
  const v2 = await salesWorkbook('sales-v2.xlsx', v2rows);
  const up = await upload([[v1, 'sales-v1.xlsx'], [v2, 'sales-v2.xlsx']]);
  assert.equal(up.status, 201);
  const r = await chat('Compare these two files and export the differences to Excel', up.body.documents.map((d) => d.id));
  assert.match(r.text, /matched by Invoice/);
  assert.match(r.text, /Rows added: 1, removed: 1, changed cells: 1/);
  assert.match(r.text, /Added Invoice: INV-5/);
  assert.match(r.text, /Removed Invoice: INV-3/);
  assert.match(r.text, /\| INV-2 \| Sales \| 800\.5 \| 999 \|/);
  const x = await download(r.text, 'xlsx');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(x.buffer);
  assert.ok(wb.worksheets.some((w) => /^Changes/.test(w.name)));
});

test('8. Merge CSVs → one verified Excel workbook with every row and its source', async () => {
  const a = write('jan.csv', 'ID,Region,Amount\nA1,North,10\nA2,South,20\n');
  const b = write('feb.csv', 'ID,Region,Amount\nB1,East,30\nB2,West,40\nB3,North,50\n');
  const up = await upload([[a, 'jan.csv'], [b, 'feb.csv']]);
  const r = await chat('Merge these CSV files into one Excel file', up.body.documents.map((d) => d.id));
  assert.match(r.text, /Merged 2 files/);
  assert.match(r.text, /5 rows × 4 columns/);
  const x = await download(r.text, 'xlsx');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(x.buffer);
  const ws = wb.getWorksheet('Merged');
  assert.equal(ws.getRow(1).values.slice(1).join(','), 'ID,Region,Amount,Source');
  const sources = [];
  ws.eachRow((row, n) => n > 1 && row.getCell(4).value && sources.push(row.getCell(4).value));
  assert.deepEqual(sources, ['jan.csv', 'jan.csv', 'feb.csv', 'feb.csv', 'feb.csv']);
});

test('9. PDF summary → Word document', async () => {
  const pdf = write('policy.pdf', fx.makePdf([['Travel Policy', 'Employees may claim train fares.', 'Hotel stays need approval.'], ['Meals are reimbursed up to the daily limit.']]));
  ids.pdf = await uploadOne(pdf, 'policy.pdf');
  chatReplies = ['The travel policy covers train fares, hotel approval and meal limits.'];
  const r = await chat('Summarize this PDF as a Word document', [ids.pdf]);
  assert.match(r.text, /travel policy covers train fares/i);
  const d = await download(r.text, 'docx');
  const zip = await JSZip.loadAsync(d.buffer);
  assert.match(await zip.file('word/document.xml').async('string'), /Summary/);
});

test('10. JSON → Excel (verified workbook with every record)', async () => {
  const j = write('staff.json', JSON.stringify([{ EmpID: 'E1', Name: 'Anu', Salary: 30000 }, { EmpID: 'E2', Name: 'Bala', Salary: 42000 }, { EmpID: 'E3', Name: 'Chitra', Salary: 39000 }]));
  const id = await uploadOne(j, 'staff.json');
  const r = await chat('Convert this JSON to Excel', [id]);
  const x = await download(r.text, 'xlsx');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(x.buffer);
  let rows = 0;
  wb.worksheets[0].eachRow((row, n) => n > 1 && rows++);
  assert.equal(rows, 3);
});

test('11. Consolidated multi-file report (CSV + XLSX + PDF → one Word report)', async () => {
  const up = await upload([[path.join(dir, 'orders.csv'), 'orders.csv'], [salesFile, 'sales.xlsx'], [path.join(dir, 'policy.pdf'), 'policy.pdf']]);
  assert.equal(up.body.documents.length, 3, JSON.stringify(up.body.skipped));
  const r = await chat('Create a consolidated report from all these files as a Word document', up.body.documents.map((d) => d.id));
  assert.match(r.text, /\*\*Word report ready\*\* — 3 files/);
  assert.match(r.text, /✓ Verified — opens correctly/);
  const d = await download(r.text, 'docx');
  const xml = await (await JSZip.loadAsync(d.buffer)).file('word/document.xml').async('string');
  assert.match(xml, /Consolidated report/);
  assert.match(xml, /Files analysed/);
  assert.match(xml, /Document: policy\.pdf/);
});

test('12. Large file: 200,000-row CSV is calculated exactly and never sent whole to the model', async () => {
  const lines = ['ID,Region,Amount'];
  let total = 0;
  for (let i = 0; i < 200_000; i++) {
    const amount = (i % 89) + 1;
    total += amount;
    lines.push(`L${i},${['North', 'South', 'East', 'West'][i % 4]},${amount}`);
  }
  const file = write('large.csv', lines.join('\n'));
  assert.ok(fs.statSync(file).size > 3 * 1024 * 1024);
  const id = await uploadOne(file, 'large.csv');
  largestModelRequest = 0;
  const largeChat = crypto.randomUUID();
  const r = await chat('Calculate total amount', [id], { conversationId: largeChat });
  assert.match(r.text, new RegExp(`SUM of Amount \\(column C\\) = ${total.toLocaleString('en-IN').replace(/,/g, ',')}`));
  const a = await chat('Analyze this', [id], { conversationId: largeChat });
  assert.match(a.text, /2,00,000 rows · 3 columns/); // en-IN grouping, as everywhere in the app
  assert.ok(largestModelRequest < 64 * 1024, `largest model request ${largestModelRequest} bytes`);
});

test('13. Malicious archives (Zip Slip, decompression bomb) are rejected before extraction', async () => {
  const slip = new JSZip();
  slip.file('report.csv', 'a,b\n1,2\n');
  slip.file('../../escaped.txt', 'owned');
  const slipFile = write('slip.zip', await slip.generateAsync({ type: 'nodebuffer' }));
  const bomb = new JSZip();
  bomb.file('zeros.csv', Buffer.alloc(20 * 1024 * 1024, 0x30));
  const bombFile = write('bomb.zip', await bomb.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 9 } }));
  const up = await upload([[slipFile, 'slip.zip'], [bombFile, 'bomb.zip']]);
  assert.equal(up.status, 201);
  assert.equal(up.body.documents.length, 0);
  const reasons = Object.fromEntries(up.body.skipped.map((s) => [s.name, s.reason]));
  assert.match(reasons['slip.zip'], /unsafe file path/);
  assert.match(reasons['bomb.zip'], /decompression bomb/);
  for (const d of [dir, path.dirname(dir), path.join(dataDir, 'storage')]) assert.ok(!fs.existsSync(path.join(d, 'escaped.txt')));
});

test('14. Unsupported format is explained clearly (never a crash)', async () => {
  const dwg = write('site-plan.dwg', 'AC1032 not really a drawing');
  const exe = write('setup.exe', 'MZ fake');
  const up = await upload([[dwg, 'site-plan.dwg'], [exe, 'setup.exe']]);
  assert.equal(up.status, 201);
  const reasons = Object.fromEntries(up.body.skipped.map((s) => [s.name, s.reason]));
  assert.match(reasons['site-plan.dwg'], /DWG files are not supported.*design\/CAD file\. Export it to PDF first/);
  assert.match(reasons['setup.exe'], /program or script\. Programs are never opened or run/);
  const r = await chat('What can you do with my files?');
  assert.equal(r.status, 200);
});

test('audit log records generated files and their verification, without file contents', async () => {
  const log = await readAudit();
  assert.ok(log.some((e) => e.action === 'analyze' && e.success && e.output?.name?.endsWith('.xlsx')));
  assert.ok(log.some((e) => e.action === 'project-scan' && e.files === 5));
  assert.ok(log.some((e) => e.action === 'merge' && e.outputRows === 5));
  assert.ok(!JSON.stringify(log).includes('never-read'));
});
