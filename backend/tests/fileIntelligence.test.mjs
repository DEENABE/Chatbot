// Universal file intelligence: parsing of new formats, deterministic analysis, compare / merge /
// split, every generator (verified, with native charts), conversions, lifecycle and replanning,
// security (paths, archives, credentials), large data and multi-file analysis, intents.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import ExcelJS from 'exceljs';

const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'file-intel-unit-'));
process.env.APP_DATA_PATH = dataDir;

const fx = await import('../test/docintel/fixtures.mjs');
const { parseDocument } = await import('../src/docintel/parser.js');
const { validateFile, explainUnsupported } = await import('../src/docintel/formats.js');
const charts = await import('../src/docintel/charts.js');
const A = await import('../src/docintel/analysis.js');
const { compareDocuments, compareJsonSchemas } = await import('../src/docintel/compare.js');
const { generateDocument, validateReportSpec, narrateInsights, specToDeck } = await import('../src/docintel/reportSpec.js');
const { analysisSpec, comparisonSpec, mergeSpec } = await import('../src/docintel/reports.js');
const { writePptx, layoutSlides } = await import('../src/docintel/pptx.js');
const { verifyOutput } = await import('../src/docintel/verify.js');
const { convertDocument } = await import('../src/docintel/conversion.js');
const { structuredError, DocIntelError } = await import('../src/docintel/errors.js');
const P = await import('../src/docintel/project.js');
const { classifyFileIntent, routeIntelligence, wantsDatasetMerge } = await import('../src/docintel/intents.js');
const { setAuditFile, readAudit } = await import('../src/docintel/audit.js');
const { inspectZipDirectory, unsafeEntryName, parseListing } = await import('../src/services/archiveExtractor.js');
const { OutputStore } = await import('../src/fileagent/outputs.js');
const { findBrowser } = await import('../src/fileagent/documents.js');
const { validateCall, CODING_TOOLS } = await import('../src/coding/contracts.js');

setAuditFile(path.join(dataDir, 'audit.log'));
const dir = await fx.tempDir('file-intel-');
const outputs = new OutputStore(path.join(dataDir, 'outputs'));
const ctx = { userId: 'u1', outputs, pdfOptions: {} };
test.after(async () => {
  await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  await fs.rm(dataDir, { recursive: true, force: true }).catch(() => {});
});

async function write(name, content) {
  const file = path.join(dir, name);
  await fs.writeFile(file, content);
  return file;
}
const salesCsv = () =>
  ['OrderID,Region,Product,Date,Units,Amount,Email', 'O1,North,Pen,2024-01-05,10,100,a@x.com', 'O2,South,Pen,2024-01-20,5,50,b@x.com', 'O3,North,Book,2024-02-02,2,300,bad-email', 'O4,East,Book,2024-02-15,1,150,c@x.com', 'O5,South,Bag,2024-03-01,3,,d@x.com', 'O6,North,Bag,2024-03-09,4,abc,e@x.com', 'O6,North,Bag,2024-03-09,4,abc,e@x.com', 'O7,East,Pen,2024-03-21,8,80,f@x.com', 'O8,West,Pen,2024-03-22,9,90000,g@x.com'].join('\n');

// ---------------------------------------------------------------- parsing

