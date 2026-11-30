import { config } from '../config.js';
import { DocIntelError } from './errors.js';
import { LIMITS } from './formats.js';
import { analyzeCollection, formatNumber, isIdLike, mergeDatasets, splitTable, validateTable } from './analysis.js';
import { analysisSpec, comparisonSpec, mergeSpec } from './reports.js';
import { generateDocument, narrateInsights } from './reportSpec.js';
import { assertReadableProjectRoot, projectSpec, scanFolderTree, summarizeScan } from './project.js';
import { audit } from './audit.js';
import { display } from './values.js';

/**
 * Document Intelligence actions for the file-intelligence intents: ANALYZE (one or many
 * files, optionally as a report), VALIDATE, MERGE, SPLIT and folder/project analysis.
 * Each returns { markdown, sources, partial? } like the other agent actions; files are
 * produced through generateDocument() (plan → render → verify → replan → save).
 */

const md = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
const table = (columns, rows, limit = 25) =>
  [`| ${columns.map(md).join(' | ')} |`, `| ${columns.map(() => '---').join(' | ')} |`, ...rows.slice(0, limit).map((r) => `| ${r.map((v) => md(typeof v === 'number' ? formatNumber(v) : display(v))).join(' | ')} |`)].join('\n');
const base = (n) => String(n || '').replace(/\.[^.]+$/, '');

function docsFor(task, docs) {
  const ids = task.documents?.length ? task.documents : docs.map((d) => d.id);
  return docs.filter((d) => ids.includes(d.id) && !d.failed);
}

function sourcesOf(docs) {
  return docs.flatMap((d) => (d.tables?.length ? d.tables.slice(0, 10).map((t) => ({ file: d.name, where: t.source?.kind === 'sheet' ? `sheet "${t.source.sheet}"` : `"${t.name}"`, rows: '' })) : [{ file: d.name, where: 'whole document' }]));
}

/** Writes the spec as a file (if asked) and returns the markdown line plus status flags. */
async function fileFor(spec, task, ctx, action) {
  if (!task.output) return { line: '', partial: false };
  const r = await generateDocument(spec, task.output, { ...ctx, action });
  if (r.success) return { line: `\n\n${r.line}`, partial: !!r.substituted, result: r };
  return {
    line: `\n\n⚠️ The ${String(task.output).toUpperCase()} file was not created (${r.stage}: ${r.message})${r.recoverable ? ' — try another format such as Word or Excel.' : ''}`,
    partial: true,
    result: r,
  };
}

/** Short deterministic description of a text document for consolidated reports. */
function documentSection(doc) {
  const words = String(doc.text || '').split(/\s+/).filter(Boolean).length;
  const headings = (doc.sections || []).map((s) => s.title).filter((t) => t && t !== 'Introduction').slice(0, 12);
  const first = String(doc.text || '')
    .replace(/--- Page \d+ ---/g, ' ')
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 30)
    .slice(0, 3);
  return {
    heading: `Document: ${doc.name}`,
    text: [`${doc.pages ? `${doc.pages.length} page(s), ` : ''}${words.toLocaleString('en-IN')} words.`, ...(first.length ? [`Opening lines: ${first.join(' ')}`] : [])].join('\n\n'),
    bullets: headings.length ? headings.map((h) => `Section: ${h}`) : [],
  };
}

export async function doAnalyze(task, docs, ctx) {
  const targets = docsFor(task, docs);
  const entries = [];
  const tablesByLabel = new Map();
  const tableDocs = targets.filter((d) => d.tables?.length);
  const many = tableDocs.reduce((n, d) => n + Math.min(10, d.tables.length), 0) > 1;
  for (const d of tableDocs)
    for (const t of d.tables.slice(0, 10)) {
      entries.push({ table: t, file: d.name });
      tablesByLabel.set(many ? `${base(d.name)} - ${t.name}` : t.name, t);
    }
  const textDocs = targets.filter((d) => !d.tables?.length && d.text);
  if (!entries.length) throw new DocIntelError('NO_TABLES', 'There is no table data in these files to analyse. Ask for a summary instead.');
  ctx.status?.(`Analysing ${entries.length} table(s), ${entries.reduce((n, e) => n + e.table.rows.length, 0).toLocaleString('en-IN')} rows`);
  const collection = analyzeCollection(entries);
  let insights = [];
  if (ctx.chat) {
    ctx.status?.('Explaining the results');
    insights = await narrateInsights({ facts: collection.analyses.flatMap((a) => a.facts).slice(0, 40), chat: ctx.chat, signal: ctx.signal, language: task.language, max: 3 });
  }
  const sourceFiles = targets.map((d) => d.name);
  const spec = analysisSpec(collection, { sourceFiles, tablesByLabel, insights, title: task.consolidated || many ? `Consolidated report — ${sourceFiles.length} file(s)` : undefined });
  for (const d of textDocs) spec.sections.push(documentSection(d));
  const file = await fileFor(spec, task, ctx, 'analyze');
  const markdown = task.output
    ? fileReadyReply(spec, collection, task, file, textDocs.length)
    : analysisReply(collection, many, insights);
  return { markdown, sources: sourcesOf(targets), partial: file.partial };
}

