import ExcelJS from 'exceljs';
import { DocIntelError, structuredError } from './errors.js';
import { OUTPUT_MIME, withExtension } from './formats.js';
import { blocksToHtml, blocksToText, htmlToPdfLocal } from './generation.js';
import { toDocx } from '../fileagent/documents.js';
import { toCsv } from '../fileagent/writers.js';
import { writePptx } from './pptx.js';
import { addXlsxCharts, sheetRef } from './officeCharts.js';
import { normalizeChart } from './charts.js';
import { verifyOutput, verificationSummary } from './verify.js';
import { display, exactSum, toNumber } from './values.js';
import { formatNumber } from './analysis.js';
import { audit } from './audit.js';

/**
 * Report specification → file, with a plan → act → observe → verify loop.
 *
 *   spec = { type: 'report'|'document'|'spreadsheet'|'presentation', title, subtitle?,
 *            sections: [{ heading, text?, bullets?, stats?: [{label,value}], table?: name, chart?: index }],
 *            tables:   [{ name, columns, rows, totals?: string[], appendix? }],
 *            charts:   [chart model (charts.js)],
 *            metrics:  [{ label, value, formula?: { fn, table, column } }],
 *            metadata: {}, sourceFiles: string[], analysis: { facts: string[] } }
 *
 * Every number in a spec comes from code (analysis.js). The local model can add
 * an "insights" section, but sentences containing numbers that are not in the
 * computed facts are dropped (see narrateInsights).
 */

const TYPES = new Set(['report', 'document', 'spreadsheet', 'presentation']);
export const SPEC_FORMATS = ['pdf', 'docx', 'xlsx', 'pptx', 'csv', 'json', 'md', 'txt', 'html'];
const FORMULA_FNS = new Set(['SUM', 'AVERAGE', 'MIN', 'MAX', 'COUNT', 'COUNTA', 'COUNTBLANK']);
const DOC_TABLE_ROWS = 2000;

const str = (v, max = 2000) => String(v ?? '').slice(0, max);

/** Validates and normalises a spec. Throws INVALID_SPEC with the reasons. */
export function validateReportSpec(raw) {
  const problems = [];
  if (!raw || typeof raw !== 'object') throw new DocIntelError('INVALID_SPEC', 'The document specification is missing.');
  const title = str(raw.title, 200).trim();
  if (!title) problems.push('title is required');
  const tables = [];
  const names = new Set();
  for (const [i, t] of (Array.isArray(raw.tables) ? raw.tables : []).entries()) {
    const columns = Array.isArray(t?.columns) ? t.columns.map((c) => str(c, 200)) : [];
    if (!columns.length) {
      problems.push(`table ${i + 1} has no columns`);
      continue;
    }
    let name = str(t.name || `Table ${i + 1}`, 120).trim() || `Table ${i + 1}`;
    if (names.has(name.toLowerCase())) name = `${name} (${i + 1})`;
    names.add(name.toLowerCase());
    const rows = (Array.isArray(t.rows) ? t.rows : []).filter(Array.isArray).map((r) => columns.map((_, k) => r[k] ?? null));
    tables.push({
      name,
      columns,
      rows,
      totals: (t.totals || []).filter((c) => columns.includes(c)),
      appendix: !!t.appendix,
      note: t.note ? str(t.note, 400) : null,
    });
  }
  const charts = [];
  const chartWarnings = [];
  for (const c of Array.isArray(raw.charts) ? raw.charts : []) {
    try {
      charts.push(normalizeChart(c));
    } catch (error) {
      charts.push(null); // keep indexes stable for section references
      chartWarnings.push(error.message);
    }
  }
  const sections = [];
  for (const s of Array.isArray(raw.sections) ? raw.sections : []) {
    const sec = {
      heading: str(s?.heading, 200).trim(),
      level: s?.level === 2 ? 2 : 1,
      text: s?.text ? str(s.text, 20_000) : '',
      bullets: Array.isArray(s?.bullets) ? s.bullets.map((b) => str(b, 1000).trim()).filter(Boolean) : [],
      stats: Array.isArray(s?.stats) ? s.stats.filter((x) => x && str(x.label).trim()).map((x) => ({ label: str(x.label, 120), value: x.value })) : [],
      table: s?.table ? tables.find((t) => t.name.toLowerCase() === String(s.table).toLowerCase())?.name || null : null,
      chart: Number.isInteger(s?.chart) && charts[s.chart] ? s.chart : null,
    };
    if (s?.table && !sec.table) problems.push(`section "${sec.heading}" refers to a missing table "${s.table}"`);
    if (sec.text || sec.bullets.length || sec.stats.length || sec.table || sec.chart !== null) sections.push(sec);
  }
  const metrics = (Array.isArray(raw.metrics) ? raw.metrics : [])
    .filter((m) => m && str(m.label).trim())
    .map((m) => ({
      label: str(m.label, 160),
      value: m.value,
      formula:
        m.formula && FORMULA_FNS.has(String(m.formula.fn).toUpperCase()) && tables.some((t) => t.name === m.formula.table && t.columns.includes(m.formula.column))
          ? { fn: String(m.formula.fn).toUpperCase(), table: m.formula.table, column: m.formula.column }
          : null,
    }));
  if (!sections.length && !tables.length && !metrics.length) problems.push('the document has no content');
  if (problems.length)
    throw new DocIntelError('INVALID_SPEC', `The document specification is not usable: ${problems.join('; ')}.`, { details: { problems } });
  return {
    type: TYPES.has(raw.type) ? raw.type : 'report',
    title,
    subtitle: str(raw.subtitle, 300),
    sections,
    tables,
    charts,
    metrics,
    metadata: raw.metadata && typeof raw.metadata === 'object' ? raw.metadata : {},
    sourceFiles: (raw.sourceFiles || []).map((f) => str(f, 260)).slice(0, 200),
    analysis: raw.analysis && typeof raw.analysis === 'object' ? raw.analysis : {},
    warnings: chartWarnings,
  };
}