test('parsing: RTF text and tables, JSON Lines records, PPTX round trip, unsupported explained', async () => {
  const rtf = await write('memo.rtf', String.raw`{\rtf1\ansi{\fonttbl{\f0 Arial;}}{\info{\title Secret meta}}\f0 Quarterly memo\par Sales grew in caf\'e9 stores.\par\trowd\cellx1000\cellx2000 Region\cell Amount\cell\row\trowd\cellx1000\cellx2000 North\cell 100\cell\row\pard Done\par}`);
  const r = await parseDocument(rtf, 'memo.rtf');
  assert.equal(r.kind, 'word');
  assert.match(r.text, /Quarterly memo/);
  assert.match(r.text, /café/);
  assert.doesNotMatch(r.text, /Secret meta|Arial/);
  assert.deepEqual(r.tables[0].columns, ['Region', 'Amount']);
  assert.equal(r.tables[0].rows[0].values[1], '100');

  const jl = await write('events.jsonl', '{"id":1,"v":2}\n{"id":2,"v":5}\nnot json\n{"id":3,"v":7}\n');
  const j = await parseDocument(jl, 'events.jsonl');
  assert.equal(j.tables[0].rows.length, 3);
  assert.match(j.warnings.join(' '), /1 line\(s\) are not valid JSON/);

  const deck = writePptx({ title: 'Deck', slides: [{ kind: 'title', title: 'Quarterly review' }, { kind: 'bullets', title: 'Highlights', bullets: ['Revenue up', 'Costs flat'] }] });
  const pptx = await write('deck.pptx', deck.buffer);
  const p = await parseDocument(pptx, 'deck.pptx');
  assert.match(p.text, /Quarterly review/);
  assert.match(p.text, /Revenue up/);

  const odd = await write('drawing.dwg', 'AC1027 binary-ish');
  await assert.rejects(() => validateFile(odd, 'drawing.dwg'), (e) => e.code === 'UNSUPPORTED_FORMAT' && /design\/CAD/.test(e.message) && /Export it to PDF/.test(e.message));
  assert.match(explainUnsupported('setup.exe'), /never opened or run/);
  assert.match(explainUnsupported('noext'), /no file extension/);
});

// ------------------------------------------------------------ calculations

test('analysis: every figure is computed from every row; bad cells are reported, never zero', async () => {
  const doc = await parseDocument(await write('sales.csv', salesCsv()), 'sales.csv');
  const a = A.analyzeTable(doc.tables[0], { file: 'sales.csv' });
  const amount = a.profiles.find((p) => p.name === 'Amount');
  assert.equal(amount.numeric.sum, 100 + 50 + 300 + 150 + 80 + 90000);
  assert.equal(amount.numeric.numbers, 6);
  assert.equal(amount.missing, 1);
  assert.equal(amount.numeric.invalid.length, 2); // "abc" twice
  assert.equal(amount.numeric.median, (100 + 150) / 2);
  assert.equal(amount.numeric.min, 50);
  assert.equal(amount.numeric.max, 90000);
  assert.ok(amount.numeric.outliers.length >= 1, 'the 90000 order is an outlier');
  const date = a.profiles.find((p) => p.name === 'Date');
  assert.equal(date.date.first, '2024-01-05');
  assert.deepEqual(date.date.months.map((m) => m[0]), ['2024-01', '2024-02', '2024-03']);
  assert.equal(a.duplicates.duplicateRows, 1);
  assert.equal(a.measure, 'Amount');
  assert.equal(a.category, 'Region');
  const north = a.breakdown.rows.find((r) => r.label === 'North');
  assert.equal(north.count, 4);
  assert.equal(north.sum, 400);
  assert.equal(a.breakdown.total, 90680);
  assert.equal(a.breakdown.rows.reduce((n, r) => n + r.count, 0), 9);
  const rules = new Set(a.validation.issues.map((i) => i.rule));
  for (const r of ['missing_values', 'not_a_number', 'duplicate_rows', 'duplicate_key', 'invalid_email', 'outlier']) assert.ok(rules.has(r), r);
  assert.equal(a.validation.valid, false);
  const kinds = a.charts.map((c) => c.chartType);
  assert.ok(kinds.includes('bar') && kinds.includes('pie') && kinds.includes('line') && kinds.includes('scatter'), kinds.join());
  assert.ok(!kinds.includes('histogram'), 'six numbers are too few for a distribution chart');
  const bar = a.charts.find((c) => c.chartType === 'bar');
  assert.equal(bar.series[0].values.reduce((x, y) => x + y, 0), 90680, 'chart values are the calculated totals');
  const monthly = A.monthlySeries(doc.tables[0], 3, 5);
  assert.deepEqual(monthly.map((m) => m.sum), [150, 450, 90080]);
});