const plural = (n, word) => `${Number(n).toLocaleString('en-IN')} ${word}${n === 1 ? '' : 's'}`;
const FORMAT_NAME = { pdf: 'PDF report', docx: 'Word report', xlsx: 'Excel summary', pptx: 'PowerPoint deck', csv: 'CSV file', json: 'JSON file', md: 'Markdown file', txt: 'text file', html: 'web page' };

/** One table at a glance: size, key figures, the main breakdown and data quality in plain words. */
function tableSummary(a, many) {
  const dates = a.profiles.filter((p) => p.date).map((p) => `${p.name} ${p.date.first} → ${p.date.last}`);
  const out = [
    `**${many ? `${a.file} › ` : ''}${a.table}**`,
    '',
    [`${plural(a.rows, 'row')}`, plural(a.columns, 'column'), `${a.completeness}% filled`, ...dates].join(' · '),
  ];
  const numeric = a.profiles.filter((p) => p.numeric && !isIdLike(p.name));
  if (numeric.length)
    out.push('', table(['Measure', 'Total', 'Average', 'Min', 'Max'], numeric.map((p) => [p.name, p.numeric.sum, p.numeric.mean, p.numeric.min, p.numeric.max]), 8));
  if (a.breakdown?.rows.length) {
    const b = a.breakdown;
    out.push('', `**${b.measure ? `${b.measure} by ${b.category}` : `Rows by ${b.category}`}**`, '', table([b.category, b.measure ? b.measure : 'Rows', 'Share %'], b.rows.map((r) => [r.label, b.measure ? r.sum : r.count, b.measure ? r.sumPct : r.countPct]), 8));
    if (b.rows.length > 8) out.push(`_Top 8 of ${b.rows.length} — the full list is in the report._`);
  }
  const issues = a.validation.issues.filter((i) => i.severity !== 'info');
  if (!issues.length) out.push('', '**Data quality:** ✅ no problems found');
  else
    out.push(
      '',
      `**Data quality:** ⚠️ ${plural(issues.length, 'thing')} to check`,
      ...issues
        .slice(0, 4)
        .map(
          (i) =>
            `- ${i.message.replace(/\.$/, '')}${i.rows.length && i.rows.length <= 5 ? ` — row${i.rows.length > 1 ? 's' : ''} ${i.rows.join(', ')}` : ''}`,
        ),
      ...(issues.length > 4 ? [`- …${issues.length - 4} more in the report`] : []),
    );
  return out.join('\n');
}

function analysisReply(collection, many, insights) {
  const parts = collection.analyses.slice(0, 6).map((a) => tableSummary(a, many));
  if (collection.analyses.length > 6) parts.push(`_…and ${collection.analyses.length - 6} more table(s) in the report._`);
  const shared = collection.sharedColumns.filter((s) => s.combinedSum !== null && !isIdLike(s.column));
  if (many && shared.length)
    parts.push(`**Across the files**\n${shared.slice(0, 5).map((s) => `- ${s.column}: ${formatNumber(s.combinedSum)} combined (${s.tables.length} tables)`).join('\n')}`);
  if (insights.length) parts.push(`**In short**\n${insights.map((i) => `- ${i}`).join('\n')}`);
  parts.push('_Every figure is calculated from all rows. Want it as a file? Say "make a PDF / Word / Excel / PowerPoint report"._');
  return parts.join('\n\n');
}