const chartBlock = (c) => ({ type: 'chart', ...c });

/** Spec → content blocks (DOCX, PDF, HTML, Markdown, TXT). */
export function specToBlocks(spec) {
  const blocks = [];
  if (spec.subtitle) blocks.push({ type: 'paragraph', italic: true, text: spec.subtitle });
  if (spec.metrics.length)
    blocks.push(
      { type: 'heading', level: 1, text: 'Key figures' },
      { type: 'table', columns: ['Metric', 'Value'], rows: spec.metrics.map((m) => [m.label, formatNumber(m.value)]) },
    );
  for (const s of spec.sections) {
    if (s.heading) blocks.push({ type: 'heading', level: s.level, text: s.heading });
    for (const p of s.text.split(/\n{2,}/).filter((x) => x.trim())) blocks.push({ type: 'paragraph', text: p.trim() });
    if (s.bullets.length) blocks.push({ type: 'bullets', items: s.bullets });
    if (s.stats.length) blocks.push({ type: 'table', columns: ['Measure', 'Value'], rows: s.stats.map((x) => [x.label, formatNumber(x.value)]) });
    if (s.chart !== null) blocks.push(chartBlock(spec.charts[s.chart]));
    if (s.table) {
      const t = spec.tables.find((x) => x.name === s.table);
      blocks.push({ type: 'table', name: t.name, columns: t.columns, rows: t.rows.slice(0, DOC_TABLE_ROWS) });
      if (t.rows.length > DOC_TABLE_ROWS)
        blocks.push({ type: 'paragraph', italic: true, text: `First ${DOC_TABLE_ROWS.toLocaleString('en-IN')} of ${t.rows.length.toLocaleString('en-IN')} rows shown; the Excel export has every row.` });
      if (t.note) blocks.push({ type: 'paragraph', italic: true, text: t.note });
    }
  }
  if (spec.sourceFiles.length)
    blocks.push({ type: 'paragraph', italic: true, text: `Sources: ${spec.sourceFiles.join(', ')}` });
  return blocks;
}