test('histogram bins and chart validation never invent data', () => {
  const h = charts.histogramBins([1, 2, 2, 3, 9, 10, 'x', null]);
  assert.equal(h.total, 6);
  assert.equal(h.counts.reduce((a, b) => a + b, 0), 6);
  assert.throws(() => charts.normalizeChart({ chartType: 'bar', labels: ['a'], series: [{ name: 'v', values: ['x'] }] }), /no numeric data/);
  assert.throws(() => charts.normalizeChart({ chartType: 'scatter', points: [[1, 2]] }), /two numeric points/);
  for (const type of charts.CHART_TYPES) {
    const c = type === 'scatter' ? { chartType: type, points: [[1, 2], [2, 4], [3, 5]] } : { chartType: type, title: type, labels: ['A', 'B', 'C'], series: [{ name: 'v', values: [3, 1, 2] }] };
    assert.match(charts.chartSvg(c), /^<svg /);
    const xml = charts.chartXml(c);
    assert.match(xml, /<c:chartSpace/);
    const back = charts.chartValuesFromXml(xml);
    assert.equal(back.series[0].reduce((a, b) => a + b, 0), type === 'scatter' ? 11 : 6);
  }
});

// ------------------------------------------------------ compare / merge

test('merge: stack keeps every row with its source; join reports unmatched keys; split by column', () => {
  const t = (name, columns, rows) => ({ name, columns, rows: rows.map((values, i) => ({ ref: i + 2, values })) });
  const jan = t('jan', ['ID', 'Amount'], [['A1', 10], ['A2', 20]]);
  const feb = t('feb', ['ID', 'Amount', 'Note'], [['A3', 30, 'x']]);
  const stacked = A.mergeDatasets([{ label: 'jan.csv', table: jan }, { label: 'feb.csv', table: feb }]);
  assert.deepEqual(stacked.columns, ['ID', 'Amount', 'Note', 'Source']);
  assert.equal(stacked.rows.length, 3);
  assert.deepEqual(stacked.rows[2], ['A3', 30, 'x', 'feb.csv']);
  assert.match(stacked.report.schemaNotes[0], /jan\.csv has no Note/);
  const people = t('people', ['EmpID', 'Name'], [['E1', 'Anu'], ['E2', 'Bala'], ['E3', 'Chitra']]);
  const pay = t('pay', ['EmpID', 'Salary', 'Name'], [['E1', 100, 'Anu'], ['E3', 300, 'Chitra'], ['E9', 900, 'Zed']]);
  const joined = A.mergeDatasets([{ label: 'people.csv', table: people }, { label: 'pay.csv', table: pay }], { mode: 'join' });
  assert.equal(joined.report.key, 'EmpID');
  assert.deepEqual(joined.columns, ['EmpID', 'Name', 'Salary', 'Name (pay.csv)']);
  assert.deepEqual(joined.rows[1], ['E2', 'Bala', null, null]);
  assert.equal(joined.report.unmatched[0].baseRowsWithoutMatch, 1);
  assert.equal(joined.report.unmatched[0].rowsNotInBase, 1);
  assert.throws(() => A.mergeDatasets([{ label: 'a', table: jan }, { label: 'b', table: t('x', ['Code'], [['1']]) }], { mode: 'join' }), (e) => e.code === 'COLUMN_REQUIRED');
  const split = A.splitTable(stacked.rows.length ? { columns: stacked.columns, rows: stacked.rows.map((values, i) => ({ ref: i, values })) } : null, 'source');
  assert.deepEqual(split.parts.map((p) => [p.value, p.rows.length]), [['jan.csv', 2], ['feb.csv', 1]]);
});