/** When a file was asked for: what was made, two headline figures, the download. */
function fileReadyReply(spec, collection, task, file, textDocs) {
  const kind = FORMAT_NAME[file.result?.format || task.output] || 'File';
  const rows = collection.analyses.reduce((n, a) => n + a.rows, 0);
  const head = file.result?.success
    ? `**${kind} ready** — ${spec.sourceFiles.length > 1 ? `${spec.sourceFiles.length} files` : spec.sourceFiles[0]}, ${plural(rows, 'row')}${textDocs ? ` + ${plural(textDocs, 'document')}` : ''}`
    : `**${kind} not created**`;
  const highlights = [];
  for (const a of collection.analyses.slice(0, 3)) {
    const m = a.profiles.find((p) => p.name === a.measure);
    if (m) highlights.push(`${collection.analyses.length > 1 ? `${a.table}: ` : ''}${m.name} total ${formatNumber(m.numeric.sum)}`);
    if (a.breakdown?.measure && a.breakdown.rows[0]) highlights.push(`Largest ${a.breakdown.category}: ${a.breakdown.rows[0].label} (${a.breakdown.rows[0].sumPct}%)`);
  }
  return [head, highlights.length ? highlights.slice(0, 4).map((h) => `- ${h}`).join('\n') : '', file.line.trim()].filter(Boolean).join('\n\n');
}

export async function doValidate(task, docs, ctx) {
  const targets = docsFor(task, docs);
  const lines = [];
  const issueRows = [];
  let errors = 0;
  for (const d of targets)
    for (const t of (d.tables || []).slice(0, 10)) {
      const v = validateTable(t);
      errors += v.errors;
      lines.push(`**${d.name} › ${t.name}** — ${v.valid ? '✅ no errors' : `❌ ${v.errors} error(s)`}, ${v.warnings} warning(s), ${t.rows.length.toLocaleString('en-IN')} rows checked`);
      for (const i of v.issues.slice(0, 12)) {
        lines.push(`- ${i.severity.toUpperCase()} · ${i.message}${i.rows.length ? ` Rows: ${i.rows.slice(0, 10).join(', ')}${i.count > 10 ? ', …' : ''}` : ''}`);
        issueRows.push([d.name, t.name, i.severity, i.rule, i.column || '', i.count, i.rows.join(', '), i.message]);
      }
      lines.push('');
    }
  if (!issueRows.length && !lines.length) throw new DocIntelError('NO_TABLES', 'There is no table data to validate.');
  const spec = {
    type: 'report',
    title: `Data validation — ${targets.map((d) => base(d.name)).join(', ')}`.slice(0, 180),
    sections: [
      { heading: 'Result', text: errors ? `${errors} error(s) need attention before the data is used.` : 'No errors were found. Warnings are listed for review.' },
      ...(issueRows.length ? [{ heading: 'Issues', table: 'Issues' }] : []),
    ],
    tables: issueRows.length ? [{ name: 'Issues', columns: ['File', 'Table', 'Severity', 'Rule', 'Column', 'Count', 'Rows', 'Message'], rows: issueRows }] : [],
    charts: [],
    metrics: [{ label: 'Errors', value: errors }, { label: 'Issues', value: issueRows.length }],
    sourceFiles: targets.map((d) => d.name),
    analysis: {},
  };
  const file = await fileFor(spec, task, ctx, 'validate');
  return { markdown: `${lines.join('\n').trim()}\n\n_Checks: missing values, non-numeric cells in number columns, invalid dates and e-mails, negative amounts, outliers, duplicate rows and duplicate IDs. Nothing in the file was changed._${file.line}`, sources: sourcesOf(targets), partial: file.partial };
}

export async function doMerge(task, docs, ctx) {
  const targets = docsFor(task, docs).filter((d) => d.tables?.length);
  if (targets.length < 2) throw new DocIntelError('NEED_TWO', 'Attach at least two files with tables to merge.');
  const inputs = targets.map((d) => ({ label: d.name, table: d.tables[0] }));
  let merged;
  try {
    merged = mergeDatasets(inputs, { mode: task.mode, key: task.key });
  } catch (error) {
    if (error instanceof DocIntelError && error.code === 'COLUMN_REQUIRED') return { markdown: error.message, clarify: true };
    throw error;
  }
  const r = merged.report;
  const lines = [
    `**Merged ${inputs.length} files** — ${r.mode === 'join' ? `joined on **${r.key}**` : 'rows stacked, columns matched by name'}: ${r.outputRows.toLocaleString('en-IN')} rows × ${merged.columns.length} columns.`,
    ...r.inputs.map((i) => `- ${i.label}: ${i.rows.toLocaleString('en-IN')} rows`),
    ...(r.schemaNotes || []).map((n) => `- ℹ️ ${n}`),
    ...(r.unmatched || []).map((u) => `- ${u.baseRowsWithoutMatch} row(s) without a match in ${u.label}; ${u.rowsNotInBase} ${r.key} value(s) only in ${u.label}`),
    '',
    table(merged.columns, merged.rows, 10),
    merged.rows.length > 10 ? `\n_First 10 of ${merged.rows.length.toLocaleString('en-IN')} rows shown._` : '',
  ];
  const spec = mergeSpec(merged, { title: `Merged — ${targets.map((d) => base(d.name)).join(' + ')}`.slice(0, 180), sourceFiles: targets.map((d) => d.name) });
  const file = await fileFor(spec, { ...task, output: task.output || 'xlsx' }, ctx, 'merge');
  audit({ userId: ctx.userId, action: 'merge', mode: r.mode, inputs: r.inputs, outputRows: r.outputRows });
  return { markdown: `${lines.join('\n').trim()}${file.line}`, sources: sourcesOf(targets), partial: file.partial };
}