/** Spec → slides. Appendix tables and long data stay out of the deck (they belong in Excel). */
export function specToDeck(spec, { nativeCharts = true } = {}) {
  const slides = [{ kind: 'title', title: spec.title, subtitle: spec.subtitle || (spec.sourceFiles.length ? `Source: ${spec.sourceFiles.slice(0, 4).join(', ')}${spec.sourceFiles.length > 4 ? ` +${spec.sourceFiles.length - 4} more` : ''}` : '') }];
  if (spec.metrics.length) slides.push({ kind: 'stats', title: 'Key figures', stats: spec.metrics.slice(0, 8).map((m) => ({ label: m.label, value: formatNumber(m.value) })) });
  for (const s of spec.sections) {
    const title = s.heading || spec.title;
    if (s.text) slides.push({ kind: 'text', title, text: s.text });
    if (s.bullets.length) slides.push({ kind: 'bullets', title, bullets: s.bullets });
    if (s.stats.length) slides.push({ kind: 'stats', title, stats: s.stats.map((x) => ({ label: x.label, value: formatNumber(x.value) })) });
    if (s.chart !== null) {
      const c = spec.charts[s.chart];
      if (nativeCharts) slides.push({ kind: 'chart', title: c.title || title, chart: c });
      else slides.push({ kind: 'table', title: c.title || title, ...chartAsTable(c) });
    }
    if (s.table) {
      const t = spec.tables.find((x) => x.name === s.table);
      if (!t.appendix) slides.push({ kind: 'table', title: t.name, columns: t.columns, rows: t.rows.slice(0, 48) });
    }
  }
  if (spec.sourceFiles.length) slides.push({ kind: 'bullets', title: 'Sources', bullets: spec.sourceFiles.slice(0, 40) });
  return { title: spec.title, slides };
}

function chartAsTable(c) {
  if (c.chartType === 'scatter') return { columns: [c.xTitle, c.yTitle], rows: c.points.slice(0, 48) };
  return { columns: [c.xTitle || 'Item', ...c.series.map((s) => s.name)], rows: c.labels.map((l, i) => [l, ...c.series.map((s) => s.values[i])]) };
}

// ------------------------------------------------------------------ XLSX

function sheetName(name, used) {
  const base = String(name || 'Sheet').replace(/[[\]:*?/\\]/g, ' ').trim().slice(0, 31) || 'Sheet';
  let n = base;
  for (let i = 2; used.has(n.toLowerCase()); i++) n = `${base.slice(0, 27)} (${i})`;
  used.add(n.toLowerCase());
  return n;
}
const cellOut = (v) => (v === null || v === undefined ? null : v instanceof Date || typeof v === 'number' || typeof v === 'boolean' ? v : String(v).slice(0, 32_767));
const HEADER = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9E2F3' } };

function styleHeader(ws, n) {
  const row = ws.getRow(1);
  row.font = { bold: true };
  for (let i = 1; i <= n; i++) row.getCell(i).fill = HEADER;
}

/**
 * Workbook for a spec: "Summary" (key figures as live formulas over the data sheets,
 * with the computed value cached), one sheet per table (filters, frozen header,
 * SUM totals row), and "Charts" (chart data + native charts that reference it).
 */