test('compare: added / removed / changed rows and columns, document sections and JSON schema', async () => {
  const a = await parseDocument(await write('v1.csv', 'ID,Name,Price\nP1,Pen,10\nP2,Book,50\nP3,Bag,70\n'), 'v1.csv');
  const b = await parseDocument(await write('v2.csv', 'ID,Name,Price,Stock\nP1,Pen,12,5\nP3,Bag,70,1\nP4,Ink,5,9\n'), 'v2.csv');
  const c = compareDocuments(a, b);
  const t = c.tables[0];
  assert.equal(t.key, 'ID');
  assert.deepEqual(t.added, ['P4']);
  assert.deepEqual(t.removed, ['P2']);
  assert.deepEqual(t.columnsAdded, ['Stock']);
  assert.equal(t.changes.length, 1);
  assert.deepEqual([t.changes[0].key, t.changes[0].before, t.changes[0].after], ['P1', '10', '12']);
  const d1 = await parseDocument(await fx.sampleDocx(dir, 'p1.docx', 0), 'p1.docx');
  const d2 = await parseDocument(await fx.sampleDocx(dir, 'p2.docx', 1), 'p2.docx');
  const dc = compareDocuments(d1, d2);
  assert.ok(dc.sections.changed.some((s) => s.section === 'Leave Rules'), JSON.stringify(dc.sections));
  assert.ok(dc.sections.changed.some((s) => s.section === 'Scope'));
  const schema = compareJsonSchemas('{"items":[{"id":1,"price":2}],"v":1}', '{"items":[{"id":"1","qty":3}],"v":1}');
  assert.equal(schema.compatible, false);
  assert.deepEqual(schema.removed, ['$.items[].price']);
  assert.deepEqual(schema.added, ['$.items[].qty']);
  assert.deepEqual(schema.changed, [{ path: '$.items[].id', before: 'number', after: 'string' }]);
  const spec = comparisonSpec(c);
  assert.ok(spec.tables.some((x) => x.name.startsWith('Changes')));
  const r = await generateDocument(spec, 'xlsx', ctx);
  assert.equal(r.success, true, JSON.stringify(r));
});

// -------------------------------------------------------------- generators

async function salesSpec() {
  const doc = await parseDocument(await write('sales2.csv', salesCsv()), 'sales2.csv');
  const collection = A.analyzeCollection([{ table: doc.tables[0], file: 'sales2.csv' }]);
  return analysisSpec(collection, { sourceFiles: ['sales2.csv'], tablesByLabel: new Map([[doc.tables[0].name, doc.tables[0]]]) });
}

test('generators: DOCX, XLSX, PPTX, CSV, JSON, MD, TXT, HTML are written, re-opened and verified', async () => {
  const spec = await salesSpec();
  for (const format of ['docx', 'xlsx', 'pptx', 'csv', 'json', 'md', 'txt', 'html']) {
    const r = await generateDocument(spec, format, ctx);
    assert.equal(r.success, true, `${format}: ${JSON.stringify(r)}`);
    assert.equal(r.format, format);
    assert.ok(r.verification.ok);
    assert.match(r.line, new RegExp(`\\.${format} \\(`));
    const saved = await outputs.get('u1', r.output.id);
    assert.ok(saved, 'downloadable by its owner');
    assert.equal(await outputs.get('someone-else', r.output.id), null);
    if (['docx', 'xlsx', 'pptx'].includes(format))
      assert.ok(r.verification.checks.some((c) => /Chart 1 matches the analysis/.test(c.name)), `${format} chart verified`);
  }
  // XLSX details: summary formulas with cached values, filters, totals, a chart per analysis chart.
  const x = await generateDocument(spec, 'xlsx', ctx);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile((await outputs.get('u1', x.output.id)).path);
  assert.equal(wb.worksheets[0].name, 'Summary');
  const formulas = [];
  wb.worksheets[0].eachRow((row) => row.eachCell((cell) => cell.formula && formulas.push([cell.formula, cell.result])));
  assert.ok(formulas.some(([f, v]) => /^SUM\('sales2'!F2:F10\)$/.test(f) && v === 90680), JSON.stringify(formulas));
  const data = wb.getWorksheet('sales2');
  assert.ok(data.autoFilter, 'data sheet has filters');
  const zip = await JSZip.loadAsync(await fs.readFile((await outputs.get('u1', x.output.id)).path));
  const chartParts = Object.keys(zip.files).filter((n) => /^xl\/charts\/chart\d+\.xml$/.test(n));
  assert.equal(chartParts.length, spec.charts.length);
});

