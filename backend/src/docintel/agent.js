import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DocIntelError } from './errors.js';
import { LIMITS, OUTPUT_MIME, withExtension } from './formats.js';
import { columnTypes, compactList, describeDocument, parseDocument } from './parser.js';
import {
  aggregate,
  describeCondition,
  extractPages,
  filterRows,
  findDuplicates,
  groupRows,
  idRange,
  lookupValues,
  monthKey,
  paginate,
  resolveColumn,
  searchRows,
  searchText,
  sortRows,
} from './operations.js';
import {
  routeDocumentTask,
  routeGenerateWithoutDocuments,
  routerContext,
  parseIdRange,
  wantedFormat,
} from './router.js';
import { convertDocument, documentBlocks } from './conversion.js';
import { blocksToText, renderDocument, writeXlsx } from './generation.js';
import { verifyOutput, verificationSummary } from './verify.js';
import { compareDocuments } from './compare.js';
import { draftDocumentSpec, explainComparison, explainDocument } from './explainer.js';
import { ensureDiagramBlock } from '../lib/diagramRenderer.js';
import {
  collectFormulas,
  editDocx,
  editDocumentBlocks,
  editSpreadsheet,
  extractEditableBlocks,
  formulasAreSafe,
  parseReplace,
  replaceInBlocks,
} from './edit.js';
import { isSpreadsheetEditMessage, parseDocumentEditRequest } from './editParser.js';
import { findSoffice, sofficeConvert } from './libreoffice.js';
import { focusedBlocks, focusedCopy, focusedMarkdown, wantsFocusedCopy } from './focused.js';
import { display, normKey } from './values.js';
import { ACTION_INTENT, routeIntelligence } from './intents.js';
import {
  comparisonFile,
  doAnalyze,
  doMerge,
  doProject,
  doSplit,
  doValidate,
} from './intelActions.js';
import {
  parseRichBlocks,
  stripDecorativeEmojis,
  stripDuplicateTitleHeading,
} from '../lib/documentFormatter.js';
import { stripReferenceTags } from '../lib/cleanReferences.js';

/**
 * Document Intelligence Agent: one entry point for read / search / filter /
 * calculate / summarize / explain / compare / edit / convert / generate.
 *
 *   routeTask()     DocumentTaskRouter (deterministic) → task or clarification
 *   executeTask()   DocumentOperationEngine / GenerationEngine / VerificationEngine
 *                   produce a structured result; ResponseExplainer (local model)
 *                   is used only for summaries, explanations and new prose.
 *
 * Every result separates source facts (rows, cells, pages), calculated values,
 * assumptions and warnings, and carries source references. Generated files are
 * re-opened and checked before a download link is shown.
 */

const fmtNum = (n) =>
  typeof n === 'number' ? n.toLocaleString('en-IN', { maximumFractionDigits: 10 }) : display(n);