export async function writeSpecWorkbook(spec, { nativeCharts = true } = {}) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Chanakya AI';
  wb.created = new Date(0);
  wb.modified = new Date(0);
  const used = new Set();
  const summary = wb.addWorksheet(sheetName('Summary', used));
  const tableSheets = new Map();
  const expectSheets = [];
  const totals = [];
  for (const t of spec.tables) {
    const ws = wb.addWorksheet(sheetName(t.name, used), { views: [{ state: 'frozen', ySplit: 1 }] });
    ws.addRow(t.columns);
    styleHeader(ws, t.columns.length);
    for (const r of t.rows) ws.addRow(r.map(cellOut));
    const last = t.rows.length + 1;
    ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: Math.max(1, last), column: t.columns.length } };
    t.columns.forEach((c, i) => {
      const longest = Math.max(String(c).length, ...t.rows.slice(0, 300).map((r) => display(r[i]).length));
      ws.getColumn(i + 1).width = Math.min(60, Math.max(8, longest + 2));
    });
    if (t.totals.length && t.rows.length) {
      const row = ws.getRow(last + 1);
      row.getCell(1).value = 'Total';
      row.font = { bold: true };
      for (const c of t.totals) {
        const idx = t.columns.indexOf(c);
        const letter = ws.getColumn(idx + 1).letter;
        const value = exactSum(t.rows.map((r) => toNumber(r[idx])).filter((n) => n !== null));
        row.getCell(idx + 1).value = { formula: `SUM(${letter}2:${letter}${last})`, result: value };
        totals.push({ sheet: ws.name, cell: `${letter}${last + 1}`, value });
      }
      row.commit();
    }
    tableSheets.set(t.name, { ws, rows: t.rows.length, columns: t.columns });
    expectSheets.push({ name: ws.name, rows: t.rows.length });
  }
  // Summary: title, sources, key figures (formulas where the source column is known), facts.
  summary.getCell('A1').value = spec.title;
  summary.getCell('A1').font = { bold: true, size: 14 };
  let r = 2;
  if (spec.sourceFiles.length) summary.getCell(`A${r++}`).value = `Sources: ${spec.sourceFiles.join(', ')}`.slice(0, 32_000);
  r++;
  const formulas = [];
  if (spec.metrics.length) {
    summary.getCell(`A${r}`).value = 'Metric';
    summary.getCell(`B${r}`).value = 'Value';
    summary.getRow(r).font = { bold: true };
    summary.getCell(`A${r}`).fill = HEADER;
    summary.getCell(`B${r}`).fill = HEADER;
    r++;
    for (const m of spec.metrics) {
      summary.getCell(`A${r}`).value = m.label;
      const n = toNumber(m.value);
      if (m.formula && n !== null) {
        const t = tableSheets.get(m.formula.table);
        const letter = t.ws.getColumn(t.columns.indexOf(m.formula.column) + 1).letter;
        const range = `'${t.ws.name.replace(/'/g, "''")}'!${letter}2:${letter}${t.rows + 1}`;
        summary.getCell(`B${r}`).value = { formula: `${m.formula.fn}(${range})`, result: n };
        formulas.push({ sheet: summary.name, cell: `B${r}`, value: n });
      } else summary.getCell(`B${r}`).value = n !== null ? n : display(m.value);
      r++;
    }
  }
  const facts = (spec.analysis.facts || []).slice(0, 40);
  if (facts.length) {
    r++;
    summary.getCell(`A${r++}`).value = 'Key facts';
    summary.getCell(`A${r - 1}`).font = { bold: true };
    for (const f of facts) summary.getCell(`A${r++}`).value = str(f, 32_000);
  }
  summary.getColumn(1).width = 48;
  summary.getColumn(2).width = 20;
  // Charts sheet: each chart's data block, the chart beside it.
  const charts = spec.charts.filter(Boolean);
  const chartPlan = [];
  if (charts.length) {
    const ws = wb.addWorksheet(sheetName('Charts', used));
    let row = 1;
    for (const c of charts) {
      ws.getCell(row, 1).value = c.title || 'Chart';
      ws.getCell(row, 1).font = { bold: true };
      const t = chartAsTable(c);
      const header = row + 1;
      t.columns.forEach((col, i) => {
        ws.getCell(header, i + 1).value = col;
        ws.getCell(header, i + 1).fill = HEADER;
      });
      ws.getRow(header).font = { bold: true };
      const rows = c.chartType === 'scatter' ? c.points : t.rows;
      rows.forEach((vals, k) => vals.forEach((v, i) => (ws.getCell(header + 1 + k, i + 1).value = cellOut(v))));
      const first = header + 1;
      const lastRow = header + rows.length;
      const refs =
        c.chartType === 'scatter'
          ? { x: sheetRef(ws.name, 'A', first, lastRow), y: sheetRef(ws.name, 'B', first, lastRow) }
          : { categories: sheetRef(ws.name, 'A', first, lastRow), values: c.series.map((_, k) => sheetRef(ws.name, String.fromCharCode(66 + k), first, lastRow)) };
      chartPlan.push({ sheet: ws.name, chart: c, refs, at: { col: Math.max(4, t.columns.length + 1), row: row - 1 }, size: { cols: 9, rows: Math.max(16, rows.length + 2) } });
      row = Math.max(lastRow + 2, row + 20);
    }
    ws.getColumn(1).width = 28;
  }
  let buffer = Buffer.from(await wb.xlsx.writeBuffer());
  const chartExpect = [];
  if (nativeCharts && chartPlan.length) {
    // one drawing for the Charts sheet: anchors are explicit, so stack offsets are 0
    buffer = (await addXlsxCharts(buffer, chartPlan.map((p) => ({ ...p, size: p.size })))).buffer;
    for (const p of chartPlan) chartExpect.push(chartExpectation(p.chart));
  }
  return { buffer, sheets: expectSheets, totals: [...totals, ...formulas], charts: chartExpect };
}