test('PPTX: slide count follows the content, long content continues, empty slides are never written', async () => {
  const slides = layoutSlides({
    title: 'T',
    slides: [
      { kind: 'title', title: 'T' },
      { kind: 'bullets', title: 'Many', bullets: Array.from({ length: 16 }, (_, i) => `point ${i}`) },
      { kind: 'bullets', title: 'Empty', bullets: ['  '] },
      { kind: 'table', title: 'Rows', columns: ['a'], rows: Array.from({ length: 30 }, (_, i) => [i]) },
      { kind: 'table', title: 'NoRows', columns: ['a'], rows: [] },
      { kind: 'chart', title: 'Bad chart', chart: { labels: ['a'], series: [{ values: ['x'] }] } },
      { kind: 'stats', title: 'Stats', stats: [{ label: 'n', value: 3 }] },
    ],
  });
  assert.deepEqual(slides.map((s) => s.kind), ['title', 'bullets', 'bullets', 'bullets', 'table', 'table', 'table', 'stats']);
  const deck = writePptx({ title: 'T', slides: slides.map((s) => s) });
  const v = await verifyOutput(deck.buffer, 'pptx', { slides: deck.slides });
  assert.ok(v.ok, JSON.stringify(v));
  const spec = validateReportSpec(await salesSpec());
  const d = specToDeck(spec);
  assert.ok(d.slides.length >= 6);
  assert.ok(!d.slides.some((s) => s.kind === 'table' && s.title === 'sales2'), 'raw data stays out of the deck');
});

test('PDF report (needs Edge/Chrome or the built-in engine) is verified; without any engine it falls back to Word and says so', async () => {
  const spec = await salesSpec();
  if (findBrowser()) {
    const r = await generateDocument(spec, 'pdf', ctx);
    assert.equal(r.success, true, JSON.stringify(r));
    assert.equal(r.format, 'pdf');
    assert.ok(r.verification.checks.some((c) => c.name === 'Page count' && c.ok));
  }
  const none = await generateDocument(spec, 'pdf', { ...ctx, pdfOptions: { browser: null, electron: null, soffice: null } });
  assert.equal(none.success, true);
  assert.equal(none.format, 'docx');
  assert.deepEqual(none.substituted, { from: 'pdf', to: 'docx' });
  assert.match(none.line, /PDF could not be created on this PC/);
});

test('lifecycle: invalid specs and failed verification return structured errors, never success', async () => {
  const bad = await generateDocument({ title: '' }, 'docx', ctx);
  assert.equal(bad.success, false);
  assert.equal(bad.stage, 'plan');
  assert.equal(bad.errorCode, 'INVALID_SPEC');
  assert.equal(typeof bad.recoverable, 'boolean');
  const fmt = await generateDocument({ title: 'x', sections: [{ heading: 'a', text: 'b' }] }, 'exe', ctx);
  assert.equal(fmt.errorCode, 'UNSUPPORTED_FORMAT');
  const s = structuredError('render', new DocIntelError('CONVERTER_MISSING', 'no engine'));
  assert.deepEqual(s, { success: false, stage: 'render', errorCode: 'CONVERTER_MISSING', message: 'no engine', recoverable: true });
  assert.equal(structuredError('act', new Error('secret C:\\path')).message, 'The operation failed unexpectedly.');
  // A spec whose CSV would be empty of tables cannot be rendered as CSV.
  const noTables = await generateDocument({ title: 'Only text', sections: [{ heading: 'a', text: 'b' }] }, 'csv', ctx);
  assert.equal(noTables.success, false);
  assert.equal(noTables.errorCode, 'NO_TABLES');
  const log = await readAudit();
  assert.ok(log.some((e) => e.success === true && e.output?.id));
  assert.ok(log.some((e) => e.success === false && e.errorCode === 'NO_TABLES'));
  assert.ok(log.every((e) => !JSON.stringify(e).includes('90000')), 'audit never stores file contents');
});

test('narration: the model only explains; sentences with numbers not in the facts are dropped', async () => {
  const facts = ['Amount: total 90,680, average 15,113.33.', 'Largest Region: West with 90,000 Amount (99.3% of 90,680).'];
  let prompt = '';
  const chat = async (messages) => {
    prompt = messages.map((m) => m.content).join('\n');
    return '- West brings 99.3% of the 90,680 total.\n- Sales will reach 1,000,000 next year.\n- Most regions are small compared with West.';
  };
  const out = await narrateInsights({ facts, chat });
  assert.deepEqual(out, ['West brings 99.3% of the 90,680 total.', 'Most regions are small compared with West.']);
  assert.ok(prompt.length < 2000, 'only facts are sent, never the file');
  assert.deepEqual(await narrateInsights({ facts, chat: async () => { throw new Error('offline'); } }), []);
});