export async function doSplit(task, docs, ctx) {
  const doc = docsFor(task, docs)[0];
  const t = doc?.tables?.[0];
  if (!t) throw new DocIntelError('NO_TABLES', 'There is no table to split.');
  if (!task.column)
    return { markdown: `Split by which column? Columns: ${t.columns.join(', ')}.`, clarify: true };
  const s = splitTable(t, task.column);
  const spec = {
    type: 'spreadsheet',
    title: `${base(doc.name)} split by ${s.column}`,
    sections: [{ heading: 'Parts', table: 'Parts' }],
    tables: [
      { name: 'Parts', columns: [s.column, 'Rows'], rows: s.parts.map((p) => [p.value, p.rows.length]), totals: ['Rows'] },
      ...s.parts.map((p) => ({ name: String(p.value).slice(0, 80), columns: t.columns, rows: p.rows, appendix: true })),
    ],
    charts: [],
    metrics: [{ label: 'Parts', value: s.parts.length }, { label: 'Rows', value: t.rows.length }],
    sourceFiles: [doc.name],
    analysis: {},
  };
  const file = await fileFor(spec, { ...task, output: task.output || 'xlsx' }, ctx, 'split');
  return {
    markdown: `**${doc.name}** split by **${s.column}** into ${s.parts.length} part(s):\n\n${table([s.column, 'Rows'], s.parts.map((p) => [p.value, p.rows.length]), 40)}${file.line}`,
    sources: sourcesOf([doc]),
    partial: file.partial,
  };
}

export async function doProject(task, _docs, ctx) {
  const root = await assertReadableProjectRoot(task.path, { protectedRoots: [config.appDataPath] });
  ctx.status?.(`Scanning ${root}`);
  const scan = await scanFolderTree(root, { signal: ctx.signal, status: ctx.status });
  const s = summarizeScan(scan);
  audit({ userId: ctx.userId, action: 'project-scan', root, files: s.files, truncated: s.truncated });
  let insights = [];
  if (ctx.chat && task.output) {
    ctx.status?.('Writing observations');
    insights = await narrateInsights({ facts: projectSpec(s).analysis.facts, chat: ctx.chat, signal: ctx.signal, language: task.language });
  }
  const spec = projectSpec(s, { insights });
  const lines = [
    `**${spec.title}**`,
    ...spec.analysis.facts.map((f) => `- ${f}`),
    '',
    table(['Folder', 'Files', 'Size (KB)', 'Lines'], s.folders.map((f) => [f.name, f.files, Math.round(f.bytes / 1024), f.lines]), 15),
    '',
    ...(s.languages.length ? [table(['Language', 'Files', 'Lines'], s.languages.map((l) => [l.name, l.files, l.lines]), 10), ''] : []),
    ...(s.entryPoints.length ? ['**Entry points**', ...s.entryPoints.slice(0, 8).map((e) => `- ${e}`), ''] : []),
    ...(s.sensitive.length ? [`_🔒 ${s.sensitive.length} credential-like file(s) were not read._`] : []),
    `_Read-only scan: nothing in the folder was changed. Skipped: ${s.skippedDirs.map(([n]) => n).join(', ') || 'none'}._`,
  ];
  const file = await fileFor(spec, task, ctx, 'project');
  if (!task.output) lines.push('_Ask for "an architecture report as PowerPoint / PDF / Word" to get the full report with charts._');
  return { markdown: `${lines.join('\n')}${file.line}`, sources: [{ file: s.name, where: `${s.files} files` }], partial: file.partial };
}

/** Comparison as Excel / PowerPoint (the agent's own path keeps DOCX / PDF / text). */
export async function comparisonFile(c, task, ctx) {
  return fileFor(comparisonSpec(c), task, ctx, 'compare');
}

export { LIMITS };