function chartExpectation(c) {
  if (c.chartType === 'scatter') return { points: c.points.length };
  return { sum: c.series[0].values.reduce((a, v) => a + (v ?? 0), 0) };
}

// --------------------------------------------------------------- render

async function render(spec, format, { nativeCharts, pdfOptions }) {
  const blocks = specToBlocks(spec);
  // Text that must be readable back: the title plus a few cells of tables shown in the body.
  const shown = new Set(spec.sections.map((s) => s.table).filter(Boolean));
  const sample = spec.tables
    .filter((t) => shown.has(t.name) && !t.appendix)
    .flatMap((t) => t.rows.slice(0, 2).flat())
    .map(display)
    .filter((v) => v.length >= 3 && /[a-z]/i.test(v) && !/[^\u0000-ɏ]/.test(v))
    .slice(0, 2);
  const contains = [spec.title.slice(0, 40), ...sample];
  const docCharts = spec.sections.filter((s) => s.chart !== null).map((s) => chartExpectation(spec.charts[s.chart]));
  switch (format) {
    case 'docx':
      return {
        buffer: toDocx({ title: spec.title, blocks, header: spec.title, pageNumbers: true, nativeCharts }),
        expectations: { contains, ...(blocks.some((b) => b.type === 'table') ? { tables: 1 } : {}), ...(nativeCharts && docCharts.length ? { charts: docCharts } : {}) },
      };
    case 'pdf': {
      const { buffer, engine } = await htmlToPdfLocal(blocksToHtml({ title: spec.title, blocks, header: spec.title }), pdfOptions || {});
      return { buffer, expectations: { contains, minPages: 1 }, notes: engine === 'libreoffice' ? ['PDF created with LibreOffice; page numbers may not appear.'] : [] };
    }
    case 'pptx': {
      const deck = writePptx(specToDeck(spec, { nativeCharts }));
      const deckCharts = nativeCharts ? docCharts : [];
      return { buffer: deck.buffer, expectations: { slides: deck.slides, contains: [spec.title.slice(0, 40)], ...(deckCharts.length ? { charts: deckCharts } : {}) }, slides: deck.slides };
    }
    case 'xlsx': {
      const w = await writeSpecWorkbook(spec, { nativeCharts });
      return { buffer: w.buffer, expectations: { sheets: w.sheets.map((s) => ({ name: s.name, rows: s.rows })), totals: w.totals, ...(w.charts.length ? { charts: w.charts } : {}) } };
    }
    case 'csv': {
      const t = spec.tables.find((x) => !x.appendix) || spec.tables[0];
      if (!t) throw new DocIntelError('NO_TABLES', 'There is no table data to put in a CSV file.');
      return { buffer: toCsv({ columns: t.columns, rows: t.rows.map((x) => x.map(display)) }), expectations: { records: t.rows.length }, notes: spec.tables.length > 1 ? [`CSV holds one table ("${t.name}"); ask for Excel to get all ${spec.tables.length}.`] : [] };
    }
    case 'json': {
      const { warnings, ...clean } = spec;
      return { buffer: Buffer.from(JSON.stringify(clean, null, 2), 'utf8'), expectations: {} };
    }
    case 'md':
    case 'txt':
      return { buffer: Buffer.from(blocksToText({ title: spec.title, blocks }, { markdown: format === 'md' }), 'utf8'), expectations: { contains: [spec.title.slice(0, 40)] } };
    case 'html':
      return { buffer: Buffer.from(blocksToHtml({ title: spec.title, blocks, footer: false }), 'utf8'), expectations: { contains: [spec.title.slice(0, 40)] } };
    default:
      throw new DocIntelError('UNSUPPORTED_FORMAT', `Cannot create ${String(format).toUpperCase()} files.`);
  }
}