// --------------------------------------------------------------- conversions

test('conversions: CSV/JSON → XLSX, CSV/XLSX/TXT/JSON → PDF-ready Word, DOCX → TXT, JSON → DOCX, RTF/JSONL, data → PPTX', async () => {
  const csv = await parseDocument(await write('c.csv', 'Name,Qty\nPen,3\nInk,4\n'), 'c.csv');
  const json = await parseDocument(await write('j.json', JSON.stringify([{ a: 1, b: 'x' }, { a: 2, b: 'y' }])), 'j.json');
  const docx = await parseDocument(await fx.sampleDocx(dir, 'conv.docx'), 'conv.docx');
  const jl = await parseDocument(await write('l.jsonl', '{"k":1}\n{"k":2}\n'), 'l.jsonl');
  const cases = [
    [csv, 'xlsx'], [json, 'xlsx'], [docx, 'txt'], [json, 'docx'], [csv, 'pptx'], [docx, 'pptx'], [jl, 'xlsx'],
  ];
  for (const [doc, target] of cases) {
    const [out] = await convertDocument({ doc, target });
    const v = await verifyOutput(out.buffer, out.ext, out.expectations);
    assert.ok(v.ok, `${doc.name} → ${target}: ${JSON.stringify(v.checks.filter((c) => !c.ok))}`);
    assert.equal(out.ext, target);
  }
  const rtf = await parseDocument(await write('n.rtf', String.raw`{\rtf1 Hello world from RTF\par}`), 'n.rtf');
  const [d] = await convertDocument({ doc: rtf, target: 'docx' });
  assert.match(d.notes.join(' '), /fonts, images and exact layout are not kept/);
});

// ------------------------------------------------------------------ security

test('archives: Zip Slip, decompression bombs and entry floods are refused before extraction', async () => {
  const slip = new JSZip();
  slip.file('ok.txt', 'fine');
  slip.file('../../evil.txt', 'owned');
  const slipFile = await write('slip.zip', await slip.generateAsync({ type: 'nodebuffer' }));
  await assert.rejects(() => inspectZipDirectory(slipFile), /unsafe file path/);
  const bomb = new JSZip();
  bomb.file('zeros.csv', Buffer.alloc(16 * 1024 * 1024, 0x30));
  const bombFile = await write('bomb.zip', await bomb.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 9 } }));
  await assert.rejects(() => inspectZipDirectory(bombFile), /decompression bomb/);
  const flood = new JSZip();
  for (let i = 0; i < 5001; i++) flood.file(`f${i}.txt`, 'x');
  const floodFile = await write('flood.zip', await flood.generateAsync({ type: 'nodebuffer' }));
  await assert.rejects(() => inspectZipDirectory(floodFile), /entries/);
  const fine = new JSZip();
  fine.file('dir/a.csv', 'a,b\n1,2\n');
  const ok = await inspectZipDirectory(await write('fine.zip', await fine.generateAsync({ type: 'nodebuffer' })));
  assert.equal(ok.entries, 1);
  for (const n of ['../x', '/etc/passwd', 'C:/Windows/x', 'a/../../b', 'a\\..\\..\\b']) assert.ok(unsafeEntryName(n), n);
  for (const n of ['a/b.txt', 'reports/2024/q1.xlsx', 'name..with..dots.txt']) assert.ok(!unsafeEntryName(n), n);
  assert.throws(() => parseListing('-rw-r--r--  0 0      0          12 Jan  1  2024 ../../evil.txt\n'), /unsafe file path/);
});