const plural = (n, w, p = `${w}s`) => `${Number(n).toLocaleString('en-IN')} ${n === 1 ? w : p}`;
const md = (s) =>
  String(s ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ');
const WH_QUESTION =
  /^\s*(?:who|what|where|when|which|whose|why|tell me about|is there|are there|does|do)\b/i;
// Words that make a request about table data (then "which table?" is a fair question to ask).
const TABLE_WORDS = /\b(?:tables?|sheets?|tabs?|columns?|cols?|rows?|records?|cells?)\b/i;
// "how claude code works give to pdf", "… as a Word file": the message ends by asking for a file.
const FILE_REQUEST_TAIL =
  /\b(?:give|make|create|generate|export|save|send|convert|prepare|write|put)\b(?:\s+(?:it|this|that|me|us))?(?:\s+(?:to|as|in|into))?(?:\s+an?)?\s+(?:pdf|word|docx|excel|xlsx|ppt|pptx|powerpoint)(?:\s+(?:file|format|document|doc))?\s*[.!]*\s*$/i;
const HOW_TO_QUESTION = /^\s*how\s+(?:do|does|can|could|should|would|to)\s+(?:i|we|you|one)\b/i;
// The message points at the attached files ("this pdf", "the uploaded document", "from the file").
const REFERS_TO_FILES =
  /\b(?:this|these|that|the|attached|uploaded|my|above)\s+(?:files?|pdfs?|docs?|documents?|sheets?|tables?|data|reports?|attachments?|uploads?)\b|\b(?:attached|uploaded)\b/i;

/**
 * "Make a PDF about <topic>": a new document written from the request, not from attached files.
 * Null for a question about making files ("How do I make a PDF?").
 */
function newFileRequest(message) {
  const g = routeGenerateWithoutDocuments(message);
  if (!g) return null;
  // "Can you make a PDF about X?" and "how X works, give to pdf" are requests.
  const politeRequest = /^\s*(?:please\s+)?(?:can|could|would|will)\s+you\b/i.test(message);
  if (/\?\s*$/.test(message) && !politeRequest) return null;
  const asksAbout =
    /^\s*(?:how|what|why|should|is|does|do)\b|^\s*(?:can|could)\s+(?:i|we)\b/i.test(message);
  const fileTail = FILE_REQUEST_TAIL.test(message) && !HOW_TO_QUESTION.test(message);
  return asksAbout && !fileTail ? null : g;
}

// ------------------------------------------------------------------ routing

/**
 * @returns {object|null} task / clarification, or null when the message is not a document task
 */
export function routeTask(message, docs) {
  const usable = docs.filter((d) => !d.failed);
  if (!usable.length) {
    if (docs.length) return { action: 'failed', documents: docs.map((d) => d.id) };
    // A folder path with "analyze / report / architecture" is a project analysis.
    const project = routeIntelligence(message, []);
    if (project) return project;
    return newFileRequest(message);
  }
  // Universal document editing (PDF, Word, Markdown, TXT, HTML, PPTX — single doc or cross-doc).
  // Skip when the user is explicitly asking to edit spreadsheet columns/rows on an attached table.
  const hasTabular = usable.some((d) => d.tables?.length && ['spreadsheet', 'json'].includes(d.kind));
  if (!(hasTabular && isSpreadsheetEditMessage(message))) {
    const docEdit = parseDocumentEditRequest(message, usable);
    if (docEdit) return docEdit;
  }
  const replace = parseReplace(message);
  const words = usable.filter((d) => d.kind === 'word');
  if (replace && words.length)
    return {
      action: 'edit',
      edit: { kind: 'replace', ...replace },
      documents: [words.length === 1 ? words[0].id : pickNamed(message, words)?.id || words[0].id],
    };
  // Analyze / validate / merge / split / consolidated or slide reports (intents.js).
  const smart = routeIntelligence(message, usable);
  if (smart) return smart;
  const task = routeDocumentTask(message, routerContext(usable, columnTypes));
  if (!task) return null;
  // "Which sheet or table should I use?" is asked only for a request about table data. A question
  // ("which model is best?") or a PDF / Word document whose tables are just part of the text goes to
  // the conversational document Q&A instead.
  if (task.choose === 'table' && !TABLE_WORDS.test(message)) {
    const dataFiles = usable.some((d) => d.tables?.length && ['spreadsheet', 'json'].includes(d.kind));
    if (!dataFiles || WH_QUESTION.test(message) || /\?\s*$/.test(message)) return null;
  }
  // Open questions ("who joined in 2021?") stay with the conversational document Q&A.
  if (
    ['filter', 'lookup', 'search'].includes(task.action) &&
    WH_QUESTION.test(message) &&
    !task.output
  )
    return null;
  return task;
}

function pickNamed(message, docs) {
  const lower = String(message).toLowerCase();
  return (
    docs.find(
      (d) =>
        lower.includes(d.name.toLowerCase()) ||
        lower.includes(d.name.toLowerCase().replace(/\.[^.]+$/, '')),
    ) || null
  );
}

// ----------------------------------------------------------------- helpers

function docsFor(task, docs) {
  const ids = task.documents?.length ? task.documents : docs.map((d) => d.id);
  return docs.filter((d) => ids.includes(d.id) && !d.failed);
}

function tablesFor(task, docs) {
  const out = [];
  for (const d of docsFor(task, docs))
    for (const t of d.tables || []) out.push({ doc: d, table: t });
  if (task.sheet) {
    const exact = out.filter((x) => normKey(x.table.name) === normKey(task.sheet));
    if (exact.length) return exact;
  }
  return out;
}

const rowLabel = (table) =>
  table.refKind === 'record' ? 'Record' : table.source?.kind === 'sheet' ? 'Row' : '#';

export function sourceOf(doc, table, refs = []) {
  const where =
    table.source?.kind === 'sheet'
      ? `sheet "${table.source.sheet}"`
      : table.source?.kind === 'pdf-table'
        ? `page ${table.source.page}, table ${table.source.table}`
        : table.source?.kind === 'docx-table'
          ? `table ${table.source.table}`
          : `"${table.name}"`;
  const nums = [...new Set(refs.filter((r) => Number.isFinite(r)))].sort((a, b) => a - b);
  return {
    file: doc.name,
    where,
    rowKind: table.refKind === 'record' ? 'records' : 'rows',
    rows: nums.length ? compactList(nums) : '',
  };
}

const sourceText = (s) => `${s.file} › ${s.where}${s.rows ? ` › ${s.rowKind} ${s.rows}` : ''}`;

/** Markdown table of source rows (clean document columns without synthetic reference numbers). */
function rowsMarkdown(table, rows, { limit = LIMITS.pageSize, columns } = {}) {
  const cols = columns
    ? columns.map((c) => resolveColumn(table, c))
    : table.columns.map((_, i) => i);
  const head = cols.map((i) => table.columns[i]);
  const lines = [`| ${head.map(md).join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`];
  for (const r of rows.slice(0, limit))
    lines.push(`| ${cols.map((i) => display(r.values[i])).map(md).join(' | ')} |`);
  return lines.join('\n');
}

function plainTable(columns, rows, limit = LIMITS.pageSize) {
  const lines = [
    `| ${columns.map(md).join(' | ')} |`,
    `| ${columns.map(() => '---').join(' | ')} |`,
  ];
  for (const r of rows.slice(0, limit))
    lines.push(`| ${r.map((v) => md(display(v))).join(' | ')} |`);
  return lines.join('\n');
}

/** Stores a full tabular result for paging; returns markdown pager text. */
function pageable(ctx, { title, columns, rows, source }) {
  if (rows.length <= LIMITS.pageSize || !ctx.results) return '';
  const id = ctx.results.put(ctx.userId, { title, columns, rows, source });
  return `\n\n_Showing 1–${LIMITS.pageSize} of ${plural(rows.length, 'row')}._ [Show all ${rows.length.toLocaleString('en-IN')} rows](#chanakya-docintel=${id})`;
}

const fullRows = (table, rows) => rows.map((r) => r.values.map(display));

/** Excel formula equivalent for a contiguous sheet range (only when row numbers are real sheet rows). */
function excelEquivalent(table, rows, res, conditions) {
  if (
    table.refKind === 'record' ||
    table.source?.kind !== 'sheet' ||
    !table.columnLetters ||
    !rows.length
  )
    return null;
  const refs = rows.map((r) => r.ref);
  // reduce, not Math.min(...refs): a 100k+ row range would overflow the call stack
  const first = refs.reduce((m, n) => (n < m ? n : m), Infinity);
  const last = refs.reduce((m, n) => (n > m ? n : m), -Infinity);
  if (last - first + 1 !== refs.length) return null;
  const col = table.columnLetters[table.columns.indexOf(res.column)];
  const range = (letter) => `${letter}${first}:${letter}${last}`;
  const crit = (c) => {
    const v = String(c.value ?? '').replace(/"/g, '""');
    const op = { eq: '', ne: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=' }[c.op];
    return op === undefined ? null : `"${op}${v}"`;
  };
  if (
    ['SUM', 'AVERAGE', 'COUNT', 'COUNTA', 'MIN', 'MAX', 'MEDIAN', 'COUNTBLANK'].includes(res.fn) &&
    col &&
    !conditions.length
  )
    return `=${res.fn}(${range(col)})`;
  if (/IF$/.test(res.fn) && conditions.length === 1) {
    const c = conditions[0];
    const cl = table.columnLetters[c.col ?? table.columns.indexOf(c.column)];
    const k = crit(c);
    if (!cl || !k) return null;
    if (res.fn === 'COUNTIF') return `=COUNTIF(${range(cl)},${k})`;
    if (col) return `=${res.fn}(${range(cl)},${k},${range(col)})`;
  }
  return null;
}

async function saveVerified(ctx, { name, buffer, ext, expectations = {}, notes = [] }) {
  const verification = await verifyOutput(buffer, ext, expectations);
  if (!verification.ok)
    return {
      ok: false,
      line: `⚠️ **${name}** was not offered for download: ${verificationSummary(verification)}`,
      verification,
    };
  const saved = await ctx.outputs.save(
    ctx.userId,
    name,
    buffer,
    OUTPUT_MIME[ext] || 'application/octet-stream',
    { docintel: true, verification },
  );
  const size =
    saved.size >= 1048576
      ? `${(saved.size / 1048576).toFixed(1)} MB`
      : `${Math.max(1, Math.round(saved.size / 1024))} KB`;
  return {
    ok: true,
    output: saved,
    line: `[${saved.name.replace(/[[\]]/g, '')} (${size})](#chanakya-output=${saved.id})\n\n_✓ ${verificationSummary(verification)}_${notes.length ? `\n\n${notes.map((n) => `_ℹ️ ${n}_`).join('\n\n')}` : ''}`,
    verification,
  };
}

/** Writes a tabular result in the requested output format. */
async function tableOutput(
  ctx,
  { output, title, columns, rows, summary = [], source, totals = [], fileBase, chart },
) {
  if (!output) return null;
  const base = withExtension(fileBase || title, output).replace(/\.[^.]+$/, '');
  if (output === 'xlsx') {
    const { buffer, totals: t } = await writeXlsx({
      sheets: [{ name: title.slice(0, 31), columns, rows, totals }],
    });
    return saveVerified(ctx, {
      name: `${base}.xlsx`,
      buffer,
      ext: 'xlsx',
      expectations: {
        sheets: [{ rows: rows.length, columns }],
        totals: t.map((x) => ({ cell: x.cell, value: x.value })),
      },
    });
  }
  if (output === 'csv' || output === 'json') {
    const r = await renderDocument(output, {
      title,
      sheets: [{ columns, rows }],
      data: rows.map((row) => Object.fromEntries(columns.map((c, i) => [c, row[i] ?? null]))),
    });
    return saveVerified(ctx, {
      name: `${base}.${output}`,
      buffer: r.buffer,
      ext: output,
      expectations: { records: rows.length },
    });
  }
  if (['pdf', 'docx', 'pptx', 'html', 'md', 'txt'].includes(output)) {
    const blocks = [
      ...(summary.length ? [{ type: 'heading', level: 2, text: 'Summary' }, { type: 'bullets', items: summary }] : []),
      ...(chart ? [{ type: 'chart', ...chart }] : []),
      { type: 'heading', level: 2, text: 'Data' },
      { type: 'table', columns, rows: rows.slice(0, 2000) },
      ...(rows.length > 2000
        ? [
            {
              type: 'paragraph',
              italic: true,
              text: `Only the first 2,000 of ${rows.length} rows are printed; download Excel for all rows.`,
            },
          ]
        : []),
    ];
    const r = await renderDocument(output, { title, blocks, header: title }, ctx.pdfOptions);
    const sample = rows
      .slice(0, 3)
      .flat()
      .map(display)
      .filter((v) => v.length >= 3 && /[a-z0-9]/i.test(v))
      .slice(0, 3);
    return saveVerified(ctx, {
      name: `${base}.${output}`,
      buffer: r.buffer,
      ext: output,
      notes: r.notes,
      expectations: {
        contains: [title.slice(0, 40), ...sample],
        ...(output === 'docx' ? { tables: 1 } : {}),
      },
    });
  }
  return { ok: false, line: `⚠️ ${output.toUpperCase()} output is not supported for this result.` };
}

// ---------------------------------------------------------------- actions

async function doRowRange(task, docs, ctx) {
  const from = Math.max(1, Math.floor(Number(task.rows?.from) || 1));
  const to = Math.max(from, Math.floor(Number(task.rows?.to) || from));
  const targets = tablesFor(task, docs);
  if (!targets.length) {
    throw new DocIntelError('NO_TABLE', 'No spreadsheet or table found in the attached document.');
  }
  const parts = [];
  const sources = [];
  const artifacts = [];
  for (const { doc, table } of targets) {
    const total = table.rows.length;
    const clampedTo = Math.min(to, total);
    let rows = from <= total ? table.rows.slice(from - 1, clampedTo) : [];
    let filterNote = '';
    if (rows.length && task.conditions?.length) {
      const f = filterRows(table, rows, task.conditions);
      filterNote = `\n- Extra filter: ${f.conditions.map((c) => describeCondition(c)).join(' AND ')} → ${plural(f.rows.length, 'row')} of ${rows.length}`;
      rows = f.rows;
    }
    const src = sourceOf(
      doc,
      table,
      rows.map((x) => x.ref),
    );
    sources.push(src);
    const head =
      `**Rows ${from.toLocaleString('en-IN')} to ${to.toLocaleString('en-IN')}**` +
      `${targets.length > 1 ? ` in ${src.where}` : ''} — ${plural(rows.length, 'row')} of ${total.toLocaleString('en-IN')}.`;
    const columns = [...table.columns];
    const body = rows.length
      ? rowsMarkdown(table, rows)
      : from > total
        ? `_Row ${from.toLocaleString('en-IN')} is beyond the ${plural(total, 'data row')} in this sheet._`
        : '_No rows match in this range._';
    const pager = pageable(ctx, {
      title: `Rows ${from}–${to}`,
      columns,
      rows: fullRows(table, rows),
      source: sourceText(src),
    });
    const note =
      clampedTo < to && from <= total
        ? `\n\n_Sheet ends at row ${total.toLocaleString('en-IN')}._${filterNote}`
        : filterNote
          ? `\n\n${filterNote.trim()}`
          : '';
    parts.push(`${head}\n\n${body}${pager}${note}\n\n_Source: ${sourceText(src)}_`);
    const out = await tableOutput(ctx, {
      output: task.output,
      title: `Rows ${from} to ${to}`,
      columns,
      rows: fullRows(table, rows),
      summary: `${head.replace(/\*\*/g, '')}\nSource: ${sourceText(src)}`,
      filename: `${doc.name.replace(/\.[^.]+$/, '')}_rows_${from}_to_${to}`,
    });
    if (out) {
      parts.push(out.note);
      artifacts.push(out.artifact);
    }
  }
  return {
    action: 'row_range',
    status: 'ok',
    markdown: parts.join('\n\n---\n\n'),
    sources,
    artifacts,
  };
}

async function doRange(task, docs, ctx) {
  const results = [];
  let lastError = null;
  for (const { doc, table } of tablesFor(task, docs)) {
    try {
      const r = idRange(table, { from: task.ids.from, to: task.ids.to, column: task.column });
      results.push({ doc, table, r });
    } catch (error) {
      if (error.code === 'ID_COLUMN_NOT_FOUND') {
        lastError = error;
        continue;
      }
      throw error;
    }
  }
  if (!results.length)
    throw (
      lastError ||
      new DocIntelError('ID_COLUMN_NOT_FOUND', `No table contains IDs like "${task.ids.from}".`)
    );
  const withRows = results.filter((x) => x.r.total).length
    ? results.filter((x) => x.r.total)
    : results.slice(0, 1);
  const parts = [];
  const sources = [];
  for (const { doc, table, r } of withRows) {
    let rows = r.rows;
    let filterNote = '';
    if (task.conditions?.length) {
      const f = filterRows(table, rows, task.conditions);
      filterNote = `\n- Extra filter: ${f.conditions.map((c) => describeCondition(c)).join(' AND ')} → ${plural(f.rows.length, 'row')} of ${r.total}${f.skipped.length ? ` (${f.skipped.length} cell(s) could not be compared and were left out)` : ''}`;
      rows = f.rows;
    }
    const src = sourceOf(
      doc,
      table,
      rows.map((x) => x.ref),
    );
    sources.push(src);
    const found = r.requested.count - (r.missingCount ?? 0);
    const head =
      `**${r.requested.from} to ${r.requested.to}** (inclusive) in column **${r.column}** — ${plural(rows.length, 'matching row')}` +
      `${withRows.length > 1 ? ` in ${src.where}` : ''}.`;
    const facts =
      [
        `- Requested IDs: ${plural(r.requested.count, 'ID')}; present: ${r.missingCount === null ? 'not counted (range too large)' : `${found} of ${r.requested.count}`}`,
        r.missing.length
          ? `- Missing (not in the file): ${r.missing.slice(0, 50).join(', ')}${r.missing.length > 50 ? `, … ${r.missing.length - 50} more` : ''}`
          : '- Missing: none',
        ...(r.duplicates.length
          ? [`- Repeated IDs: ${r.duplicates.map((d) => `${d.id} ×${d.count}`).join(', ')}`]
          : []),
        `- Check: ${r.verified ? `every returned ID is inside ${r.requested.from}–${r.requested.to} and in order` : '⚠️ the independent re-check of the returned IDs failed'}`,
      ].join('\n') + filterNote;
    const columns = [...table.columns];
    const table_md = rows.length ? rowsMarkdown(table, rows) : '_No rows in this range._';
    const pager = pageable(ctx, {
      title: `${r.requested.from}–${r.requested.to}`,
      columns,
      rows: fullRows(table, rows),
      source: '',
    });
    parts.push(`${head}\n\n${table_md}${pager}\n\n${facts}`);
    const out = await tableOutput(ctx, {
      output: task.output,
      title: `${r.requested.from} to ${r.requested.to}`,
      columns,
      rows: fullRows(table, rows),
      source: '',
      fileBase: `${doc.name.replace(/\.[^.]+$/, '')}-${r.requested.from}-${r.requested.to}`,
    });
    if (out) parts.push(out.line);
    if (!r.verified) ctx.partial = true;
  }
  return { markdown: parts.join('\n\n---\n\n'), sources };
}

async function doLookup(task, docs, ctx) {
  const { doc, table } = pickTable(task, docs);
  const r = lookupValues(table, task.values, { column: task.column });
  const src = sourceOf(
    doc,
    table,
    r.rows.map((x) => x.ref),
  );
  const columns = [...table.columns];
  let text = `**${plural(r.rows.length, 'row')}** found for ${plural(r.requested.count, 'requested value')} in column **${r.column}**.\n\n${r.rows.length ? rowsMarkdown(table, r.rows) : ''}`;
  text += pageable(ctx, {
    title: 'Lookup',
    columns,
    rows: fullRows(table, r.rows),
    source: '',
  });
  text += `\n\n- Not found: ${r.missing.length ? r.missing.join(', ') : 'none'}`;
  const out = await tableOutput(ctx, {
    output: task.output,
    title: 'Lookup result',
    columns,
    rows: fullRows(table, r.rows),
    source: '',
    fileBase: `${doc.name.replace(/\.[^.]+$/, '')}-lookup`,
  });
  return { markdown: text + (out ? `\n\n${out.line}` : ''), sources: [src] };
}

function pickTable(task, docs) {
  const cands = tablesFor(task, docs);
  if (!cands.length)
    throw new DocIntelError(
      'NO_TABLES',
      'The attached files have no tables or sheets for this operation.',
    );
  return cands[0];
}

async function recalculated(doc, ctx) {
  if (!doc.original || !['.xlsx', '.xlsm'].includes(doc.ext)) return { doc: null, note: null };
  const soffice = ctx.soffice === undefined ? findSoffice() : ctx.soffice;
  if (!soffice)
    return {
      doc: null,
      note: 'LibreOffice is not installed, so formulas without saved results could not be recalculated.',
    };
  if (!formulasAreSafe(collectFormulas(doc)))
    return {
      doc: null,
      note: 'The workbook uses functions or links that are not allowed to run (e.g. WEBSERVICE, INDIRECT or external workbooks), so it was not recalculated.',
    };
  ctx.status?.('Recalculating formulas with LibreOffice');
  const ext = doc.ext === '.xlsm' ? '.xlsx' : doc.ext;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chanakya-recalc-'));
  try {
    const src = path.join(dir, `in${ext}`);
    await fs.copyFile(doc.original.path, src);
    const buffer = await sofficeConvert(src, '.xlsx', 'recalc', { soffice, signal: ctx.signal });
    const out = path.join(dir, 'recalc.xlsx');
    await fs.writeFile(out, buffer);
    const parsed = await parseDocument(out, withExtension(doc.name, 'xlsx'));
    return {
      doc: parsed,
      note: 'Formulas were recalculated with LibreOffice (offline; only safe functions were allowed) before calculating.',
    };
  } finally {
    fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function doAggregate(task, docs, ctx) {
  let { doc, table } = pickTable(task, docs);
  const assumptions = [...(task.assumptions || [])];
  const warnings = [];
  if (task.fn === 'COUNTROWS') {
    const src = sourceOf(
      doc,
      table,
      table.rows.map((r) => r.ref),
    );
    return {
      markdown: `**${plural(table.rows.length, 'data row')}** in ${src.where} of ${doc.name} (header row${table.headerRow ? ` ${table.headerRow}` : ''} excluded, empty rows not counted).`,
      sources: [src],
    };
  }
  // A follow-up ("calculate total amount" right after "show P110 to P115") covers that range only.
  const inScope = (t) =>
    task.ids
      ? idRange(t, { from: task.ids.from, to: task.ids.to, column: task.idColumn }).rows
      : t.rows;
  if (task.ids)
    assumptions.push(
      `Only ${task.ids.from}–${task.ids.to} from your previous request were used. Add "for all rows" to use the whole sheet.`,
    );
  let res = aggregate(table, inScope(table), {
    fn: task.fn,
    column: task.column,
    criteria: task.conditions || [],
  });
  let recalc = false;
  if (res.uncalculated?.length) {
    const re = await recalculated(doc, ctx).catch((e) => ({
      doc: null,
      note: `Recalculation failed: ${e.message}`,
    }));
    if (re.doc) {
      const t2 = re.doc.tables.find((t) => t.name === table.name);
      if (t2) {
        table = t2;
        res = aggregate(table, inScope(table), {
          fn: task.fn,
          column: task.column,
          criteria: task.conditions || [],
        });
        recalc = true;
      }
    }
    if (re.note) assumptions.push(re.note);
  }
  const scopeRows = res.conditions.length
    ? filterRows(table, inScope(table), task.conditions).rows
    : inScope(table);
  const src = sourceOf(
    doc,
    table,
    scopeRows.map((r) => r.ref),
  );
  const label = res.column
    ? `${res.fn} of ${res.column}${res.columnLetter ? ` (column ${res.columnLetter})` : ''}`
    : res.fn;
  const value = res.value === null ? 'no numeric values' : fmtNum(res.value);
  const lines = [`**${label} = ${value}**`, ''];
  lines.push('**Calculation**');
  if (res.conditions.length)
    lines.push(
      `- Condition: ${res.conditions.join(' AND ')} → ${plural(res.rowsConsidered, 'row')} matched`,
    );
  else
    lines.push(
      `- Rows considered: ${plural(res.rowsConsidered, 'data row')}`,
    );
  if (!['COUNTIF', 'COUNTA', 'COUNTBLANK'].includes(res.fn))
    lines.push(`- Numeric cells used: ${res.included}`);
  const formula = excelEquivalent(
    table,
    scopeRows,
    res,
    res.conditions.length ? filterRows(table, inScope(table), task.conditions).conditions : [],
  );
  if (formula && res.excelValue === undefined) lines.push(`- Excel equivalent: \`${formula}\``);
  else if (formula)
    lines.push(
      `- Excel's \`${formula}\` would show ${fmtNum(res.excelValue)}, because Excel ignores the ${res.textNumbers} number(s) stored as text that are counted here`,
    );
  lines.push(
    `- Check: ${res.verified ? 'recomputed independently — same result' : '⚠️ independent re-check disagreed'}`,
  );
  const excluded = [];
  if (res.blanks.length)
    excluded.push(
      `- Blank cells (not counted, not treated as 0): ${res.blanks.length} — ${src.rowKind} ${compactList([...res.blanks].sort((a, b) => a - b).slice(0, 40))}`,
    );
  if (res.invalid.length)
    excluded.push(
      `- Non-numeric cells excluded: ${res.invalid.length} — ${res.invalid
        .slice(0, 10)
        .map((x) => `${src.rowKind === 'rows' ? 'row' : 'record'} ${x.row}: "${x.value}"`)
        .join(', ')}${res.invalid.length > 10 ? ', …' : ''}`,
    );
  if (res.errors.length)
    excluded.push(
      `- Error cells excluded: ${res.errors.length} — ${res.errors
        .slice(0, 10)
        .map((x) => `row ${x.row}: ${x.error}`)
        .join(', ')}`,
    );
  if (res.uncalculated?.length)
    excluded.push(
      `- Formula cells with no saved result (unknown, excluded): ${res.uncalculated.length} — e.g. row ${res.uncalculated[0].row}: =${res.uncalculated[0].formula}`,
    );
  if (res.conditionSkipped?.length)
    excluded.push(`- Rows the condition could not be checked on: ${res.conditionSkipped.length}`);
  if (excluded.length) lines.push('', '**Excluded / warnings**', ...excluded);
  const notes = [];
  if (res.textNumbers)
    notes.push(
      `- ${res.textNumbers} number(s) were stored as text (e.g. "1,200") and were read as numbers`,
    );
  if (res.formulaResults)
    notes.push(
      `- ${res.formulaResults} value(s) are the saved results of formulas (formula text is not re-run)`,
    );
  if (res.at?.length) notes.push(`- Found at ${src.rowKind} ${compactList(res.at.slice(0, 20))}`);
  if (notes.length) lines.push('', '**Notes**', ...notes);
  if (assumptions.length) lines.push('', '**Assumptions**', ...assumptions.map((a) => `- ${a}`));
  if (res.invalid.length || res.errors.length || res.uncalculated?.length)
    warnings.push('Some cells were excluded from the calculation (listed above).');
  let out = null;
  if (task.output) {
    const rows = [
      [
        res.fn,
        res.column || '',
        res.value,
        res.rowsConsidered,
        res.included,
        res.blanks.length,
        res.invalid.length + res.errors.length + (res.uncalculated?.length || 0),
        res.conditions.join(' AND '),
      ],
    ];
    out = await tableOutput(ctx, {
      output: task.output,
      title: label,
      columns: [
        'Function',
        'Column',
        'Result',
        'Rows considered',
        'Numbers used',
        'Blank',
        'Excluded',
        'Condition',
      ],
      rows,
      source: sourceText(src),
      fileBase: `${doc.name.replace(/\.[^.]+$/, '')}-${res.fn.toLowerCase()}`,
    });
  }
  return {
    markdown: lines.join('\n') + (out ? `\n\n${out.line}` : ''),
    sources: [src],
    warnings,
    value: res.value,
    ...(recalc ? { suppress: /no saved result/ } : {}),
  };
}

async function doFilter(task, docs, ctx) {
  const { doc, table } = pickTable(task, docs);
  const f = filterRows(table, table.rows, task.conditions || []);
  let rows = task.sort?.length ? sortRows(table, f.rows, task.sort) : f.rows;
  const matched = rows.length;
  if (task.limit) rows = rows.slice(0, task.limit);
  const src = sourceOf(
    doc,
    table,
    rows.map((r) => r.ref),
  );
  const desc = [
    ...(f.conditions.length
      ? [`Filter: ${f.conditions.map((c) => describeCondition(c)).join(' AND ')}`]
      : []),
    ...(task.sort?.length
      ? [
          `Sorted by ${task.sort.map((s) => `${s.column} (${s.direction === 'desc' ? 'high → low' : 'low → high'})`).join(', ')}`,
        ]
      : []),
    ...(task.limit ? [`Limited to ${task.limit} of ${matched} matching rows`] : []),
  ];
  const columns = [...table.columns];
  let text = `**${plural(rows.length, 'row')}**${task.limit ? '' : ' match'} out of ${plural(table.rows.length, 'data row')}.\n\n- ${desc.join('\n- ')}\n\n${rows.length ? rowsMarkdown(table, rows) : '_No rows match._'}`;
  text += pageable(ctx, {
    title: 'Filtered rows',
    columns,
    rows: fullRows(table, rows),
    source: '',
  });
  if (f.skipped.length)
    text += `\n\n⚠️ ${plural(f.skipped.length, 'row')} could not be compared (${[...new Set(f.skipped.map((s) => s.reason))].join(', ')}) and were left out.`;
  const out = await tableOutput(ctx, {
    output: task.output,
    title: 'Filtered rows',
    columns,
    rows: fullRows(table, rows),
    summary: desc,
    source: '',
    fileBase: `${doc.name.replace(/\.[^.]+$/, '')}-filtered`,
  });
  return {
    markdown: text + (out ? `\n\n${out.line}` : ''),
    sources: [src],
    partial: f.skipped.length > 0,
  };
}

async function doGroup(task, docs, ctx) {
  const { doc } = pickTable(task, docs);
  let { table } = pickTable(task, docs);
  let rows = table.rows;
  const conditions = task.conditions || [];
  let f = null;
  if (conditions.length) {
    f = filterRows(table, rows, conditions);
    rows = f.rows;
  }
  let by = task.by || [];
  if (task.monthColumn) {
    const mc = resolveColumn(table, task.monthColumn);
    table = {
      ...table,
      columns: [...table.columns, 'Month'],
      columnLetters: undefined,
      rows: table.rows.map((r) => ({
        ...r,
        values: [...r.values, monthKey(r.values[mc]) || '(no date)'],
      })),
    };
    const ids = new Set(rows.map((r) => r.ref));
    rows = table.rows.filter((r) => ids.has(r.ref));
    by = ['Month'];
  }
  const g = groupRows(table, rows, { by, aggregates: task.aggregates });
  let out = g.rows;
  if (task.monthColumn)
    out = [...out].sort((a, b) => String(a.values[0]).localeCompare(String(b.values[0])));
  else if (task.sort?.length) {
    const idx = Math.max(
      0,
      g.columns.findIndex((c) => normKey(c).includes(normKey(task.sort[0].column))),
    );
    out = [...out].sort(
      (a, b) =>
        (Number(a.values[idx]) - Number(b.values[idx]) ||
          String(a.values[idx]).localeCompare(String(b.values[idx]))) *
        (task.sort[0].direction === 'desc' ? -1 : 1),
    );
  }
  if (task.limit) out = out.slice(0, task.limit);
  const src = sourceOf(
    doc,
    table,
    rows.map((r) => r.ref),
  );
  const columns = [...g.columns, 'Rows'];
  const data = out.map((r) => [...r.values, r.members.length]);
  const valueIdx = g.columns.length - 1;
  const grand = task.aggregates[0]?.column
    ? aggregate(table, rows, { fn: 'SUM', column: task.aggregates[0].column })
    : null;
  let text = `**${g.columns.slice(by.length).join(', ')} by ${by.join(', ')}** — ${plural(out.length, 'group')} from ${plural(rows.length, 'row')}.${conditions.length ? `\n\n- Filter: ${f.conditions.map((c) => describeCondition(c)).join(' AND ')}` : ''}\n\n${plainTable(columns, data)}`;
  text += pageable(ctx, { title: 'Groups', columns, rows: data, source: '' });
  if (grand && task.aggregates[0].fn === 'SUM')
    text += `\n\n- Check: the group totals add up to ${fmtNum(data.reduce((s, r) => s + (Number(r[valueIdx]) || 0), 0))}; overall SUM = ${fmtNum(grand.value)}${task.limit ? ' (only the shown groups are added)' : ''}`;
  if (g.warnings.length) text += `\n\n⚠️ ${g.warnings.slice(0, 5).join(' ')}`;
  const chart =
    data.length <= 40
      ? {
          title: g.columns[valueIdx],
          labels: data.map((r) => r[0]),
          values: data.map((r) => r[valueIdx]),
          labelTitle: by.join(', '),
          valueTitle: g.columns[valueIdx],
        }
      : null;
  const outFile = await tableOutput(ctx, {
    output: task.output,
    title: `${g.columns[valueIdx]} by ${by.join(', ')}`.slice(0, 80),
    columns,
    rows: data,
    source: sourceText(src),
    chart,
    totals: task.aggregates[0]?.fn === 'SUM' ? [g.columns[valueIdx]] : [],
    fileBase: `${doc.name.replace(/\.[^.]+$/, '')}-summary`,
  });
  return { markdown: text + (outFile ? `\n\n${outFile.line}` : ''), sources: [src] };
}

async function doDuplicates(task, docs, ctx) {
  const { doc, table } = pickTable(task, docs);
  const d = findDuplicates(table, table.rows, { columns: task.columns });
  const src = sourceOf(
    doc,
    table,
    d.rows.map((r) => r.ref),
  );
  const columns = [...d.columns, 'Times', `${rowLabel(table)}s`];
  const data = d.groups.map((g) => [...g.key, g.count, compactList(g.rows)]);
  let text = d.groups.length
    ? `**${plural(d.groups.length, 'duplicate group')}** (${plural(d.duplicateRows, 'extra row')}) by ${d.columns.length === table.columns.length ? 'the whole row' : d.columns.join(' + ')}.\n\n${plainTable(columns, data)}`
    : `**No duplicates** by ${d.columns.length === table.columns.length ? 'the whole row' : d.columns.join(' + ')} in ${plural(table.rows.length, 'row')}.`;
  text += pageable(ctx, { title: 'Duplicates', columns, rows: data, source: '' });
  text +=
    '\n\n- Matching ignores letter case and surrounding spaces. Nothing was removed; ask "remove duplicates" for a cleaned copy.';
  const out = await tableOutput(ctx, {
    output: task.output,
    title: 'Duplicates',
    columns,
    rows: data,
    fileBase: `${doc.name.replace(/\.[^.]+$/, '')}-duplicates`,
  });
  return { markdown: text + (out ? `\n\n${out.line}` : ''), sources: [src] };
}

async function doSearch(task, docs, ctx) {
  const parts = [];
  const sources = [];
  for (const doc of docsFor(task, docs)) {
    if (doc.tables?.length && (doc.kind === 'spreadsheet' || doc.kind === 'json')) {
      for (const table of doc.tables) {
        const r = searchRows(table, table.rows, task.query, {
          column: task.column,
          exact: task.exact,
        });
        if (!r.rows.length) continue;
        const src = sourceOf(
          doc,
          table,
          r.rows.map((x) => x.ref),
        );
        sources.push(src);
        parts.push(
          `**${plural(r.rows.length, 'row')}** contain "${task.query}":\n\n${rowsMarkdown(table, r.rows)}${pageable(ctx, { title: `Search: ${task.query}`, columns: [...table.columns], rows: fullRows(table, r.rows), source: '' })}`,
        );
      }
    } else {
      const r = searchText(doc, task.query);
      if (!r.total) continue;
      sources.push({
        file: doc.name,
        where: [
          ...new Set(
            r.hits.map((h) => (h.page ? `p.${h.page}` : h.section || `para ${h.paragraph}`)),
          ),
        ]
          .slice(0, 20)
          .join(', '),
      });
      parts.push(
        `**${plural(r.total, 'match', 'matches')}** for "${r.query}":\n\n${r.hits
          .slice(0, 30)
          .map((h) => `- ${h.snippet}`)
          .join(
            '\n',
          )}${r.hits.length > 30 || r.truncated ? `\n- … ${r.total - Math.min(30, r.hits.length)} more` : ''}`,
      );
    }
  }
  if (!parts.length)
    return {
      markdown: `"${task.query}" was not found in ${docsFor(task, docs)
        .map((d) => d.name)
        .join(', ')}.`,
      sources: [],
    };
  return { markdown: parts.join('\n\n'), sources };
}

async function doInspect(task, docs) {
  const parts = [];
  for (const doc of docsFor(task, docs)) {
    const d = describeDocument(doc);
    const m = doc.metadata || {};
    const lines = [
      `### ${doc.name}`,
      `- Type: ${doc.kind.toUpperCase()} (${doc.ext}), ${Math.max(1, Math.round((doc.size || 0) / 1024))} KB`,
    ];
    if (doc.pages)
      lines.push(
        `- Pages: ${doc.pages.length}${m.scannedPages?.length ? ` (scanned: ${compactList(m.scannedPages)})` : ''}; ${m.textBased === false ? 'image-only (scanned) PDF' : 'text-based PDF'}`,
      );
    if (m.title || m.author) lines.push(`- Title / author: ${m.title || '—'} / ${m.author || '—'}`);
    if (doc.sections?.length > 1)
      lines.push(
        `- Sections: ${doc.sections
          .slice(0, 20)
          .map((s) => s.title)
          .join(' · ')}`,
      );
    for (const t of d.tables) {
      lines.push(
        `- **${t.name}**: ${plural(t.rows, 'data row')}, ${plural(t.columns.length, 'column')}${t.headerRow ? `, header on row ${t.headerRow}` : ''}${t.formulaCells ? `, ${t.formulaCells} formula cell(s)` : ''}${t.merged ? `, ${t.merged} merged range(s)` : ''}`,
      );
      lines.push(
        '',
        plainTable(
          ['Column', 'Letter', 'Type'],
          t.columns.map((c, i) => [c, t.columnLetters?.[i] || '', t.types[i]]),
          60,
        ),
        '',
      );
    }
    if (m.sheets?.some((s) => s.empty))
      lines.push(
        `- Empty sheets: ${m.sheets
          .filter((s) => s.empty)
          .map((s) => s.name)
          .join(', ')}`,
      );
    if (doc.warnings?.length) lines.push(...doc.warnings.map((w) => `- ⚠️ ${w}`));
    parts.push(lines.join('\n'));
  }
  return { markdown: parts.join('\n\n') };
}

async function doPages(task, docs, ctx) {
  const doc = docsFor(task, docs).find((d) => d.pages);
  if (!doc) throw new DocIntelError('NOT_PAGED', 'Page ranges apply to PDF files only.');
  const r = extractPages(doc, task.pages.from, task.pages.to);
  let text = `**${doc.name} — page${r.from === r.to ? ` ${r.from}` : `s ${r.from}–${r.to}`}** of ${r.total}${r.truncated ? ` (you asked up to ${r.requestedTo}; the document ends at ${r.total})` : ''}.\n\n`;
  text += r.pages
    .map(
      (p) =>
        `#### Page ${p.number}${p.ocr ? ` _(OCR, ${p.ocr.confidence}% confidence)_` : p.scanned ? ' _(scanned — no text)_' : ''}\n\n${String(
          p.text || '',
        )
          .slice(0, 4000)
          .replace(
            /\n/g,
            '  \n',
          )}${p.text.length > 4000 ? '\n\n_… page text shortened in chat; download for the full text._' : ''}`,
    )
    .join('\n\n');
  if (task.output) {
    const sub = {
      ...doc,
      pages: r.pages,
      tables: doc.tables.filter((t) => t.source?.page >= r.from && t.source?.page <= r.to),
      text: r.pages.map((p) => p.text).join('\n\n'),
    };
    const target = ['docx', 'txt', 'pdf', 'md', 'json'].includes(task.output) ? task.output : 'txt';
    const title = `${doc.name.replace(/\.[^.]+$/, '')} pages ${r.from}-${r.to}`;
    const rendered = await renderDocument(
      target,
      { title, blocks: documentBlocks(sub), data: { file: doc.name, pages: r.pages } },
      ctx.pdfOptions,
    );
    const out = await saveVerified(ctx, {
      name: withExtension(title, target),
      buffer: rendered.buffer,
      ext: target,
      notes: rendered.notes,
    });
    text += `\n\n${out.line}`;
  }
  return { markdown: text, sources: [{ file: doc.name, where: `pages ${r.from}–${r.to}` }] };
}

async function doExplain(task, docs, ctx) {
  if (!ctx.chat)
    throw new DocIntelError(
      'MODEL_UNAVAILABLE',
      'Summaries need the local model (Ollama) to be running.',
      { status: 503 },
    );
  const targets = docsFor(task, docs);
  let content = '';
  const emitted = (t) => {
    content += t;
    ctx.emit?.(t);
  };
  const links = [];
  for (const [i, doc] of targets.entries()) {
    if (targets.length > 1) emitted(`${i ? '\n\n' : ''}## ${doc.name}\n\n`);
    const text = await explainDocument({
      doc,
      mode: task.action,
      sectionWise: task.sectionWise,
      language: task.language,
      request: ctx.message,
      pages: task.pages,
      chat: ctx.chat,
      extractChat: ctx.extractChat,
      emit: emitted,
      status: ctx.status,
      signal: ctx.signal,
    });
    if (task.output && ['docx', 'pdf', 'pptx', 'md', 'txt', 'html'].includes(task.output)) {
      const title = `${task.action === 'explain' ? 'Explanation' : 'Summary'} — ${doc.name.replace(/\.[^.]+$/, '')}`;
      const blocks = markdownBlocks(text);
      const r = await renderDocument(
        task.output,
        { title, blocks, header: doc.name },
        ctx.pdfOptions,
      );
      const out = await saveVerified(ctx, {
        name: withExtension(title.replace(/ — /, '-'), task.output),
        buffer: r.buffer,
        ext: task.output,
        notes: r.notes,
        expectations: { contains: [title.slice(0, 30)] },
      });
      links.push(out.line);
    }
  }
  if (links.length) emitted(`\n\n${links.join('\n\n')}`);
  return {
    markdown: content,
    streamed: true,
    sources: targets.map((d) => ({
      file: d.name,
      where: d.pages
        ? `${d.pages.length} page(s)`
        : d.sections
          ? `${d.sections.length} section(s)`
          : 'whole document',
    })),
  };
}

/** Rich markdown → structured blocks for saving model text into DOCX/PDF/PPTX/HTML/MD/TXT. */
export function markdownBlocks(text) {
  return parseRichBlocks(text, { stripChatUi: true });
}

// ------------------------------------------------- export of the previous chat answer

const EXPORT_VERB =
  /^\s*(?:(?:can|could|would|will)\s+you\s+)?(?:please\s+)?(?:generate|create|make|export|download|save|give(?:\s+me)?|convert|send|prepare|get|compare|evaluate|review|pick|choose|select|combine|merge|consolidate|synthesize)\b/i;
// "PDF venum", "pdf la kudu", "I need this in Word": a wish instead of a verb.
// "above response give to pdf format", "this ah pdf ah maathu", "output as pdf": the verb need not come first.
const EXPORT_WISH =
  /\b(?:need|want|venum|vendum|veenum|kudu|kodu|kudunga|kodunga|pannu|pannunga|podu|thaa|tha|send|give|convert|export|save|download|change|maathu|maathi|mathu|maattru|output|share|provide|generate|create|make)\b/i;
const EXPORT_FILLER =
  /\b(?:need|want|venum|vendum|veenum|kudu|kodu|kudunga|kodunga|pannu|pannunga|podu|thaa|tha|change|maathu|maathi|mathu|maattru|oru|about|la|le|ah|aa|i|my|code|vba|macro|script|program|content|details|info|information|please|pls|can|could|would|will|you|me|us|a|an|the|this|that|it|these|those|them|above|previous|last|latest|recent|answer|answers|result|results|response|responses|reply|replies|output|table|data|records|rows|list|as|to|in|into|of|for|file|document|doc|report|version|copy|format|generate|create|make|export|download|save|give|convert|send|prepare|get|now|again|same|also|and|with|all|full|one|single|only|thing|things|everything|stuff|points|steps|guide|notes|parts|combined|combine|together|ellam|ella|ellame|ellaam|serthu|sertthu|ms|query|question|otherwise|instead|or|then|just|kindly|chat|conversation|message|messages|explanation|whole|entire|complete|share|provide|word|docx|pdf|excel|xlsx|spreadsheet|workbook|sheet|csv|json|markdown|md|txt|text|plain|html|web|page|pptx|ppt|powerpoint)\b/gi;
const REFERS_TO_ANSWER =
  /\b(?:this|that|it|above|previous|last|latest|same|everything|entire|whole|combined|together|ellam|ellame)\b|\ball\s+(?:things|parts|answers|responses|steps|points|above)\b|\b(?:the|your|first|second|third|fourth|fifth|\d+(?:st|nd|rd|th)?)\s+(?:answer|answers|result|results|response|responses|reply|replies|table|output|data|records|rows)\b|\b(?:response|answer|reply)\s*#?\s*\d+\b/i;

const ORDINAL_MAP = {
  first: 1,
  '1st': 1,
  second: 2,
  '2nd': 2,
  third: 3,
  '3rd': 3,
  fourth: 4,
  '4th': 4,
  fifth: 5,
  '5th': 5,
  sixth: 6,
  '6th': 6,
  seventh: 7,
  '7th': 7,
  eighth: 8,
  '8th': 8,
  ninth: 9,
  '9th': 9,
  tenth: 10,
  '10th': 10,
};

/** Extract explicit 1-based response indices mentioned in a prompt (e.g. "response 1", "second answer"). */
function extractMentionedResponseIndices(text) {
  const found = [];
  const push = (n) => {
    if (Number.isInteger(n) && n >= 1 && n <= 50 && !found.includes(n)) found.push(n);
  };
  const s = String(text || '');
  // "response 1 and 2" / "responses 1, 2 and 3" / "response #2"
  for (const m of s.matchAll(
    /\b(?:response|responses|answer|answers|reply|replies)\s*#?\s*((?:\d+(?:\s*(?:,|and|&|to|-)\s*)?)+)/gi,
  )) {
    for (const num of m[1].matchAll(/\d+/g)) push(Number(num[0]));
  }
  // "1st response", "first answer", "second response"
  for (const m of s.matchAll(
    /\b(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|\d+(?:st|nd|rd|th))\s+(?:response|answer|reply|result)\b/gi,
  )) {
    const key = m[1].toLowerCase();
    push(ORDINAL_MAP[key] || Number(key.replace(/[^0-9]/g, '')));
  }
  return found;
}

/**
 * Strips token-limit / context-window footers appended to chat messages.
 */
export function stripLimitFooter(text) {
  return String(text || '')
    .replace(/\n*---\n+\*(?:Response reached the token limit|Context window notice:)[\s\S]*?\*\s*$/i, '')
    .trim();
}

const EXPORT_RECEIPT_PHRASE_RE =
  /—\s*(?:the previous answer as|response\s+\d+\s+as|all\s+\d+\s+rows?\s+exported\s+as|\d+\s+rows?\s+exported\s+as|compared\s+\d+\s+responses?\s+and\s+generated\s+the\s+best|converted\s+to|excel\s+(?:workbook|template)\s+(?:created|with)|csv\s+created\s+with)\b/i;

const COMPARE_BEST_RECEIPT_RE =
  /—\s*compared\s+\d+\s+responses?\s+and\s+generated\s+the\s+best\b/i;

export function isCompareBestReceiptMessage(content) {
  const s = String(content || '');
  return COMPARE_BEST_RECEIPT_RE.test(s) && /#chanakya-output=/i.test(s);
}

/**
 * Returns true when an assistant chat message is a file-export confirmation receipt,
 * verification stub, name-update acknowledgment, or trivial error/clarification — NOT
 * a substantive content response that should be re-exported on "save as pdf" / "save as word".
 */
export function isExportReceiptMessage(content) {
  const raw = stripLimitFooter(content);
  if (!raw) return true;
  if (/^_?No file was made\b/i.test(raw)) return true;
  if (/^Got it!\s+I'll remember to call you\b/i.test(raw)) return true;
  if (/^Which language should I translate\b/i.test(raw)) return true;
  if (EXPORT_RECEIPT_PHRASE_RE.test(raw) && /#chanakya-output=/i.test(raw)) return true;

  // Any message containing a download link whose non-UI/non-verification body is short is a receipt.
  if (/#chanakya-output=/i.test(raw)) {
    const stripped = raw
      .split(/\r?\n/)
      .filter((line) => {
        const t = line.trim();
        if (!t) return false;
        if (/\[[^\]]*\]\(#chanakya-output=[^)]*\)/i.test(t)) return false;
        if (/^_[✓ℹ⚠]/u.test(t)) return false;
        if (/^\*\*[^*\n]+\*\*\s*—\s*/.test(t)) return false;
        return true;
      })
      .join(' ')
      .trim();
    if (stripped.length < 120) return true;
  }

  // Short single-line warning/error replies are not exportable content.
  if (/^⚠️\s/.test(raw) && raw.length < 240 && !raw.includes('\n\n')) return true;
  return false;
}

/**
 * Extracts all substantive assistant responses in chronological order (1-based),
 * skipping file-export confirmation receipts so consecutive exports like
 * "save as word" -> "save as pdf" always export the real content response.
 */
export function extractSubstantiveResponses(history) {
  const list = Array.isArray(history) ? history : [];
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (item?.role !== 'assistant' || typeof item.content !== 'string') continue;
    const cleaned = stripLimitFooter(item.content);
    if (!cleaned || isExportReceiptMessage(cleaned)) continue;
    let userPrompt = '';
    for (let j = i - 1; j >= 0; j--) {
      if (list[j]?.role === 'user' && typeof list[j].content === 'string' && list[j].content.trim()) {
        userPrompt = list[j].content.trim();
        break;
      }
    }
    out.push({
      index: out.length + 1,
      historyIndex: i,
      content: cleaned,
      userPrompt,
    });
  }
  return out;
}

// Lightweight per-conversation cache of the most recent "compare every response -> best" synthesis,
// so an immediate follow-up like "save as word" after "compare every response -> best pdf" exports
// that same synthesized best document in the new format (invalidated as soon as a new Q&A arrives).
const recentSynthesizedExports = new Map();
const MAX_SYNTH_CACHE = 64;

function synthKey(userId, conversationId) {
  return `${userId || 'anon'}:${conversationId || 'default'}`;
}

function rememberSynthesizedExport(userId, conversationId, content, responseCount) {
  if (!conversationId || !content) return;
  const key = synthKey(userId, conversationId);
  recentSynthesizedExports.delete(key);
  recentSynthesizedExports.set(key, { content, responseCount });
  if (recentSynthesizedExports.size > MAX_SYNTH_CACHE) {
    const oldest = recentSynthesizedExports.keys().next().value;
    if (oldest) recentSynthesizedExports.delete(oldest);
  }
}

export function getRecentSynthesizedExport(userId, conversationId, currentResponseCount) {
  if (!conversationId) return null;
  const entry = recentSynthesizedExports.get(synthKey(userId, conversationId));
  if (!entry || entry.responseCount !== currentResponseCount) return null;
  return entry.content;
}

const COMPARE_BEST_VERB_RE =
  /\b(?:compare|comparing|evaluate|evaluating|review|reviewing|analyze|analyzing|check|checking|pick|choose|select|consolidate|synthesize|combine|merge)\b/i;
const COMPARE_BEST_TARGET_RE = /\b(?:response|responses|answer|answers|reply|replies)\b/i;
const COMPARE_BEST_QUALIFIER_RE =
  /\b(?:best|strongest|most\s+(?:accurate|complete|helpful)|better|top|every|all\s+(?:the\s+)?(?:responses|answers|replies)|each\s+(?:response|answer|reply))\b/i;
const COMPARE_BEST_EXPORT_ACTION_RE =
  /\b(?:generate|create|make|export|save|give|convert|download|prepare|output|produce|build|send|want|need|venum|kudu)\b/i;

function compareBestRequest(message) {
  const text = String(message || '').trim();
  if (!text || text.length > 260) return null;
  if (!COMPARE_BEST_TARGET_RE.test(text)) return null;
  if (!COMPARE_BEST_QUALIFIER_RE.test(text)) return null;
  const hasCompare = COMPARE_BEST_VERB_RE.test(text);
  const hasBest = /\b(?:best|strongest|top|most\s+(?:accurate|complete|helpful))\b/i.test(text);
  if (!hasCompare && !hasBest) return null;
  const output = wantedFormat(text);
  if (!['pdf', 'docx', 'pptx', 'md', 'txt', 'html'].includes(output)) return null;
  if (!COMPARE_BEST_EXPORT_ACTION_RE.test(text) && !/\b(?:as|in|into|to)\s+(?:a\s+)?(?:pdf|word|docx|pptx|md|txt|html)\b/i.test(text))
    return null;
  // Require clear reference to the chat's own responses (not a general topic question mentioning "best response").
  const indices = extractMentionedResponseIndices(text);
  const refersToChatResponses =
    indices.length > 0 ||
    /\b(?:every|all|each|above|previous|earlier|these|those|my|your|our)\s+(?:\w+\s+){0,2}(?:response|responses|answer|answers|reply|replies)\b/i.test(
      text,
    ) ||
    /\b(?:compare|evaluate|review|pick|choose|select)\s+(?:every|all|each|the|these|those|my|your)?\s*(?:response|responses|answer|answers|reply|replies)\b/i.test(
      text,
    ) ||
    /\bbest\s+(?:response|answer|reply)\b/i.test(text);
  if (!refersToChatResponses) return null;
  return {
    action: 'export',
    output,
    referential: true,
    convertVerb: false,
    compareBest: true,
    ...(indices.length ? { responseIndices: indices } : {}),
  };
}

/**
 * "Generate PDF", "export this to Excel", "save the above as Word", "save response 1 as PDF",
 * "compare every response and generate the best response as PDF": a file made from chat answer(s)
 * rather than a brand-new topic document.
 * Only bare/referential export requests qualify — anything describing new content goes to the normal router.
 */
export function routeAnswerExport(message) {
  const compared = compareBestRequest(message);
  if (compared) return compared;
  const whole = exportRequest(message);
  if (whole) return whole;
  // "what is this!!! i want this as a word doc": the request is the last sentence.
  const sentences = String(message || '')
    .split(/[.!?]+\s*|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (sentences.length > 1) {
    const lastCompared = compareBestRequest(sentences.at(-1));
    if (lastCompared) return lastCompared;
    return exportRequest(sentences.at(-1));
  }
  return null;
}

function exportRequest(message) {
  const text = String(message || '').trim();
  const indices = extractMentionedResponseIndices(text);
  const startsWithIndexedResponse =
    indices.length === 1 &&
    /^\W*(?:response|answer|reply|first|second|third|fourth|fifth|\d+(?:st|nd|rd|th))\b/i.test(text);
  if (
    !text ||
    text.length > 160 ||
    !(
      EXPORT_VERB.test(text) ||
      EXPORT_WISH.test(text) ||
      startsWithIndexedResponse ||
      /^\W*(?:pdf|word|docx|excel|xlsx|csv)\b/i.test(text)
    )
  )
    return null;
  const output = wantedFormat(text);
  if (!['pdf', 'docx', 'pptx', 'xlsx', 'csv', 'json', 'md', 'txt', 'html'].includes(output)) return null;
  // Strip explicit response index markers before checking that no unknown topic words remain.
  const cleanedForFiller =
    indices.length === 1
      ? text
          .replace(
            /\b(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|\d+(?:st|nd|rd|th)?)\b/gi,
            ' ',
          )
          .replace(/#/g, ' ')
      : text;
  if (cleanedForFiller.replace(EXPORT_FILLER, ' ').replace(/[\s.,!?:;'"()-]+/g, '')) return null;
  return {
    action: 'export',
    output,
    referential: REFERS_TO_ANSWER.test(text),
    convertVerb: /\bconvert\b/i.test(text),
    ...(indices.length === 1 ? { responseIndex: indices[0] } : {}),
  };
}

const cellText = (cell) =>
  cell
    .replace(/\\\|/g, '|')
    .replace(/\*\*|__|`/g, '')
    .trim();
const plainText = (text) =>
  String(text)
    .replace(/\[([^\]]*)\]\(#chanakya-[^)]*\)/g, '$1')
    .replace(/\*\*|__|`/g, '')
    .replace(/(^|\s)_([^_]+)_(?=\s|$)/g, '$1$2')
    .trim();

/** Chat Markdown → rich structured document blocks (preserves headings, lists, bold, callouts, kv, code, tables; strips greetings, user names, emojis, & references). */
export function answerBlocks(markdown, { userNames = [] } = {}) {
  const blocks = parseRichBlocks(markdown, { stripChatUi: true, userNames });
  const tables = blocks.filter((b) => b.type === 'table');
  return { blocks, tables };
}

function pickBestResponseFallback(candidates) {
  const score = (c) => {
    const text = String(c.content || '');
    const { blocks, tables } = answerBlocks(text);
    const headings = blocks.filter((b) => b.type === 'heading').length;
    const lists = blocks.filter((b) => b.type === 'bullets' || b.type === 'numbered').length;
    const lenScore = Math.min(text.length, 3500) / 100;
    const hedgingPenalty =
      /\b(?:i(?:'m| am) not sure|cannot answer|no information available|error occurred)\b/i.test(text)
        ? -12
        : 0;
    return lenScore + headings * 4 + tables.length * 8 + lists * 3 + hedgingPenalty;
  };
  return [...candidates].sort((a, b) => score(b) - score(a))[0];
}

async function synthesizeBestResponse(candidates, ctx) {
  if (!ctx.chat) return pickBestResponseFallback(candidates).content;
  const maxEach = Math.max(1200, Math.floor(14_000 / Math.max(1, candidates.length)));
  const bundle = candidates
    .map((c) => {
      const cleanedBody = blocksToText(
        { title: '', blocks: answerBlocks(c.content, { userNames: ctx.userNames }).blocks },
        { markdown: true },
      ).trim() || c.content;
      const header = c.userPrompt
        ? `### Response ${c.index} (User asked: "${c.userPrompt.slice(0, 180)}")`
        : `### Response ${c.index}`;
      return `${header}\n${cleanedBody.slice(0, maxEach)}`;
    })
    .join('\n\n---\n\n');

  const system = [
    'You are an intelligent enterprise document editor.',
    `Compare all ${candidates.length} candidate responses below on accuracy, completeness, clarity, depth, and usefulness.`,
    'Produce ONE single, publication-ready Markdown document representing the best, strongest consolidated response.',
    'Rules:',
    '- Start directly with `# <Clear Descriptive Title>` (no greetings or preamble before the title).',
    '- Organize with clean `##` section headings, concise paragraphs, bullet lists with **Bold Lead-in:** descriptions, and Markdown tables when structured comparisons fit.',
    '- Combine the strongest verified facts and insights from the best responses without repetition or contradictions; never invent facts not present in the responses.',
    '- STRICTLY REMOVE all personal greetings ("Hi", "Hello", "Hey"), user names, conversational openers ("Sure!", "Great question!", "Let me clarify"), emojis, chat sign-offs ("Would you like me to...", "Just say save as Word"), and meta-comments.',
    '- Output ONLY the final clean Markdown document.',
  ].join('\n');

  try {
    const synthesized = await ctx.chat([
      { role: 'system', content: system },
      {
        role: 'user',
        content: `User request: ${ctx.message || 'Compare all responses and produce the best document.'}\n\n<responses>\n${bundle}\n</responses>`,
      },
    ]);
    const clean = stripReferenceTags(String(synthesized || '')).trim();
    if (clean.length >= 40) return clean;
  } catch (error) {
    if (ctx.signal?.aborted) throw error;
  }
  return pickBestResponseFallback(candidates).content;
}

function deriveExportTitle(answer, blocks) {
  const firstHeading = blocks.find((b) => b.type === 'heading' && b.text)?.text;
  const regexHeading =
    answer.match(/^\s*#{1,6}\s+(.+)$/m)?.[1] ||
    answer.match(/^\s*\*\*([^*\n]{3,80})\*\*\s*$/m)?.[1];
  const raw = firstHeading || regexHeading || 'Chanakya response';
  return stripDecorativeEmojis(plainText(raw)).slice(0, 80) || 'Chanakya response';
}

async function doExport(task, docs, ctx) {
  const output = task.output;
  const formatLabel = output === 'docx' ? 'Word' : output.toUpperCase();
  const allResponses = Array.isArray(task.responses) ? task.responses : [];
  let answer = String(task.answer || '');
  let receiptSummary = `the previous answer as ${formatLabel}`;

  if (task.compareBest) {
    const candidates = task.responseIndices?.length
      ? task.responseIndices
          .map((idx) => allResponses[idx - 1])
          .filter(Boolean)
      : allResponses;
    if (!candidates.length) {
      throw new DocIntelError(
        'NOTHING_TO_EXPORT',
        'There are no previous responses in this chat to compare yet.',
      );
    }
    if (candidates.length === 1) {
      answer = candidates[0].content;
      receiptSummary = `the available response as ${formatLabel}`;
    } else {
      ctx.status?.(`Comparing ${candidates.length} responses to generate the best ${formatLabel}`);
      answer = await synthesizeBestResponse(candidates, ctx);
      rememberSynthesizedExport(ctx.userId, ctx.conversationId, answer, allResponses.length);
      receiptSummary = `compared ${candidates.length} responses and generated the best consolidated document as ${formatLabel}`;
    }
  } else if (Number.isInteger(task.responseIndex)) {
    const picked = allResponses[task.responseIndex - 1];
    if (!picked) {
      throw new DocIntelError(
        'NOTHING_TO_EXPORT',
        allResponses.length
          ? `Response ${task.responseIndex} was not found — there ${allResponses.length === 1 ? 'is only 1 response' : `are ${allResponses.length} responses`} in this chat.`
          : 'There is no previous response to export yet.',
      );
    }
    answer = picked.content;
    receiptSummary = `response ${task.responseIndex} as ${formatLabel}`;
  }

  // A paged result: export every row behind the table, not only the rows shown in chat.
  const pager = answer.match(/#chanakya-docintel=([0-9a-f-]{36})/i);
  const stored = pager && ctx.results?.get(ctx.userId, pager[1]);
  if (stored) {
    const storedTitle =
      stripDecorativeEmojis(plainText(stored.title || deriveExportTitle(answer, []))).slice(0, 80) ||
      'Chanakya response';
    const out = await tableOutput(ctx, {
      output,
      title: stored.title || storedTitle,
      columns: stored.columns,
      rows: stored.rows,
      source: stored.source,
      fileBase: storedTitle,
    });
    return {
      markdown: `**${storedTitle}** — all ${plural(stored.rows.length, 'row')} exported as ${output.toUpperCase()}.\n\n${out.line}`,
    };
  }
  const { blocks, tables } = answerBlocks(answer, { userNames: ctx.userNames });
  if (!blocks.length)
    throw new DocIntelError(
      'NOTHING_TO_EXPORT',
      'The previous answer has no content to put in a file.',
    );
  const title = deriveExportTitle(answer, blocks);
  if (['xlsx', 'csv', 'json'].includes(output)) {
    if (!tables.length)
      throw new DocIntelError(
        'NOTHING_TO_EXPORT',
        `The previous answer has no table to put in ${output === 'xlsx' ? 'an Excel sheet' : `a ${output.toUpperCase()} file`}. Ask for PDF or Word instead.`,
      );
    const [first] = tables;
    const out = await tableOutput(ctx, {
      output,
      title,
      columns: first.columns,
      rows: first.rows,
      fileBase: title,
    });
    return {
      markdown: `**${title}** — ${plural(first.rows.length, 'row')} exported as ${output.toUpperCase()}.${tables.length > 1 ? ` Only the first of ${tables.length} tables is included.` : ''}\n\n${out.line}`,
    };
  }
  const dedupedBlocks = stripDuplicateTitleHeading(blocks, title);
  const exportBlocks = ['pdf', 'docx', 'html', 'pptx'].includes(output)
    ? ensureDiagramBlock(title, dedupedBlocks, ctx.message || '')
    : dedupedBlocks;
  ctx.status?.(`Creating the ${output.toUpperCase()} file`);
  const r = await renderDocument(
    output,
    { title, blocks: exportBlocks, header: title },
    { ...(ctx.pdfOptions || {}), signal: ctx.signal },
  );
  ctx.status?.('Checking the generated file');
  const out = await saveVerified(ctx, {
    name: withExtension(title, output),
    buffer: r.buffer,
    ext: output,
    notes: r.notes,
    expectations: {
      contains: [title.slice(0, 40)],
      ...(output === 'docx' && tables.length ? { tables: tables.length } : {}),
    },
  });
  return {
    markdown: `**${title}** — ${receiptSummary}.\n\n${out.line}`,
  };
}

function comparisonMarkdown(c) {
  const out = [`**Comparing ${c.a} → ${c.b}**`];
  if (c.text) {
    const t = c.text;
    if (t.identical) out.push('- Text: identical.');
    else {
      out.push(
        `- Text: ${t.counts.changed} changed, ${t.counts.added} added, ${t.counts.removed} removed (of ${t.unitsA} → ${t.unitsB} lines/paragraphs; ${t.same} unchanged).`,
      );
      if (t.changed.length)
        out.push(
          '',
          '**Changed**',
          ...t.changed
            .slice(0, 25)
            .map((x) => `- "${x.before.text.slice(0, 160)}" → "${x.after.text.slice(0, 160)}"`),
        );
      if (t.added.length)
        out.push(
          '',
          `**Only in ${c.b}**`,
          ...t.added.slice(0, 25).map((x) => `- ${x.text.slice(0, 200)}`),
        );
      if (t.removed.length)
        out.push(
          '',
          `**Only in ${c.a}**`,
          ...t.removed.slice(0, 25).map((x) => `- ${x.text.slice(0, 200)}`),
        );
      if (t.truncated || t.changed.length > 25 || t.added.length > 25 || t.removed.length > 25)
        out.push(
          '_Only the first differences are listed; download the comparison for all of them._',
        );
    }
  }
  if (c.sections && (c.sections.counts.added || c.sections.counts.removed || c.sections.counts.changed))
    out.push(
      '',
      `**Sections** — ${c.sections.counts.changed} changed, ${c.sections.counts.added} added, ${c.sections.counts.removed} removed, ${c.sections.same} unchanged`,
      ...c.sections.added.slice(0, 15).map((s) => `- Added: ${s}`),
      ...c.sections.removed.slice(0, 15).map((s) => `- Removed: ${s}`),
      ...c.sections.changed.slice(0, 15).map((s) => `- Changed: ${s.section} (${s.similarity}% similar)`),
    );
  if (c.schema)
    out.push(
      '',
      `**JSON schema** — ${c.schema.compatible ? 'compatible (no field removed or retyped)' : 'changed in a breaking way'}`,
      ...c.schema.added.slice(0, 20).map((p) => `- Field added: \`${p}\``),
      ...c.schema.removed.slice(0, 20).map((p) => `- Field removed: \`${p}\``),
      ...c.schema.changed.slice(0, 20).map((x) => `- Type changed: \`${x.path}\` ${x.before} → ${x.after}`),
    );
  for (const t of c.tables) {
    out.push(
      '',
      `**Table ${t.tableA}${t.tableA !== t.tableB ? ` ↔ ${t.tableB}` : ''}** (${t.rowsA} → ${t.rowsB} rows${t.key ? `, matched by ${t.key}` : ', matched by whole rows'})`,
    );
    if (t.columnsAdded.length) out.push(`- Columns added: ${t.columnsAdded.join(', ')}`);
    if (t.columnsRemoved.length) out.push(`- Columns removed: ${t.columnsRemoved.join(', ')}`);
    out.push(
      `- Rows added: ${t.counts.added}, removed: ${t.counts.removed}, changed cells: ${t.counts.changed}`,
    );
    if (t.mode === 'key') {
      if (t.added.length)
        out.push(
          `- Added ${t.key}: ${t.added.slice(0, 30).join(', ')}${t.added.length > 30 ? ', …' : ''}`,
        );
      if (t.removed.length)
        out.push(
          `- Removed ${t.key}: ${t.removed.slice(0, 30).join(', ')}${t.removed.length > 30 ? ', …' : ''}`,
        );
      if (t.changes.length)
        out.push(
          '',
          plainTable(
            [t.key, 'Column', 'Before', 'After'],
            t.changes.slice(0, 50).map((x) => [x.key, x.column, x.before, x.after]),
          ),
        );
    }
  }
  return out.join('\n');
}

async function doCompare(task, docs, ctx) {
  const [a, b] = docsFor(task, docs);
  if (!a || !b) throw new DocIntelError('NEED_TWO', 'Attach two documents to compare.');
  const c = compareDocuments(a, b);
  let text = comparisonMarkdown(c);
  ctx.emit?.(text);
  let explanation = '';
  if (
    ctx.chat &&
    !(
      c.text?.identical &&
      c.tables.every((t) => !t.counts.added && !t.counts.removed && !t.counts.changed)
    )
  ) {
    ctx.emit?.(
      '\n\n**What this means** _(explanation by the local model, based only on the differences above)_\n\n',
    );
    try {
      explanation = await explainComparison({
        comparisonMarkdown: text,
        language: task.language,
        chat: ctx.chat,
        extractChat: ctx.extractChat,
        emit: (t) => ctx.emit?.(t),
        signal: ctx.signal,
      });
      explanation = `\n\n**What this means** _(explanation by the local model, based only on the differences above)_\n\n${explanation}`;
    } catch (error) {
      if (ctx.signal?.aborted) throw error;
      explanation =
        '\n\n_The local model is unavailable, so only the exact differences are shown._';
      ctx.emit?.(explanation);
    }
  }
  text += explanation;
  if (task.output && ['docx', 'pdf', 'md', 'txt', 'html'].includes(task.output)) {
    const title = `Comparison — ${a.name} vs ${b.name}`;
    const r = await renderDocument(
      task.output,
      { title, blocks: markdownBlocks(text.replace(/^\*\*Comparing.*$/m, '')) },
      ctx.pdfOptions,
    );
    const out = await saveVerified(ctx, {
      name: withExtension(
        `comparison-${a.name.replace(/\.[^.]+$/, '')}-${b.name.replace(/\.[^.]+$/, '')}`,
        task.output,
      ),
      buffer: r.buffer,
      ext: task.output,
      notes: r.notes,
    });
    ctx.emit?.(`\n\n${out.line}`);
    text += `\n\n${out.line}`;
  } else if (task.output && ['xlsx', 'pptx', 'csv', 'json'].includes(task.output)) {
    // Excel: summary + changed cells + added/removed sheets; PowerPoint: the same as slides.
    const out = await comparisonFile(c, task, ctx);
    if (out.partial) ctx.partial = true;
    ctx.emit?.(out.line);
    text += out.line;
  }
  return {
    markdown: text,
    streamed: true,
    sources: [
      { file: a.name, where: 'whole document' },
      { file: b.name, where: 'whole document' },
    ],
  };
}

async function doConvert(task, docs, ctx) {
  const parts = [];
  const targets = docsFor(task, docs);
  for (const doc of targets) {
    ctx.status?.(`Converting ${doc.name} to ${String(task.output).toUpperCase()}`);
    let outputs;
    try {
      outputs = await convertDocument({
        doc,
        target: task.output,
        original: doc.original || null,
        signal: ctx.signal,
        soffice: ctx.soffice,
        pdfOptions: ctx.pdfOptions,
      });
    } catch (error) {
      if (!(error instanceof DocIntelError)) throw error;
      parts.push(`⚠️ **${doc.name}**: ${error.message}`);
      continue;
    }
    const lines = [`**${doc.name} → ${task.output.toUpperCase()}**`];
    for (const o of outputs) {
      const saved = await saveVerified(ctx, {
        name: o.name,
        buffer: o.buffer,
        ext: o.ext,
        expectations: o.expectations,
        notes: o.notes,
      });
      lines.push(saved.line);
      if (!saved.ok) ctx.partial = true;
    }
    if (doc.warnings?.length) lines.push(...doc.warnings.map((w) => `_⚠️ ${w}_`));
    parts.push(lines.join('\n\n'));
  }
  const conversionMarkdown = parts.join('\n\n---\n\n');

  // Compound requests like "convert this md file to pdf then explain about this":
  // emit the converted download first, then stream the explanation/summary right below it.
  if (task.followUp && targets.length && ctx.chat) {
    let full = `${conversionMarkdown}\n\n---\n\n`;
    ctx.emit?.(full);
    const streamed = (t) => {
      full += t;
      ctx.emit?.(t);
    };
    try {
      for (const [i, doc] of targets.entries()) {
        if (targets.length > 1) streamed(`${i ? '\n\n' : ''}## ${doc.name}\n\n`);
        ctx.status?.(`${task.followUp === 'explain' ? 'Explaining' : 'Summarizing'} ${doc.name}`);
        await explainDocument({
          doc,
          mode: task.followUp,
          sectionWise: task.sectionWise,
          language: task.language,
          request: ctx.message,
          chat: ctx.chat,
          extractChat: ctx.extractChat,
          emit: streamed,
          status: ctx.status,
          signal: ctx.signal,
        });
      }
    } catch (error) {
      if (ctx.signal?.aborted) throw error;
      streamed(
        '\n\n_The local model is unavailable to explain the file, so only the converted download is shown._',
      );
    }
    return {
      markdown: full,
      streamed: true,
      sources: targets.map((d) => ({ file: d.name, where: 'whole document' })),
    };
  }

  return { markdown: conversionMarkdown };
}

/** Report from attached table data (or text docs → summary report). */
/**
 * The requested part of each document (skills, projects, a section), point by point, copied and
 * verified word by word against the file (focused.js); saved as a file when a format was asked for.
 * Falls back to the summary when nothing verifiable is found.
 */
async function doFocused(task, docs, ctx) {
  const targets = docsFor(task, docs).slice(0, 5);
  if (!ctx.completeJSON || !targets.length)
    return doExplain({ ...task, action: 'summarize' }, docs, ctx);
  const parts = [];
  for (const doc of targets) {
    ctx.status?.(`Copying from ${doc.name}`);
    const copy = await focusedCopy({
      doc,
      request: ctx.message,
      completeJSON: ctx.completeJSON,
      signal: ctx.signal,
    });
    if (copy) parts.push({ doc, copy });
  }
  if (!parts.length) return doExplain({ ...task, action: 'summarize' }, docs, ctx);
  const title = parts.length === 1 ? parts[0].copy.title : 'Extract';
  const sections = parts.flatMap(({ doc, copy }) =>
    parts.length === 1
      ? copy.sections
      : copy.sections.map((s) => ({ ...s, heading: `${doc.name}${s.heading ? ` — ${s.heading}` : ''}` })),
  );
  const dropped = parts.reduce((n, p) => n + p.copy.dropped, 0);
  const points = sections.reduce((n, s) => n + s.items.length, 0);
  const notes = [
    parts.some((p) => p.copy.fallback)
      ? `${plural(points, 'line')} copied as they appear in ${parts.map((p) => p.doc.name).join(', ')} (the local model could not list them completely).`
      : `${plural(points, 'point')} copied from ${parts.map((p) => p.doc.name).join(', ')}; every point was checked against the file.`,
    ...(dropped
      ? [`${plural(dropped, 'line')} the model wrote that ${dropped === 1 ? 'is' : 'are'} not in the file ${dropped === 1 ? 'was' : 'were'} left out.`]
      : []),
  ];
  let markdown = focusedMarkdown({ title, sections });
  const format = { xlsx: 'docx', csv: 'docx', json: 'docx' }[task.output] || task.output;
  if (['docx', 'pdf', 'md', 'txt', 'html', 'pptx'].includes(format)) {
    const r = await renderDocument(
      format,
      { title, blocks: focusedBlocks({ title, sections }), header: title },
      ctx.pdfOptions,
    );
    const out = await saveVerified(ctx, {
      name: withExtension(title, format),
      buffer: r.buffer,
      ext: format,
      notes: [...r.notes, ...notes],
      expectations: { contains: [sections[0].items[0].slice(0, 30)] },
    });
    markdown += `\n\n${out.line}`;
  } else markdown += `\n\n_${notes.join(' ')}_`;
  return {
    markdown,
    sources: parts.map(({ doc }) => ({ file: doc.name, where: 'whole document' })),
  };
}

async function doGenerate(task, docs, ctx) {
  const targets = docsFor(task, docs);
  const output = task.output || 'docx';
  const pdfOpts = { ...(ctx.pdfOptions || {}), signal: ctx.signal };
  if (!targets.length) {
    // Fast deterministic creation for explicit new Excel/CSV column lists (no LLM needed).
    if (task.sheetSpec?.columns?.length) {
      const sheetName = task.sheetSpec.title.slice(0, 31) || 'Sheet1';
      if (output === 'csv') {
        const csvLine = task.sheetSpec.columns
          .map((c) => (/[",\r\n]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c))
          .join(',');
        const buf = Buffer.concat([Buffer.from('\uFEFF'), Buffer.from(`${csvLine}\r\n`, 'utf8')]);
        const out = await saveVerified(ctx, {
          name: withExtension(task.sheetSpec.title, 'csv'),
          buffer: buf,
          ext: 'csv',
          notes: ['Created a new CSV file with your requested columns.'],
        });
        return {
          markdown: `**${task.sheetSpec.title}** — CSV created with columns: ${task.sheetSpec.columns.join(', ')}.\n\n${out.line}`,
        };
      }
      const sheets = [{ name: sheetName, columns: task.sheetSpec.columns, rows: [] }];
      const { buffer } = await writeXlsx({ sheets });
      const out = await saveVerified(ctx, {
        name: withExtension(task.sheetSpec.title, 'xlsx'),
        buffer,
        ext: 'xlsx',
        expectations: { sheets: [{ rows: 0, columns: task.sheetSpec.columns }] },
        notes: ['Created a new Excel workbook with your requested columns.'],
      });
      return {
        markdown: `**${task.sheetSpec.title}** — Excel workbook created with columns: ${task.sheetSpec.columns.join(', ')}.\n\n${out.line}`,
      };
    }
    if (!ctx.completeJSON && !ctx.chat)
      throw new DocIntelError(
        'MODEL_UNAVAILABLE',
        'Writing a new document needs the local model (Ollama) to be running.',
        { status: 503 },
      );
    ctx.status?.('Drafting the document with the local model');
    let spec = null;
    if (ctx.completeJSON) {
      try {
        spec = await draftDocumentSpec({
          request: ctx.message,
          output,
          language: task.language,
          completeJSON: ctx.completeJSON,
          signal: ctx.signal,
          userNames: ctx.userNames,
        });
      } catch (error) {
        if (ctx.signal?.aborted) throw error;
        // Fall through to fast Markdown prose fallback below when strict JSON fails or times out.
        spec = null;
      }
    }
    if (!spec && ctx.chat && output !== 'xlsx' && output !== 'csv') {
      ctx.status?.('Formatting the document content');
      try {
        const langNote = task.language === 'ta' ? ' Write the entire document in Tamil.' : '';
        const draftMd = await ctx.chat([
          {
            role: 'system',
            content:
              'Write a clean, publication-ready document in Markdown for the user request. Start directly with a `# Title`, then 3–5 clear `##` sections with concise paragraphs, bullet points, and a table when helpful. NEVER include personal greetings (Hi/Hello/Hey), the user\'s name, conversational openers ("Sure!", "Let me explain"), closing chat offers ("Would you like me to...", "Let me know if..."), emojis, citation tags, or chat instructions like "save as PDF".' +
              langNote,
          },
          { role: 'user', content: ctx.message },
        ]);
        const heading = draftMd.match(/^\s*#{1,3}\s+(.+)$/m)?.[1];
        const fallbackTitle =
          stripDecorativeEmojis(plainText(heading || 'Document')).slice(0, 80) || 'Document';
        const fallbackBlocks = stripDuplicateTitleHeading(
          parseRichBlocks(draftMd, { stripChatUi: true, userNames: ctx.userNames }),
          fallbackTitle,
        );
        if (fallbackBlocks.length) {
          spec = {
            title: fallbackTitle,
            blocks: ensureDiagramBlock(fallbackTitle, fallbackBlocks, ctx.message),
          };
        }
      } catch (error) {
        if (ctx.signal?.aborted) throw error;
      }
    }
    if (!spec)
      throw new DocIntelError(
        'DRAFT_FAILED',
        'The local model did not return a usable document outline. Try describing the document in more detail.',
        { status: 422 },
      );
    if (spec.sheets) {
      const sheets = spec.sheets.map((s) => ({ name: s.name, columns: s.columns, rows: [] }));
      const { buffer } = await writeXlsx({ sheets });
      const out = await saveVerified(ctx, {
        name: withExtension(spec.title, 'xlsx'),
        buffer,
        ext: 'xlsx',
        expectations: { sheets: sheets.map((s) => ({ rows: 0, columns: s.columns })) },
        notes: [
          'This is an empty template: no data rows were invented. Fill it in or attach your data and ask again for a report.',
        ],
      });
      return {
        markdown: `**${spec.title}** — Excel template with ${spec.sheets.map((s) => `"${s.name}" (${s.columns.join(', ')})`).join('; ')}.\n\n${out.line}`,
      };
    }
    const ext = output === 'xlsx' ? 'docx' : output;
    ctx.status?.(`Creating the ${ext.toUpperCase()} file`);
    const r = await renderDocument(
      ext,
      { title: spec.title, blocks: spec.blocks, header: spec.title },
      pdfOpts,
    );
    ctx.status?.('Checking the generated file');
    const out = await saveVerified(ctx, {
      name: withExtension(spec.title, ext),
      buffer: r.buffer,
      ext,
      notes: [
        ...r.notes,
        'Written by the local model from your request; check names, dates and figures before sending.',
      ],
      expectations: { contains: [spec.title.slice(0, 40)] },
    });
    const preview = spec.blocks
      .slice(0, 6)
      .map((b) =>
        b.type === 'heading'
          ? `**${b.text}**`
          : b.type === 'bullets' || b.type === 'numbered'
            ? (b.items || [])
                .slice(0, 4)
                .map((i, idx) => (b.type === 'numbered' ? `${idx + 1}. ${i}` : `- ${i}`))
                .join('\n')
            : b.type === 'table'
              ? `_(table: ${(b.columns || []).join(', ')})_`
              : b.type === 'diagram'
                ? `_(diagram: ${b.title || b.kind} — ${(b.nodes || []).map((n) => n.label).join(' → ')})_`
                : b.type === 'kv'
                  ? (b.pairs || []).slice(0, 4).map((p) => `- **${p.key}:** ${p.value}`).join('\n')
                  : b.type === 'divider'
                    ? '---'
                    : String(b.text || '').slice(0, 300),
      )
      .filter(Boolean)
      .join('\n\n');
    return {
      markdown: `**${spec.title}**\n\n${preview}${spec.blocks.length > 6 ? '\n\n_…_' : ''}\n\n${out.line}`,
    };
  }
  const tabular = targets.filter(
    (d) => d.tables?.length && ['spreadsheet', 'json'].includes(d.kind),
  );
  if (!tabular.length)
    return doExplain(
      { ...task, action: 'summarize', output: output === 'xlsx' ? 'docx' : output },
      docs,
      ctx,
    );
  const doc = tabular[0];
  const blocks = [];
  const sheets = [];
  const summaryLines = [];
  for (const table of doc.tables.slice(0, 10)) {
    const types = columnTypes(table);
    const numeric = table.columns.filter((_, i) => types[i] === 'number');
    const stats = numeric.map((c) => {
      const s = aggregate(table, table.rows, { fn: 'SUM', column: c });
      const avg = aggregate(table, table.rows, { fn: 'AVERAGE', column: c });
      const mn = aggregate(table, table.rows, { fn: 'MIN', column: c });
      const mx = aggregate(table, table.rows, { fn: 'MAX', column: c });
      return [
        c,
        s.value,
        avg.value === null ? '' : Math.round(avg.value * 100) / 100,
        mn.value,
        mx.value,
        s.included,
        s.blanks.length,
        s.invalid.length + s.errors.length + s.uncalculated.length,
      ];
    });
    blocks.push({ type: 'heading', level: 1, text: table.name });
    blocks.push({
      type: 'paragraph',
      text: `${plural(table.rows.length, 'row')} and ${plural(table.columns.length, 'column')}.`,
    });
    summaryLines.push(
      `- **${table.name}**: ${plural(table.rows.length, 'row')}${
        numeric.length
          ? `; totals: ${stats
              .slice(0, 4)
              .map((s) => `${s[0]} ${fmtNum(s[1])}`)
              .join(', ')}`
          : ''
      }`,
    );
    if (stats.length)
      blocks.push({
        type: 'table',
        columns: ['Column', 'Total', 'Average', 'Min', 'Max', 'Numbers', 'Blank', 'Excluded'],
        rows: stats,
      });
    // breakdown by the first low-cardinality text column
    const cat = table.columns.findIndex(
      (c, i) =>
        types[i] === 'text' &&
        new Set(table.rows.map((r) => display(r.values[i]).toLowerCase())).size <= 25 &&
        new Set(table.rows.map((r) => display(r.values[i]))).size > 1,
    );
    if (cat >= 0 && numeric.length) {
      const g = groupRows(table, table.rows, {
        by: [table.columns[cat]],
        aggregates: [{ fn: 'SUM', column: numeric.at(-1) }],
      });
      blocks.push({
        type: 'heading',
        level: 2,
        text: `${numeric.at(-1)} by ${table.columns[cat]}`,
      });
      blocks.push({
        type: 'chart',
        title: `${numeric.at(-1)} by ${table.columns[cat]}`,
        labels: g.rows.map((r) => r.values[0]),
        values: g.rows.map((r) => r.values[1]),
        labelTitle: table.columns[cat],
        valueTitle: `SUM of ${numeric.at(-1)}`,
      });
      sheets.push({
        name: `By ${table.columns[cat]}`.slice(0, 31),
        columns: g.columns,
        rows: g.rows.map((r) => r.values),
        totals: [g.columns[1]],
      });
    }
    const dateCol = types.findIndex((t) => t === 'date');
    if (task.monthly && dateCol >= 0 && numeric.length) {
      const withMonth = {
        ...table,
        columns: [...table.columns, 'Month'],
        columnLetters: undefined,
        rows: table.rows.map((r) => ({
          ...r,
          values: [...r.values, monthKey(r.values[dateCol]) || '(no date)'],
        })),
      };
      const g = groupRows(withMonth, withMonth.rows, {
        by: ['Month'],
        aggregates: [{ fn: 'SUM', column: numeric.at(-1) }],
      });
      const rows = g.rows
        .map((r) => r.values)
        .sort((x, y) => String(x[0]).localeCompare(String(y[0])));
      blocks.push({
        type: 'heading',
        level: 2,
        text: `Monthly ${numeric.at(-1)} (${table.columns[dateCol]})`,
      });
      blocks.push({
        type: 'chart',
        title: `Monthly ${numeric.at(-1)}`,
        labels: rows.map((r) => r[0]),
        values: rows.map((r) => r[1]),
      });
      sheets.push({ name: 'Monthly', columns: g.columns, rows, totals: [g.columns[1]] });
    } else if (task.monthly)
      summaryLines.push(
        `- ⚠️ ${table.name}: no date column was found, so there is no monthly breakdown.`,
      );
    blocks.push({ type: 'heading', level: 2, text: 'Data' });
    blocks.push({
      type: 'table',
      columns: [...table.columns],
      rows: fullRows(table, table.rows.slice(0, 1000)),
    });
    if (table.rows.length > 1000)
      blocks.push({
        type: 'paragraph',
        italic: true,
        text: `First 1,000 of ${table.rows.length} rows shown.`,
      });
    sheets.unshift({
      name: table.name,
      columns: table.columns,
      rows: table.rows.map((r) => r.values),
      totals: numeric,
    });
    blocks.push({ type: 'pagebreak' });
  }
  if (blocks.at(-1)?.type === 'pagebreak') blocks.pop();
  const title = `${doc.name.replace(/\.[^.]+$/, '')} — ${task.monthly ? 'monthly ' : ''}report`;
  let out;
  if (output === 'xlsx') {
    const { buffer, totals } = await writeXlsx({ sheets });
    out = await saveVerified(ctx, {
      name: withExtension(title.replace(' — ', '-'), 'xlsx'),
      buffer,
      ext: 'xlsx',
      expectations: {
        sheets: sheets.map((s) => ({ rows: s.rows.length })),
        totals: totals.map((t) => ({ sheet: t.sheet, cell: t.cell, value: t.value })),
      },
      notes: [
        'Total rows use real SUM formulas with their computed values saved.',
        ...(blocks.some((b) => b.type === 'chart')
          ? ['Charts are in the PDF/Word report; the Excel file has the chart data.']
          : []),
      ],
    });
  } else {
    const r = await renderDocument(output, { title, blocks, header: doc.name }, ctx.pdfOptions);
    out = await saveVerified(ctx, {
      name: withExtension(title.replace(' — ', '-'), r.ext),
      buffer: r.buffer,
      ext: r.ext,
      notes: r.notes,
      expectations: {
        contains: [doc.tables[0].name.slice(0, 30)],
        ...(r.ext === 'docx' ? { tables: 1 } : {}),
      },
    });
  }
  return {
    markdown: `**${title}**\n\n${summaryLines.join('\n')}\n\n${out.line}`,
    sources: doc.tables.map((t) => sourceOf(doc, t, [])),
  };
}

async function doEdit(task, docs, ctx) {
  if (
    task.edit.kind === 'delete_rows' &&
    (task.edit.values || task.edit.ids || task.edit.rowRefs)
  ) {
    return doDeleteRows(task, docs, ctx);
  }
  const doc = docsFor(task, docs)[0];
  if (!doc) throw new DocIntelError('NOT_FOUND', 'The document to edit is not attached.');
  const baseTitle = doc.metadata?.title || doc.name.replace(/\.[^.]+$/, '');
  const baseFile = `${doc.name.replace(/\.[^.]+$/, '')}-edited`;
  const defaultOutExt =
    { '.pdf': 'pdf', '.docx': 'docx', '.doc': 'docx', '.md': 'md', '.txt': 'txt', '.html': 'html', '.pptx': 'pptx' }[
      doc.ext
    ] || 'pdf';

  if (task.edit.kind === 'replace') {
    const outExt = task.output || defaultOutExt;
    if (doc.ext === '.docx' && doc.original && outExt === 'docx') {
      const r = await editDocx(doc, task.edit);
      const name = withExtension(baseFile, 'docx');
      const saved = await saveVerified(ctx, {
        name,
        buffer: r.buffer,
        ext: 'docx',
        notes: r.notes,
        expectations: { contains: [task.edit.replace].filter((s) => s.length >= 3) },
      });
      return {
        markdown: `**Replaced ${plural(r.count, 'occurrence')}** of "${task.edit.find}" with "${task.edit.replace}"${task.edit.section ? ` in the "${task.edit.section}" section` : ''}.\n\n**Preview of the change**\n${r.preview.map((p) => `- ${p}`).join('\n')}\n\n${saved.line}`,
      };
    }
    const blocks = extractEditableBlocks(doc);
    const r = replaceInBlocks(blocks, task.edit);
    if (!r.count) {
      throw new DocIntelError(
        'NOT_FOUND_TEXT',
        `"${task.edit.find}" was not found${task.edit.section ? ` in the "${task.edit.section}" section` : ''} in "${doc.name}". Nothing was changed.`,
        { status: 404 },
      );
    }
    ctx.status?.(`Creating the edited ${outExt.toUpperCase()} file`);
    const rendered = await renderDocument(
      outExt,
      { title: baseTitle, blocks: r.blocks, header: baseTitle },
      ctx.pdfOptions,
    );
    const saved = await saveVerified(ctx, {
      name: withExtension(baseFile, rendered.ext),
      buffer: rendered.buffer,
      ext: rendered.ext,
      notes: [
        ...rendered.notes,
        'Saved as a new file; the original upload is unchanged.',
      ],
      expectations: { contains: [task.edit.replace].filter((s) => s.length >= 3) },
    });
    return {
      markdown: `**Replaced ${plural(r.count, 'occurrence')}** of "${task.edit.find}" with "${task.edit.replace}" in **${doc.name}**.\n\n**Preview of the change**\n${r.preview.map((p) => `- ${p}`).join('\n')}\n\n${saved.line}`,
    };
  }

  if (task.edit.kind === 'doc_edit') {
    const outExt = task.output || defaultOutExt;
    const referenceDocs = (task.referenceDocuments || [])
      .map((id) => docs.find((d) => d.id === id && !d.failed))
      .filter(Boolean);
    ctx.status?.(`Editing ${doc.name}`);
    const r = await editDocumentBlocks({
      doc,
      referenceDocs,
      instruction: task.edit.instruction,
      completeJSON: ctx.completeJSON,
      chat: ctx.chat,
      signal: ctx.signal,
    });
    ctx.status?.(`Creating the edited ${outExt.toUpperCase()} file`);
    const rendered = await renderDocument(
      outExt,
      { title: baseTitle, blocks: r.blocks, header: baseTitle },
      ctx.pdfOptions,
    );
    const sampleLine = r.blocks
      .map((b) => (typeof b.text === 'string' ? b.text : b.items?.[0] || ''))
      .map((s) => String(s).replace(/[*`]/g, '').trim())
      .find((s) => s.length >= 12 && /[a-z]/i.test(s));
    ctx.status?.('Checking the edited file');
    const saved = await saveVerified(ctx, {
      name: withExtension(baseFile, rendered.ext),
      buffer: rendered.buffer,
      ext: rendered.ext,
      notes: [...rendered.notes, ...r.notes],
      expectations: sampleLine ? { contains: [sampleLine.slice(0, 35)] } : {},
    });
    return {
      markdown: `**Edited ${doc.name}**${referenceDocs.length ? ` (using ${referenceDocs.map((d) => d.name).join(', ')})` : ''}\n\n**Changes made**\n${r.preview.map((p) => `- ${p}`).join('\n')}\n\n${saved.line}`,
    };
  }

  const table = doc.tables.find((t) => t.name === task.sheet) || doc.tables[0];
  ctx.status?.(`Editing ${doc.name}`);
  const r = await editSpreadsheet(doc, table?.name, task.edit, {
    completeJSON: ctx.completeJSON,
    signal: ctx.signal,
  });
  const name = withExtension(baseFile, 'xlsx');
  // Verify: re-open, formulas present with the expected saved results; optionally cross-check with LibreOffice.
  const verification = await verifyEditedWorkbook(r, ctx);
  const saved = verification.ok
    ? await saveVerified(ctx, {
        name,
        buffer: r.buffer,
        ext: 'xlsx',
        notes: [...r.notes, ...verification.notes],
      })
    : {
        ok: false,
        line: `⚠️ The edited workbook failed verification and was not offered: ${verification.notes.join(' ')}`,
      };
  return {
    markdown: `**Edit preview** (${r.sheet})\n${r.preview.map((p) => `- ${p}`).join('\n')}\n\n${saved.line}`,
  };
}

function rowsToDelete(table, spec) {
  try {
    if (spec.ids) {
      const r = idRange(table, { from: spec.ids.from, to: spec.ids.to, column: spec.column });
      return {
        rows: r.rows,
        by: `${r.requested.from} to ${r.requested.to} in column **${r.column}**`,
        missing: r.missing,
      };
    }
    if (spec.values) {
      const r = lookupValues(table, spec.values, { column: spec.column });
      const col = table.columns.indexOf(r.column);
      const shown = [...new Set(r.rows.map((x) => display(x.values[col]).trim()))];
      return {
        rows: r.rows,
        by: `**${r.column}** = ${(shown.length ? shown : r.requested.values).join(', ')}`,
        missing: r.missing,
      };
    }
    if (spec.rowRefs) {
      const want = new Set(spec.rowRefs);
      const rows = table.rows.filter((r) => want.has(r.ref));
      const have = new Set(rows.map((r) => r.ref));
      return {
        rows,
        by: `${rowLabel(table).toLowerCase()} ${compactList(spec.rowRefs)}`,
        missing: spec.rowRefs.filter((n) => !have.has(n)).map(String),
      };
    }
    const f = filterRows(table, table.rows, spec.conditions || []);
    return {
      rows: f.rows,
      by: f.conditions.map((c) => describeCondition(c)).join(' AND '),
      missing: [],
      skipped: f.skipped,
    };
  } catch (error) {
    if (['ID_COLUMN_NOT_FOUND', 'COLUMN_NOT_FOUND', 'BAD_ID'].includes(error.code))
      return { error };
    throw error;
  }
}

async function doDeleteRows(task, docs, ctx) {
  const spec = task.edit;
  const cands = tablesFor(task, docs).filter(({ doc }) => doc.kind === 'spreadsheet');
  if (!cands.length)
    throw new DocIntelError(
      'NO_TABLES',
      'Rows can be deleted only from an Excel or CSV sheet. Attach the spreadsheet and ask again.',
    );
  let pick = null;
  let empty = null;
  let lastError = null;
  for (const c of cands) {
    const m = rowsToDelete(c.table, spec);
    if (m.error) lastError = m.error;
    else if (m.rows.length) {
      pick = { ...c, m };
      break;
    } else empty ||= { ...c, m };
  }
  if (!pick) {
    if (!empty) throw lastError;
    const where = sourceOf(empty.doc, empty.table).where;
    throw new DocIntelError(
      'NOT_FOUND',
      `No row matches ${empty.m.by} in ${where} of ${empty.doc.name}. Nothing was deleted.`,
      { status: 404 },
    );
  }
  const { doc, table, m } = pick;
  if (m.rows.length === table.rows.length)
    throw new DocIntelError(
      'DELETE_ALL',
      `That would delete all ${plural(table.rows.length, 'data row')} (${m.by}). Nothing was deleted — name the rows to remove more precisely.`,
    );
  const gone = new Set(m.rows);
  const rowIndexes = [];
  table.rows.forEach((r, i) => gone.has(r) && rowIndexes.push(i));
  const deletedRows = table.rows.filter((r) => gone.has(r));
  const kept = table.rows
    .filter((r) => !gone.has(r))
    .map((r) => ({ values: r.values.map(display), formulas: r.formulas || {} }));
  const before = table.rows.length;
  const src = sourceOf(
    doc,
    table,
    deletedRows.map((r) => r.ref),
  );
  const deletedMd = rowsMarkdown(table, deletedRows);
  ctx.status?.('Writing the new workbook without those rows');
  const r = await editSpreadsheet(doc, table.name, { kind: 'delete_rows', rowIndexes });
  const check = await verifyDeletion(r, doc, table, kept);
  const label =
    spec.values?.length && spec.values.length <= 3
      ? spec.values.join('-')
      : spec.ids
        ? `${spec.ids.from}-${spec.ids.to}`
        : 'deleted-rows';
  const name = withExtension(
    `${doc.name.replace(/\.[^.]+$/, '')}-without-${label.replace(/[^\p{L}\p{N}_-]+/gu, '_')}`,
    'xlsx',
  );
  const saved = check.ok
    ? await saveVerified(ctx, { name, buffer: r.buffer, ext: 'xlsx', notes: r.notes })
    : {
        ok: false,
        line: `⚠️ The new workbook failed verification and was not offered: ${check.problem}`,
      };
  if (!saved.ok) ctx.partial = true;
  const after = before - deletedRows.length;
  const lines = [
    `**Deleted ${plural(deletedRows.length, 'row')}** (${m.by}) from ${src.where} of **${doc.name}**. A new Excel file was created; the original upload is unchanged.`,
    '',
    deletedMd,
    '',
    `- Data rows: ${before.toLocaleString('en-IN')} → ${after.toLocaleString('en-IN')}`,
    ...(m.missing.length
      ? [
          `- Not found (nothing to delete): ${m.missing.slice(0, 30).join(', ')}${m.missing.length > 30 ? `, … ${m.missing.length - 30} more` : ''}`,
        ]
      : []),
    ...(m.skipped?.length
      ? [`- ${plural(m.skipped.length, 'row')} could not be compared and were kept`]
      : []),
    ...(check.ok
      ? [
          `- Check: re-opened the new file — ${plural(check.table.rows.length, 'data row')}, the deleted rows are gone and every other row has the same values in the same order`,
        ]
      : []),
  ];
  if (check.ok) {
    const preview = check.table;
    lines.push(
      '',
      `**New sheet "${r.sheet}"** — ${plural(preview.rows.length, 'row')}`,
      '',
      rowsMarkdown(preview, preview.rows) +
        pageable(ctx, {
          title: `${r.sheet} (after delete)`,
          columns: [rowLabel(preview), ...preview.columns],
          rows: fullRows(preview, preview.rows),
          source: name,
        }),
    );
  }
  lines.push('', saved.line);
  return { markdown: lines.join('\n'), sources: [src] };
}

async function verifyDeletion(r, doc, table, kept) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chanakya-deletecheck-'));
  try {
    const file = path.join(dir, 'edited.xlsx');
    await fs.writeFile(file, r.buffer);
    const parsed = await parseDocument(file, withExtension(doc.name, 'xlsx'));
    const tables = parsed.tables || [];
    const next =
      tables.find((t) => t.name === table.name) ||
      tables.find((t) => t.source?.sheet === r.sheet) ||
      null;
    if (!next) return { ok: false, problem: `sheet "${r.sheet}" could not be read back.` };
    if (next.rows.length !== kept.length)
      return {
        ok: false,
        problem: `expected ${kept.length} data rows, found ${next.rows.length}.`,
      };
    for (const [i, want] of kept.entries()) {
      const got = next.rows[i].values.map(display);
      const j = want.values.findIndex((v, k) => !want.formulas[k] && v !== (got[k] ?? ''));
      if (j >= 0)
        return {
          ok: false,
          problem: `row ${next.rows[i].ref}, column "${table.columns[j]}" changed ("${want.values[j]}" → "${got[j] ?? ''}").`,
        };
    }
    return { ok: true, table: next };
  } finally {
    fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function verifyEditedWorkbook(r, ctx) {
  const notes = [];
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chanakya-editcheck-'));
  try {
    const file = path.join(dir, 'edited.xlsx');
    await fs.writeFile(file, r.buffer);
    const ExcelJS = (await import('exceljs')).default;
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(file);
    const ws = wb.getWorksheet(r.sheet) || wb.worksheets[0];
    const bad = r.formulas.filter((f) => {
      const cell = ws.getCell(f.cell);
      const v = cell.value;
      const valueOk =
        f.value === null
          ? true
          : typeof f.value === 'string'
            ? String(cell.result ?? '') === f.value
            : Math.abs(Number(cell.result) - f.value) < 1e-9;
      return !(v && typeof v === 'object' && 'formula' in v && `=${v.formula}` === f.formula && valueOk);
    });
    if (bad.length)
      return {
        ok: false,
        notes: [`${bad.length} formula cell(s) did not round-trip (e.g. ${bad[0].cell}).`],
      };
    if (!r.formulas.length) {
      notes.push(`Re-opened cleanly with ExcelJS (${ws.rowCount} row(s), ${ws.columnCount} column(s)).`);
      return { ok: true, notes };
    }
    notes.push(
      `Re-opened: ${r.formulas.length} formula cell(s) present with the expected saved values.`,
    );
    const soffice = ctx.soffice === undefined ? findSoffice() : ctx.soffice;
    if (soffice && formulasAreSafe(r.formulas.map((f) => f.formula))) {
      try {
        const recalc = await sofficeConvert(file, '.xlsx', 'recalc', {
          soffice,
          signal: ctx.signal,
        });
        const out = path.join(dir, 'recalc.xlsx');
        await fs.writeFile(out, recalc);
        const wb2 = new ExcelJS.Workbook();
        await wb2.xlsx.readFile(out);
        const ws2 = wb2.getWorksheet(r.sheet) || wb2.worksheets[0];
        const mismatch = r.formulas
          .filter((f) => f.value !== null)
          .filter((f) => {
            const cell = ws2.getCell(f.cell);
            const res = cell.value && typeof cell.value === 'object' ? cell.result : cell.value;
            return !(Math.abs(Number(res) - f.value) <= Math.max(1e-6, Math.abs(f.value) * 1e-9));
          });
        if (mismatch.length)
          return {
            ok: false,
            notes: [
              `LibreOffice recalculation disagrees in ${mismatch.length} cell(s) (e.g. ${mismatch[0].cell}).`,
            ],
          };
        notes.push('LibreOffice recalculated every formula and got the same values.');
      } catch (error) {
        notes.push(`LibreOffice cross-check skipped (${error.message}).`);
      }
    }
    return { ok: true, notes };
  } finally {
    fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

const ACTIONS = {
  range: doRange,
  row_range: doRowRange,
  lookup: doLookup,
  aggregate: doAggregate,
  filter: doFilter,
  group: doGroup,
  duplicates: doDuplicates,
  search: doSearch,
  inspect: doInspect,
  pages: doPages,
  summarize: doExplain,
  explain: doExplain,
  compare: doCompare,
  convert: doConvert,
  generate: doGenerate,
  focused: doFocused,
  edit: doEdit,
  export: doExport,
  analyze: doAnalyze,
  validate: doValidate,
  merge: doMerge,
  split: doSplit,
  project: doProject,
};

/**
 * Execute a routed task. Returns { action, status, markdown, sources, streamed? }.
 * status: ok | partial | clarify | error. Errors from DocIntelError become
 * user-facing messages; anything else is rethrown.
 */
export async function executeTask(task, docs, ctx) {
  if (task.action === 'clarify') {
    const markdown = `${task.question}${
      task.options?.length
        ? `\n\n${task.options
            .slice(0, 12)
            .map((o) => `- ${o}`)
            .join('\n')}`
        : ''
    }`;
    return { action: 'clarify', status: 'clarify', markdown };
  }
  if (task.action === 'failed') {
    const failed = docs.filter((d) => d.failed);
    return {
      action: 'failed',
      status: 'error',
      markdown: failed.map((d) => `⚠️ **${d.name}**: ${d.failed.message}`).join('\n\n'),
    };
  }
  const fn = ACTIONS[task.action];
  if (!fn)
    return {
      action: task.action,
      status: 'error',
      markdown: `The action "${task.action}" is not supported.`,
    };
  const local = { ...ctx, partial: false };
  try {
    const r = await fn(task, docs, local);
    const warnings = [...new Set(docsFor(task, docs).flatMap((d) => d.warnings || []))].filter(
      (w) => !r.suppress?.test(w),
    );
    let markdown = stripReferenceTags(r.markdown);
    if (warnings.length && !['inspect', 'convert'].includes(task.action))
      markdown += `\n\n${warnings.map((w) => `_⚠️ ${w}_`).join('\n\n')}`;
    return {
      action: task.action,
      intent: task.intent || ACTION_INTENT[task.action] || 'QA',
      status: r.clarify ? 'clarify' : local.partial || r.partial ? 'partial' : 'ok',
      markdown,
      sources: r.sources || [],
      streamed: !!r.streamed,
      warnings,
    };
  } catch (error) {
    if (error instanceof DocIntelError)
      return {
        action: task.action,
        status:
          error.code === 'AMBIGUOUS_COLUMN' || error.code === 'COLUMN_REQUIRED'
            ? 'clarify'
            : 'error',
        markdown: `${error.code === 'AMBIGUOUS_COLUMN' || error.code === 'COLUMN_REQUIRED' ? '' : '⚠️ '}${error.message}`,
        code: error.code,
      };
    throw error;
  }
}

/**
 * Chat entry point. Returns null when the message is not a document task
 * (the caller then falls through to the file agent / document Q&A), else the
 * full assistant message content.
 */
export async function runDocumentIntelligence({
  message,
  userId,
  documentIds = [],
  emit,
  status,
  signal,
  deps,
  previousAnswer,
  previousRequest,
  substantiveResponses = [],
  userNames = [],
  conversationId = null,
}) {
  const responses = Array.isArray(substantiveResponses) ? substantiveResponses : [];
  const effectivePreviousAnswer =
    previousAnswer || (responses.length ? responses.at(-1)?.content : undefined);
  const commonCtx = {
    message,
    userId,
    emit,
    status,
    signal,
    deps,
    userNames,
    conversationId,
  };
  // "Generate PDF" right after an answer exports that answer. With attached files, a plain
  // "convert to PDF" still converts the file itself.
  const exportTask =
    effectivePreviousAnswer || responses.length ? routeAnswerExport(message) : null;
  const answerHasTable =
    /^\s*\|.*\|\s*$/m.test(effectivePreviousAnswer || '') ||
    /#chanakya-docintel=/.test(effectivePreviousAnswer || '');
  if (
    exportTask &&
    (exportTask.compareBest ||
      Number.isInteger(exportTask.responseIndex) ||
      !documentIds.length ||
      exportTask.referential ||
      (!exportTask.convertVerb && answerHasTable))
  )
    return runTask(
      { ...exportTask, answer: effectivePreviousAnswer, responses },
      [],
      commonCtx,
    );
  const docs = documentIds.length
    ? await deps.loadDocuments(userId, documentIds, { signal, status })
    : [];
  if (documentIds.length && !docs.length) return null;
  let task = routeTask(message, docs);
  // A follow-up stays on the sheet the previous answer used instead of asking "which sheet?".
  const previousSheet = String(effectivePreviousAnswer || '').match(/_Source: [^\n]*› sheet "([^"]+)"/)?.[1];
  if (task?.action === 'clarify' && previousSheet && !/\bsheet\b/i.test(message)) {
    const retry = routeTask(`${message} in sheet "${previousSheet}"`, docs);
    if (retry && retry.action !== 'clarify') task = retry;
  }
  if (!task) {
    if (!docs.length) return null;
    // "give to pdf" after an answer, with nothing in the files to convert: that answer as a file.
    if (exportTask)
      return runTask({ ...exportTask, answer: effectivePreviousAnswer, responses }, [], commonCtx);
    // "how claude code works, give to pdf" while unrelated files are attached: a new document on that
    // topic, written without them.
    const topic = String(message).replace(EXPORT_FILLER, ' ').replace(/[\s.,!?:;'"()-]+/g, '');
    const fresh =
      topic && !REFERS_TO_FILES.test(message) && !pickNamed(message, docs)
        ? newFileRequest(message)
        : null;
    return fresh ? runTask({ ...fresh, intent: 'GENERATE_DOCUMENT' }, [], commonCtx) : null;
  }
  // "Create a PDF with all the skills from resume.pdf", "add the projects point by point": copy
  // that part of a text document (checked against it) instead of summarising the whole file.
  if (['generate', 'summarize', 'explain'].includes(task.action) && wantsFocusedCopy(message)) {
    const textDocs = docsFor(task, docs).filter(
      (d) => !(d.tables?.length && ['spreadsheet', 'json'].includes(d.kind)),
    );
    if (textDocs.length)
      task = {
        ...task,
        action: 'focused',
        intent: 'EXTRACT_DATA',
        documents: textDocs.map((d) => d.id),
        output: task.output || wantedFormat(message),
      };
  }
  task.intent ||= ACTION_INTENT[task.action] || 'QA';
  const carried = followUpRange(task, message, previousRequest, effectivePreviousAnswer);
  if (carried) task = { ...task, ids: carried };
  return runTask(task, docs, commonCtx);
}

/**
 * The ID range of the previous turn when this aggregate continues it: the previous answer
 * was exactly that range, and this request names no range, condition or "all rows" scope.
 */
function followUpRange(task, message, previousRequest, previousAnswer) {
  if (task.action !== 'aggregate' || task.fn === 'COUNTROWS' || task.ids) return null;
  if (task.conditions?.length || parseIdRange(message)) return null;
  if (/\b(?:all|whole|entire|overall|every|full|complete)\b/i.test(message)) return null;
  const ids = previousRequest && parseIdRange(previousRequest);
  if (!ids) return null;
  const escaped = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`\\*\\*${escaped(ids.from)} to ${escaped(ids.to)}\\*\\* \\(inclusive\\)`).test(
    previousAnswer || '',
  )
    ? ids
    : null;
}

async function runTask(
  task,
  docs,
  { message, userId, emit, status, signal, deps, userNames = [], conversationId = null },
) {
  status?.(statusText(task));
  let streamed = '';
  const ctx = {
    userId,
    message,
    signal,
    status,
    userNames,
    conversationId,
    emit: (t) => {
      streamed += t;
      emit(t);
    },
    chat: deps.chat,
    extractChat: deps.extractChat,
    completeJSON: deps.completeJSON,
    outputs: deps.outputs,
    results: deps.results,
    soffice: deps.soffice,
    pdfOptions: deps.pdfOptions || signal ? { ...(deps.pdfOptions || {}), ...(signal ? { signal } : {}) } : undefined,
  };
  const result = await executeTask(task, docs, ctx);
  if (result.streamed) {
    if (!streamed) emit(result.markdown);
    return { task, result, content: streamed || result.markdown };
  }
  emit(result.markdown);
  return { task, result, content: result.markdown };
}

function statusText(task) {
  return (
    {
      range: 'Retrieving the ID range from the file',
      row_range: 'Retrieving the requested row range',
      lookup: 'Looking up the IDs',
      aggregate: 'Calculating from every row',
      filter: 'Filtering rows',
      group: 'Grouping and totalling',
      duplicates: 'Checking for duplicates',
      search: 'Searching the documents',
      inspect: 'Reading the file structure',
      pages: 'Extracting pages',
      summarize: 'Summarizing',
      explain: 'Explaining',
      compare: 'Comparing the documents',
      convert: 'Converting',
      generate: 'Creating the document',
      focused: 'Copying the requested part of the document',
      edit: 'Editing a copy of the file',
      export: 'Creating the file from the previous answer',
      analyze: 'Analysing every row of the data',
      validate: 'Checking the data quality',
      merge: 'Merging the files',
      split: 'Splitting the table',
      project: 'Scanning the folder (read-only)',
    }[task.action] || 'Working on the documents'
  );
}