/** What the re-opened file proved, in a few plain words ("opens correctly, 9 slides, charts match the numbers"). */
function plainChecks(v, format, rendered) {
  const has = (re) => v.checks.some((c) => c.ok && re.test(c.name));
  const parts = ['opens correctly'];
  if (format === 'pptx' && rendered.slides) parts.push(`${rendered.slides} slides`);
  if (format === 'pdf') {
    const pages = v.checks.find((c) => c.name === 'Page count')?.detail;
    if (pages) parts.push(pages);
  }
  if (has(/row count|Record count/)) parts.push('every row included');
  if (has(/^Total in /)) parts.push('totals match');
  if (has(/^Chart \d+ matches/)) parts.push('charts match the numbers');
  return parts.join(', ');
}

const sizeText = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/**
 * Lifecycle: plan (validate spec, choose attempts) → act (render) → observe (verify the
 * re-opened file) → on failure replan (charts as tables; PDF engine missing → Word) →
 * save only a verified file. Never reports success for a file that failed verification.
 *
 * ctx: { userId, outputs (OutputStore), pdfOptions, status?, fileName?, audit? }
 * @returns {Promise<{ success: true, output, line, verification, notes, trace, format, substituted? }
 *                  | { success: false, stage, errorCode, message, recoverable, trace }>}
 */
export async function generateDocument(rawSpec, format, ctx) {
  const trace = [];
  let spec;
  try {
    if (!SPEC_FORMATS.includes(format)) throw new DocIntelError('UNSUPPORTED_FORMAT', `Cannot create ${String(format).toUpperCase()} files. Choose PDF, Word, Excel, PowerPoint, CSV or JSON.`);
    spec = validateReportSpec(rawSpec);
    trace.push({ stage: 'plan', ok: true, detail: `${spec.sections.length} section(s), ${spec.tables.length} table(s), ${spec.charts.filter(Boolean).length} chart(s)` });
  } catch (error) {
    trace.push({ stage: 'plan', ok: false, detail: error.message });
    return { ...structuredError('plan', error), trace };
  }
  const hasCharts = spec.charts.some(Boolean);
  const attempts = [{ format, nativeCharts: true }];
  if (hasCharts && ['docx', 'xlsx', 'pptx'].includes(format))
    attempts.push({ format, nativeCharts: false, note: 'Charts were written as data tables because the chart check did not pass.' });
  if (format === 'pdf') attempts.push({ format: 'docx', nativeCharts: true, substitute: true });
  let lastFailure = null;
  for (const attempt of attempts) {
    if (attempt.substitute && lastFailure?.errorCode !== 'CONVERTER_MISSING') break;
    ctx.status?.(`Creating the ${attempt.format.toUpperCase()} file`);
    let rendered;
    try {
      rendered = await render(spec, attempt.format, { nativeCharts: attempt.nativeCharts, pdfOptions: ctx.pdfOptions });
      trace.push({ stage: 'act', ok: true, format: attempt.format, bytes: rendered.buffer.length });
    } catch (error) {
      lastFailure = structuredError('render', error);
      trace.push({ stage: 'act', ok: false, format: attempt.format, detail: lastFailure.message });
      if (!lastFailure.recoverable && !(error instanceof DocIntelError)) break;
      continue;
    }
    ctx.status?.('Checking the generated file');
    const verification = await verifyOutput(rendered.buffer, attempt.format, rendered.expectations);
    trace.push({ stage: 'verify', ok: verification.ok, format: attempt.format, detail: verificationSummary(verification) });
    if (!verification.ok) {
      lastFailure = { success: false, stage: 'verify', errorCode: 'VERIFY_FAILED', message: verificationSummary(verification), recoverable: true };
      continue;
    }
    const name = withExtension(ctx.fileName || spec.title, attempt.format);
    const saved = await ctx.outputs.save(ctx.userId, name, rendered.buffer, OUTPUT_MIME[attempt.format] || 'application/octet-stream', { docintel: true, verification });
    trace.push({ stage: 'save', ok: true, id: saved.id });
    const notes = [...(rendered.notes || []), ...(attempt.nativeCharts ? [] : [attempt.note].filter(Boolean)), ...spec.warnings];
    if (attempt.substitute)
      notes.unshift(`The PDF could not be created on this PC (${lastFailure.message}) — a Word file was made instead.`);
    audit({ userId: ctx.userId, action: ctx.action || 'generate', format: attempt.format, output: { id: saved.id, name: saved.name, size: saved.size }, sources: spec.sourceFiles.slice(0, 20), success: true, substituted: !!attempt.substitute });
    return {
      success: true,
      format: attempt.format,
      ...(attempt.substitute ? { substituted: { from: format, to: attempt.format } } : {}),
      output: saved,
      verification,
      notes,
      trace,
      slides: rendered.slides,
      line: `[${saved.name.replace(/[[\]]/g, '')} (${sizeText(saved.size)})](#chanakya-output=${saved.id})\n\n_✓ Verified — ${plainChecks(verification, attempt.format, rendered)}_${notes.length ? `\n\n${notes.map((n) => `_ℹ️ ${n}_`).join('\n\n')}` : ''}`,
    };
  }
  const failure = lastFailure || { success: false, stage: 'act', errorCode: 'INTERNAL', message: 'The file could not be created.', recoverable: false };
  audit({ userId: ctx.userId, action: ctx.action || 'generate', format, success: false, errorCode: failure.errorCode, stage: failure.stage, sources: spec.sourceFiles.slice(0, 20) });
  return { ...failure, success: false, trace };
}