test('project analysis: read-only, path guarded, credentials never read, duplicates and stack found', async () => {
  const root = path.join(dir, 'demo-app');
  await fs.mkdir(path.join(root, 'src', 'routes'), { recursive: true });
  await fs.mkdir(path.join(root, 'tests'), { recursive: true });
  await fs.mkdir(path.join(root, 'node_modules', 'big'), { recursive: true });
  await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'demo', main: 'src/server.js', scripts: { start: 'node src/server.js', test: 'node --test' }, dependencies: { express: '^4.0.0' } }));
  await fs.writeFile(path.join(root, 'src', 'server.js'), 'import express from "express";\nconst app = express();\napp.listen(3000);\n');
  await fs.writeFile(path.join(root, 'src', 'routes', 'users.js'), 'export const users = [];\n');
  await fs.writeFile(path.join(root, 'src', 'routes', 'copy.js'), 'export const users = [];\n');
  await fs.writeFile(path.join(root, 'tests', 'users.test.js'), 'import test from "node:test";\n');
  await fs.writeFile(path.join(root, '.env'), 'DB_PASSWORD=supersecret');
  await fs.writeFile(path.join(root, 'node_modules', 'big', 'index.js'), 'x');
  const before = await fs.readdir(root, { recursive: true });
  const resolved = await P.assertReadableProjectRoot(root, { protectedRoots: [dataDir] });
  const s = P.summarizeScan(await P.scanFolderTree(resolved));
  assert.equal(s.files, 6);
  assert.ok(s.stack.frameworks.includes('Express'));
  assert.ok(s.entryPoints.some((e) => e.includes('src/server.js')));
  assert.equal(s.tests, 1);
  assert.equal(s.duplicates.length, 1);
  assert.deepEqual(s.sensitive, ['.env']);
  assert.deepEqual(s.skippedDirs, [['node_modules', 1]]);
  const spec = P.projectSpec(s);
  assert.doesNotMatch(JSON.stringify(spec), /supersecret/);
  const r = await generateDocument(spec, 'pptx', ctx);
  assert.equal(r.success, true, JSON.stringify(r));
  assert.ok(r.slides >= 6);
  const found = await P.searchFolder(resolved, 'express');
  assert.ok(found.hits.some((h) => h.file === 'src/server.js'));
  assert.ok(!found.hits.some((h) => h.file === '.env'));
  assert.deepEqual(await fs.readdir(root, { recursive: true }), before, 'nothing in the folder changed');
  for (const bad of ['relative/path', path.parse(root).root, process.env.SystemRoot || 'C:\\Windows', dataDir])
    await assert.rejects(() => P.assertReadableProjectRoot(bad, { protectedRoots: [dataDir] }), (e) => ['INVALID_PATH', 'PATH_NOT_ALLOWED'].includes(e.code), bad);
  // The coding agent gets the same scan as read-only tools.
  for (const name of ['project.analyze', 'project.search']) assert.equal(CODING_TOOLS.find((t) => t.name === name).risk, 'READ');
  assert.ok(validateCall({ tool: 'project.search', params: { query: 'express' } }));
});

// ------------------------------------------------------- large / multi-file

test('large data: 200,000 rows are analysed exactly and quickly; only facts would reach the model', async () => {
  const lines = ['ID,Region,Amount'];
  let expected = 0;
  for (let i = 0; i < 200_000; i++) {
    const amount = (i % 97) + 0.25;
    expected += amount;
    lines.push(`R${i},${['North', 'South', 'East', 'West'][i % 4]},${amount}`);
  }
  const file = await write('large.csv', lines.join('\n'));
  const started = Date.now();
  const doc = await parseDocument(file, 'large.csv');
  const a = A.analyzeTable(doc.tables[0], { file: 'large.csv' });
  assert.equal(a.rows, 200_000);
  assert.ok(Math.abs(a.profiles[2].numeric.sum - expected) < 1e-6);
  assert.equal(a.breakdown.rows.find((r) => r.label === 'North').count, 50_000);
  const hist = a.charts.find((c) => c.chartType === 'histogram');
  assert.equal(hist.series[0].values.reduce((x, y) => x + y, 0), 200_000, 'every row is in exactly one bin');
  assert.ok(Date.now() - started < 30_000, `took ${Date.now() - started} ms`);
  assert.ok(a.facts.join(' ').length < 4000, 'the facts handed to the model stay small');
});

