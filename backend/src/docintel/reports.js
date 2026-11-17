import { formatNumber, isIdLike } from './analysis.js';
import { display } from './values.js';

/**
 * Report specifications built from computed results (analysis, comparison, merge,
 * project scan). They contain only calculated numbers; generateDocument() turns a
 * spec into PDF / Word / Excel / PowerPoint / CSV / JSON and verifies it.
 */

const ID_LIKE = { test: isIdLike };
const base = (name) => String(name || '').replace(/\.[^.]+$/, '');

function tableLabel(a, many) {
  return many && a.file ? `${base(a.file)} - ${a.table}` : a.table;
}

/**
 * Data analysis of one or more tables → spec.
 * @param {ReturnType<import('./analysis.js').analyzeCollection>} collection
 * @param {{ title?: string, sourceFiles: string[], tablesByLabel: Map<string, {columns, rows}>, insights?: string[] }} opts
 */
export function analysisSpec(collection, { title, sourceFiles = [], tablesByLabel, insights = [], dataRows = true } = {}) {
  const many = collection.analyses.length > 1;
  const sections = [];
  const tables = [];
  const charts = [];
  const metrics = [];
  const facts = [];
  for (const a of collection.analyses.slice(0, 12)) {
    const label = tableLabel(a, many);
    const dataName = `${label}`.slice(0, 80);
    facts.push(...a.facts.map((f) => (many ? `${label}: ${f}` : f)));
    // Full data as its own sheet (Excel) with totals for numeric columns.
    const raw = tablesByLabel?.get(label);
    const numericCols = a.profiles.filter((p) => p.numeric && !ID_LIKE.test(p.name)).map((p) => p.name);
    if (raw && dataRows)
      tables.push({ name: dataName, columns: raw.columns, rows: raw.rows.map((r) => r.values), totals: numericCols, appendix: true });
    for (const p of a.profiles.filter((x) => x.numeric && !ID_LIKE.test(x.name)).slice(0, 4)) {
      metrics.push({ label: `${many ? `${label}: ` : ''}Total ${p.name}`, value: p.numeric.sum, formula: raw && dataRows ? { fn: 'SUM', table: dataName, column: p.name } : undefined });
      if (p.name === a.measure)
        metrics.push({ label: `${many ? `${label}: ` : ''}Average ${p.name}`, value: p.numeric.mean, formula: raw && dataRows ? { fn: 'AVERAGE', table: dataName, column: p.name } : undefined });
    }
    if (!many) metrics.unshift({ label: 'Rows', value: a.rows });
    sections.push({
      heading: many ? label : 'Overview',
      text: a.facts.join('\n\n'),
      stats: [
        { label: 'Rows', value: a.rows },
        { label: 'Columns', value: a.columns },
        { label: 'Cells filled', value: `${a.completeness}%` },
        { label: 'Exact duplicate rows', value: a.duplicates.duplicateRows },
        { label: 'Data-quality errors', value: a.validation.errors },
        { label: 'Data-quality warnings', value: a.validation.warnings },
      ],
    });
    const profileName = `Columns - ${label}`.slice(0, 80);
    tables.push({
      name: profileName,
      columns: ['Column', 'Type', 'Filled', 'Missing %', 'Distinct', 'Sum', 'Average', 'Min', 'Max'],
      rows: a.profiles.map((p) => [
        p.name,
        p.type,
        p.filled,
        p.missingPct,
        p.distinct,
        p.numeric ? p.numeric.sum : p.date ? '' : '',
        p.numeric ? p.numeric.mean : '',
        p.numeric ? p.numeric.min : p.date ? p.date.first : '',
        p.numeric ? p.numeric.max : p.date ? p.date.last : '',
      ]),
    });
    sections.push({ heading: `Column statistics${many ? ` — ${label}` : ''}`, level: 2, table: profileName });
    if (a.breakdown?.rows.length) {
      const bName = `By ${a.breakdown.category} - ${label}`.slice(0, 80);
      tables.push({
        name: bName,
        columns: [a.breakdown.category, 'Rows', 'Rows %', ...(a.breakdown.measure ? [`Sum of ${a.breakdown.measure}`, 'Share %', `Average ${a.breakdown.measure}`] : [])],
        rows: a.breakdown.rows.map((r) => [r.label, r.count, r.countPct, ...(a.breakdown.measure ? [r.sum, r.sumPct, r.average] : [])]),
        totals: a.breakdown.measure ? ['Rows', `Sum of ${a.breakdown.measure}`] : ['Rows'],
      });
      sections.push({ heading: `${a.breakdown.measure || 'Rows'} by ${a.breakdown.category}${many ? ` — ${label}` : ''}`, level: 2, table: bName });
    }
    for (const c of a.charts.slice(0, 4)) {
      charts.push(c);
      sections.push({ heading: c.title, level: 2, chart: charts.length - 1 });
    }
    const issues = a.validation.issues.slice(0, 10);
    sections.push({
      heading: `Data quality${many ? ` — ${label}` : ''}`,
      level: 2,
      bullets: issues.length
        ? issues.map((i) => `${i.severity.toUpperCase()}: ${i.message}${i.rows.length ? ` (rows ${i.rows.slice(0, 8).join(', ')}${i.count > 8 ? ', …' : ''})` : ''}`)
        : ['No data-quality problems were found by the checks (missing values, non-numeric cells, invalid dates, duplicates, outliers).'],
    });
  }
  if (many) {
    sections.unshift({
      heading: 'Files analysed',
      text: `${collection.totals.files} file(s), ${collection.totals.tables} table(s), ${collection.totals.rows.toLocaleString('en-IN')} rows in total.`,
      table: 'Overview',
    });
    tables.unshift({
      name: 'Overview',
      columns: ['File', 'Table', 'Rows', 'Columns', 'Cells filled %', 'Errors', 'Warnings'],
      rows: collection.analyses.map((a) => [a.file || '', a.table, a.rows, a.columns, a.completeness, a.validation.errors, a.validation.warnings]),
      totals: ['Rows'],
    });
    if (collection.sharedColumns.length) {
      tables.push({
        name: 'Shared columns',
        columns: ['Column', 'Found in', 'Combined sum'],
        rows: collection.sharedColumns.map((s) => [s.column, s.tables.join('; '), s.combinedSum ?? '']),
      });
      sections.push({ heading: 'Across the files', text: 'Columns that appear in more than one file, with the combined total where the column is numeric everywhere.', table: 'Shared columns' });
      for (const s of collection.sharedColumns.filter((x) => x.combinedSum !== null && !ID_LIKE.test(x.column)).slice(0, 4))
        facts.push(`Combined ${s.column} across ${s.tables.length} tables: ${formatNumber(s.combinedSum)}.`);
    }
  }
  if (insights.length)
    sections.push({ heading: 'Insights', text: '_Written by the local model from the calculated figures above; every number was checked against them._', bullets: insights });
  return {
    type: 'report',
    title: title || (many ? 'Consolidated data analysis' : `${base(collection.analyses[0]?.file || collection.analyses[0]?.table)} — analysis`),
    subtitle: `Source: ${sourceFiles.join(', ')}`.slice(0, 300),
    sections,
    tables,
    charts,
    metrics: metrics.slice(0, 24),
    sourceFiles,
    analysis: { facts },
  };
}