// ------------------------------------------------------------ narration

/** Numbers written in a sentence (1,234.5 / 12% / ₹500), normalised for comparison. */
function numbersIn(text) {
  return [...String(text).matchAll(/[-+]?\d[\d,]*(?:\.\d+)?/g)].map((m) => Number(m[0].replace(/,/g, ''))).filter((n) => Number.isFinite(n));
}

/**
 * The local model writes a few plain-language insights from the computed facts only.
 * A bullet that quotes a number not present in the facts is dropped, so the model can
 * explain but never introduce a figure. Returns [] when the model is unavailable.
 */
export async function narrateInsights({ facts, chat, signal, language = 'en', max = 5 }) {
  if (!chat || !facts?.length) return [];
  const allowed = new Set(numbersIn(facts.join(' ')).map((n) => Math.round(n * 100) / 100));
  for (let i = 1; i <= 31; i++) allowed.add(i); // ordinals / small counts in prose
  let text = '';
  try {
    text = await chat(
      [
        {
          role: 'system',
          content:
            'You explain data analysis results. Use ONLY the facts given. Do not calculate or invent numbers; ' +
            'quote numbers exactly as written in the facts. The reader already sees every figure in tables, so do NOT ' +
            'restate totals, averages, row or column counts. Point out only what stands out: the biggest or smallest ' +
            'group, a clear gap or trend, or a data problem to fix. Write at most 3 bullet points, each under 20 words, ' +
            'each starting with "- ".' +
            (language === 'ta' ? ' Write in Tamil.' : ''),
        },
        { role: 'user', content: `Facts:\n${facts.map((f) => `- ${f}`).join('\n')}` },
      ],
      { signal },
    );
  } catch (error) {
    if (signal?.aborted) throw error;
    return [];
  }
  return String(text || '')
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').trim())
    .filter((l) => l.length > 12 && l.length < 220)
    // restating the table's size adds nothing
    .filter((l) => !/\b(?:has|contains|with)\s+[\d,]+\s+rows?\b|\brows? and [\d,]+ columns?\b/i.test(l))
    .filter((l) => numbersIn(l).every((n) => allowed.has(Math.round(n * 100) / 100)))
    .slice(0, max);
}