test('multi-file: tables from several files are analysed together with shared columns combined', async () => {
  const t = (name, rows) => ({ name, columns: ['Region', 'Amount'], rows: rows.map((values, i) => ({ ref: i + 2, values })) });
  const c = A.analyzeCollection([
    { file: 'q1.csv', table: t('q1', [['N', 10], ['S', 20]]) },
    { file: 'q2.csv', table: t('q2', [['N', 5], ['E', 7]]) },
  ]);
  assert.equal(c.totals.rows, 4);
  assert.deepEqual(c.sharedColumns.find((s) => s.column === 'Amount').combinedSum, 42);
  const spec = analysisSpec(c, { sourceFiles: ['q1.csv', 'q2.csv'] });
  assert.equal(spec.sections[0].heading, 'Files analysed');
  assert.match(spec.analysis.facts.join(' '), /Combined Amount across 2 tables: 42/);
  const merged = mergeSpec(A.mergeDatasets([{ label: 'q1.csv', table: t('q1', [['N', 1]]) }, { label: 'q2.csv', table: t('q2', [['S', 2]]) }]), { sourceFiles: ['q1.csv', 'q2.csv'] });
  const r = await generateDocument(merged, 'xlsx', ctx);
  assert.equal(r.success, true);
  assert.ok(r.verification.checks.some((x) => /"Merged" row count/.test(x.name) && /2 of 2/.test(x.detail)));
});

// ------------------------------------------------------------------- intents

test('intents: natural language (English / Tanglish) maps to file-intelligence intents and tasks', () => {
  const cases = [
    ['Analyze this', 'ANALYZE'],
    ['Calculate total sales', 'CALCULATE'],
    ['how many orders are there', 'COUNT'],
    ['Create a PDF report from this workbook', 'GENERATE_REPORT'],
    ['make a powerpoint presentation of the data', 'GENERATE_PRESENTATION'],
    ['create an excel sheet with the totals', 'GENERATE_SPREADSHEET'],
    ['compare these two files', 'COMPARE'],
    ['merge these CSVs into Excel', 'MERGE'],
    ['split by region', 'SPLIT'],
    ['convert this to pdf', 'CONVERT'],
    ['check the data quality', 'VALIDATE'],
    ['summarize this pdf', 'SUMMARIZE'],
    ['sort by amount descending', 'SORT'],
    ['group by region', 'GROUP'],
    ['find "late fee"', 'SEARCH'],
    ['extract all emails', 'EXTRACT_DATA'],
    ['remove duplicates', 'TRANSFORM_DATA'],
    ['show the columns', 'READ'],
    ['who approved the leave?', 'QA'],
  ];
  for (const [m, want] of cases) assert.equal(classifyFileIntent(m, { documents: 2 }), want, m);
  const docs = [
    { id: 'a', name: 'a.csv', kind: 'spreadsheet', tables: [{ name: 'a', columns: ['EmpID', 'Region', 'Amount'] }] },
    { id: 'b', name: 'b.csv', kind: 'spreadsheet', tables: [{ name: 'b', columns: ['EmpID', 'Salary'] }] },
  ];
  assert.equal(routeIntelligence('Analyze this', docs.slice(0, 1)).action, 'analyze');
  assert.deepEqual(
    (({ action, mode, key, output }) => ({ action, mode, key, output }))(routeIntelligence('merge these files on EmpID', docs)),
    { action: 'merge', mode: 'join', key: 'EmpID', output: 'xlsx' },
  );
  assert.equal(routeIntelligence('merge these CSVs into one Excel', docs).mode, 'stack');
  assert.equal(routeIntelligence('split by region into sheets', docs.slice(0, 1)).column, 'Region');
  assert.equal(routeIntelligence('create an excel summary of this file', docs.slice(0, 1)).output, 'xlsx');
  assert.equal(routeIntelligence('create a consolidated report from all files as word', docs).consolidated, true);
  const p = routeIntelligence('Analyze the project folder D:\\work\\my-app and make a PowerPoint', []);
  assert.deepEqual([p.action, p.path, p.output], ['project', 'D:\\work\\my-app', 'pptx']);
  assert.equal(routeIntelligence('What is the capital of France?', docs), null);
  assert.equal(wantsDatasetMerge('combine these files'), true);
  assert.equal(wantsDatasetMerge('merge duplicates in this sheet'), false);
});