/** Comparison result → spec (summary, cell changes, added / removed keys, section and schema differences). */
export function comparisonSpec(c, { title } = {}) {
  const sections = [];
  const tables = [];
  const summary = [];
  for (const t of c.tables) {
    summary.push([`${t.tableA}${t.tableA !== t.tableB ? ` ↔ ${t.tableB}` : ''}`, t.rowsA, t.rowsB, t.counts.added, t.counts.removed, t.counts.changed, t.columnsAdded.join(', '), t.columnsRemoved.join(', ')]);
    if (t.mode === 'key' && t.changes.length) {
      const name = `Changes - ${t.tableA}`.slice(0, 80);
      tables.push({ name, columns: [t.key, 'Column', 'Before', 'After', 'Row (old)', 'Row (new)'], rows: t.changes.map((x) => [x.key, x.column, x.before, x.after, x.rowA, x.rowB]) });
      sections.push({ heading: `Changed cells — ${t.tableA}`, level: 2, table: name });
    }
    const addedKeys = t.mode === 'key' ? t.added : t.addedRows;
    const removedKeys = t.mode === 'key' ? t.removed : t.removedRows;
    if (addedKeys?.length || removedKeys?.length) {
      const name = `Added and removed - ${t.tableA}`.slice(0, 80);
      const n = Math.max(addedKeys?.length || 0, removedKeys?.length || 0);
      tables.push({ name, columns: [`Added (${t.mode === 'key' ? t.key : 'row'})`, `Removed (${t.mode === 'key' ? t.key : 'row'})`], rows: Array.from({ length: n }, (_, i) => [display(addedKeys?.[i] ?? ''), display(removedKeys?.[i] ?? '')]) });
      sections.push({ heading: `Added and removed rows — ${t.tableA}`, level: 2, table: name });
    }
  }
  if (summary.length) {
    tables.unshift({ name: 'Summary', columns: ['Table', 'Rows (old)', 'Rows (new)', 'Rows added', 'Rows removed', 'Cells changed', 'Columns added', 'Columns removed'], rows: summary });
    sections.unshift({ heading: 'Summary', text: `${c.a} compared with ${c.b}.`, table: 'Summary' });
  }
  if (c.sections && (c.sections.counts.added || c.sections.counts.removed || c.sections.counts.changed))
    sections.push({
      heading: 'Section differences',
      bullets: [
        ...c.sections.added.map((s) => `Added section: ${s}`),
        ...c.sections.removed.map((s) => `Removed section: ${s}`),
        ...c.sections.changed.map((s) => `Changed section: ${s.section} (${s.similarity}% similar)`),
      ].slice(0, 60),
    });
  if (c.text && !c.text.identical) {
    const name = 'Text differences';
    tables.push({
      name,
      columns: ['Change', 'Where (old)', 'Old text', 'Where (new)', 'New text'],
      rows: [
        ...c.text.changed.map((x) => ['changed', x.before.where, x.before.text, x.after.where, x.after.text]),
        ...c.text.added.map((x) => ['added', '', '', x.where, x.text]),
        ...c.text.removed.map((x) => ['removed', x.where, x.text, '', '']),
      ],
    });
    sections.push({ heading: 'Text differences', text: `${c.text.counts.changed} changed, ${c.text.counts.added} added, ${c.text.counts.removed} removed; ${c.text.same} unchanged.`, table: name });
  }
  if (c.schema)
    sections.push({
      heading: 'JSON schema check',
      text: c.schema.compatible ? 'The new file keeps every field and type of the old one.' : 'The structure changed in a way that can break readers of the old format.',
      bullets: [
        ...c.schema.added.map((p) => `Field added: ${p}`),
        ...c.schema.removed.map((p) => `Field removed: ${p}`),
        ...c.schema.changed.map((x) => `Type changed: ${x.path} (${x.before} → ${x.after})`),
      ].slice(0, 80),
    });
  if (!sections.length) sections.push({ heading: 'Result', text: 'No differences were found.' });
  return { type: 'report', title: title || `Comparison — ${c.a} vs ${c.b}`, sections, tables, charts: [], metrics: [], sourceFiles: [c.a, c.b], analysis: {} };
}

/** Merge result → spec: the merged table plus what came from where. */
export function mergeSpec(merged, { title, sourceFiles = [] } = {}) {
  const r = merged.report;
  const numeric = merged.columns.filter((c, i) => c !== 'Source' && merged.rows.length && merged.rows.every((row) => row[i] === null || row[i] === '' || typeof row[i] === 'number'));
  const sections = [
    {
      heading: 'How the files were merged',
      text:
        r.mode === 'join'
          ? `Joined on "${r.key}": every row of ${r.inputs[0].label} kept, with matching columns from the other file(s).`
          : 'Rows of every file stacked; columns matched by name. The Source column shows where each row came from.',
      bullets: [
        ...r.inputs.map((i) => `${i.label}: ${i.rows.toLocaleString('en-IN')} rows, ${i.columns} columns`),
        `Merged: ${r.outputRows.toLocaleString('en-IN')} rows, ${merged.columns.length} columns`,
        ...(r.schemaNotes || []),
        ...(r.unmatched || []).flatMap((u) => [
          `${u.baseRowsWithoutMatch} row(s) of ${r.inputs[0].label} have no match in ${u.label}`,
          `${u.rowsNotInBase} ${r.key} value(s) of ${u.label} are not in ${r.inputs[0].label}`,
        ]),
        ...((r.duplicateKeys || []).length ? [`Repeated ${r.key} values (first match used): ${r.duplicateKeys.slice(0, 10).join(', ')}`] : []),
      ],
    },
    { heading: 'Merged data', table: 'Merged', level: 2 },
  ];
  return {
    type: 'spreadsheet',
    title: title || 'Merged data',
    sections,
    tables: [{ name: 'Merged', columns: merged.columns, rows: merged.rows, totals: numeric.filter((c) => !ID_LIKE.test(c)) }],
    charts: [],
    metrics: [
      { label: 'Merged rows', value: r.outputRows },
      ...r.inputs.map((i) => ({ label: `Rows from ${i.label}`, value: i.rows })),
    ],
    sourceFiles,
    analysis: {},
  };
}
