import { DocIntelError } from './errors.js';
import { columnTypes } from './parser.js';
import { histogramBins } from './charts.js';
import { display, exactSum, isBlank, isoDate, normKey, toDate, toNumber } from './values.js';

/**
 * DataAnalysisEngine: every number in an analysis is computed here, from every
 * row, by code. The local model may later explain these results but never
 * produces or changes a figure. All functions are pure and work on parsed
 * tables ({ name, columns, rows: [{ ref, values }] }).
 */

const round = (n, d = 2) =>
  n === null || n === undefined || !Number.isFinite(n) ? null : Math.round(n * 10 ** d) / 10 ** d;
const pct = (part, whole) => (whole ? round((part / whole) * 100, 1) : 0);
// Identifier columns: "ID", "Order ID", "order_id", "Emp No", and camel case "OrderID" / "EmpId"
// (case-sensitive there, so "Paid" is not an ID).
const ID_WORD = /(?:^|[\s_\-./#])(?:id|code|no|num|number|sku|ref|key|invoice)(?:$|[\s_\-./#])/i;
const ID_CAMEL = /[a-z](?:ID|Id)$/;
export const isIdLike = (name) => ID_WORD.test(String(name)) || ID_CAMEL.test(String(name));
const ID_LIKE = { test: isIdLike };
const MONEY_LIKE =
  /\b(?:amount|price|cost|total|sales?|revenue|salary|value|qty|quantity|stock|units?|profit|fee|balance)\b/i;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const EMAIL_COLUMN = /\be-?mail\b/i;

function median(sorted) {
  if (!sorted.length) return null;
  const m = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[m] : (sorted[m - 1] + sorted[m]) / 2;
}

function quantile(sorted, q) {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/** Statistics for one column. `type` comes from columnTypes(). */
export function profileColumn(table, index, type) {
  const name = table.columns[index];
  const total = table.rows.length;
  let missing = 0;
  const counts = new Map();
  const nums = [];
  const invalid = [];
  const dates = [];
  const badDates = [];
  for (const r of table.rows) {
    const v = r.values[index];
    if (isBlank(v)) {
      missing++;
      continue;
    }
    const key = display(v).trim();
    counts.set(key, (counts.get(key) || 0) + 1);
    if (type === 'number' || type === 'mixed') {
      const n = toNumber(v);
      if (n === null) invalid.push(r.ref);
      else nums.push(n);
    } else if (type === 'date') {
      const t = toDate(v instanceof Date ? v : display(v));
      if (t === null) badDates.push(r.ref);
      else dates.push(t);
    }
  }
  const filled = total - missing;
  const out = {
    name,
    type,
    count: total,
    filled,
    missing,
    missingPct: pct(missing, total),
    distinct: counts.size,
    unique: counts.size === filled && filled > 0,
  };
  if (nums.length && (type === 'number' || (type === 'mixed' && nums.length >= filled * 0.5))) {
    const sorted = [...nums].sort((a, b) => a - b);
    const sum = exactSum(nums);
    const mean = sum / nums.length;
    const variance = nums.reduce((s, x) => s + (x - mean) ** 2, 0) / nums.length;
    const q1 = quantile(sorted, 0.25);
    const q3 = quantile(sorted, 0.75);
    const iqr = q3 - q1;
    const outliers = iqr
      ? table.rows
          .filter((r) => {
            const n = toNumber(r.values[index]);
            return n !== null && (n < q1 - 3 * iqr || n > q3 + 3 * iqr);
          })
          .map((r) => r.ref)
      : [];
    out.numeric = {
      numbers: nums.length,
      sum,
      mean: round(mean, 4),
      median: median(sorted),
      min: sorted[0],
      max: sorted.at(-1),
      std: round(Math.sqrt(variance), 4),
      q1: round(q1, 4),
      q3: round(q3, 4),
      negatives: nums.filter((n) => n < 0).length,
      zeros: nums.filter((n) => n === 0).length,
      invalid,
      outliers,
    };
  }
  if (type === 'date' && dates.length) {
    const sorted = [...dates].sort((a, b) => a - b);
    const months = new Map();
    for (const t of dates) {
      const m = isoDate(t).slice(0, 7);
      months.set(m, (months.get(m) || 0) + 1);
    }
    out.date = {
      dates: dates.length,
      first: isoDate(sorted[0]),
      last: isoDate(sorted.at(-1)),
      spanDays: Math.round((sorted.at(-1) - sorted[0]) / 86_400_000),
      months: [...months.entries()].sort((a, b) => a[0].localeCompare(b[0])),
      invalid: badDates,
    };
  }
  if (type === 'text' || type === 'boolean' || type === 'mixed') {
    out.top = [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 10)
      .map(([value, count]) => ({ value, count, pct: pct(count, filled) }));
    // A category repeats: few distinct values overall and well below one per row.
    out.category =
      counts.size > 1 &&
      counts.size <= Math.max(25, Math.min(60, filled * 0.2)) &&
      counts.size <= Math.max(2, filled * 0.6);
    if (EMAIL_COLUMN.test(name))
      out.invalidEmails = table.rows
        .filter((r) => !isBlank(r.values[index]) && !EMAIL.test(display(r.values[index]).trim()))
        .map((r) => r.ref);
  }
  return out;
}

/** Duplicate rows (identical in every column) and duplicate values in ID-like columns. */
export function duplicateReport(table, profiles) {
  const seen = new Map();
  const dupRows = [];
  for (const r of table.rows) {
    const key = JSON.stringify(r.values.map((v) => display(v).trim().toLowerCase()));
    if (seen.has(key)) dupRows.push({ ref: r.ref, firstRef: seen.get(key) });
    else seen.set(key, r.ref);
  }
  const keyColumns = [];
  for (const [i, p] of profiles.entries()) {
    if (!ID_LIKE.test(p.name) || p.unique || p.filled < 2) continue;
    const map = new Map();
    for (const r of table.rows) {
      const k = display(r.values[i]).trim().toLowerCase();
      if (!k) continue;
      if (!map.has(k)) map.set(k, []);
      map.get(k).push(r.ref);
    }
    const groups = [...map.entries()].filter(([, refs]) => refs.length > 1);
    if (groups.length)
      keyColumns.push({
        column: p.name,
        values: groups.length,
        groups: groups
          .slice(0, 20)
          .map(([, refs]) => ({ value: display(table.rows.find((r) => r.ref === refs[0]).values[i]), refs })),
      });
  }
  return { duplicateRows: dupRows.length, rows: dupRows.slice(0, 50), keyColumns };
}

/**
 * Data-quality rules. Each issue: { severity: 'error'|'warning'|'info', rule, column?, count, rows, message }.
 * Nothing is fixed silently; every rule reports the affected row references.
 */
export function validateTable(table, profiles = null, duplicates = null) {
  const types = columnTypes(table);
  const prof = profiles || table.columns.map((_, i) => profileColumn(table, i, types[i]));
  const dups = duplicates || duplicateReport(table, prof);
  const issues = [];
  const add = (severity, rule, column, rows, message) =>
    issues.push({ severity, rule, column, count: rows.length, rows: rows.slice(0, 30), message });
  for (const [i, p] of prof.entries()) {
    if (p.missing && p.missing < p.count) {
      const rows = table.rows.filter((r) => isBlank(r.values[i])).map((r) => r.ref);
      add(
        ID_LIKE.test(p.name) ? 'error' : 'warning',
        'missing_values',
        p.name,
        rows,
        `${p.missing} of ${p.count} rows (${p.missingPct}%) have no ${p.name}.`,
      );
    }
    if (p.numeric?.invalid.length)
      add(
        'error',
        'not_a_number',
        p.name,
        p.numeric.invalid,
        `${p.numeric.invalid.length} ${p.name} cell(s) are not numbers and are excluded from calculations.`,
      );
    if (p.numeric?.negatives && MONEY_LIKE.test(p.name))
      add(
        'warning',
        'negative_value',
        p.name,
        table.rows.filter((r) => (toNumber(r.values[i]) ?? 0) < 0).map((r) => r.ref),
        `${p.numeric.negatives} negative ${p.name} value(s).`,
      );
    if (p.numeric?.outliers.length)
      add(
        'info',
        'outlier',
        p.name,
        p.numeric.outliers,
        `${p.numeric.outliers.length} ${p.name} value(s) lie far outside the usual range (beyond 3× the interquartile range).`,
      );
    if (p.date?.invalid.length)
      add('error', 'invalid_date', p.name, p.date.invalid, `${p.date.invalid.length} ${p.name} cell(s) are not valid dates.`);
    if (p.invalidEmails?.length)
      add('warning', 'invalid_email', p.name, p.invalidEmails, `${p.invalidEmails.length} ${p.name} value(s) are not valid e-mail addresses.`);
  }
  if (dups.duplicateRows)
    add('warning', 'duplicate_rows', null, dups.rows.map((d) => d.ref), `${dups.duplicateRows} row(s) repeat an earlier row exactly.`);
  for (const k of dups.keyColumns)
    add(
      'error',
      'duplicate_key',
      k.column,
      k.groups.flatMap((g) => g.refs),
      `${k.values} ${k.column} value(s) appear more than once (e.g. ${k.groups
        .slice(0, 3)
        .map((g) => g.value)
        .join(', ')}).`,
    );
  const order = { error: 0, warning: 1, info: 2 };
  issues.sort((a, b) => order[a.severity] - order[b.severity]);
  return {
    valid: !issues.some((i) => i.severity === 'error'),
    errors: issues.filter((i) => i.severity === 'error').length,
    warnings: issues.filter((i) => i.severity === 'warning').length,
    issues,
  };
}

/** Count, sum, share (%) and average of a numeric column per category. */
export function categoryBreakdown(table, categoryIndex, valueIndex = null) {
  const groups = new Map();
  for (const r of table.rows) {
    const label = display(r.values[categoryIndex]).trim() || '(blank)';
    if (!groups.has(label)) groups.set(label, { label, count: 0, nums: [] });
    const g = groups.get(label);
    g.count++;
    if (valueIndex !== null) {
      const n = toNumber(r.values[valueIndex]);
      if (n !== null) g.nums.push(n);
    }
  }
  const total = table.rows.length;
  const rows = [...groups.values()].map((g) => {
    const sum = valueIndex === null ? null : exactSum(g.nums);
    return { label: g.label, count: g.count, countPct: pct(g.count, total), sum, average: g.nums.length ? round(sum / g.nums.length, 2) : null };
  });
  const grand = valueIndex === null ? null : exactSum(rows.map((r) => r.sum || 0));
  for (const r of rows) r.sumPct = grand ? pct(r.sum, grand) : null;
  rows.sort((a, b) => (valueIndex === null ? b.count - a.count : (b.sum ?? 0) - (a.sum ?? 0)));
  return {
    category: table.columns[categoryIndex],
    measure: valueIndex === null ? null : table.columns[valueIndex],
    total: grand,
    rows,
  };
}

/** Monthly totals of a numeric column by a date column. */
export function monthlySeries(table, dateIndex, valueIndex) {
  const months = new Map();
  for (const r of table.rows) {
    const v = r.values[dateIndex];
    const t = toDate(v instanceof Date ? v : display(v));
    if (t === null) continue;
    const m = isoDate(t).slice(0, 7);
    if (!months.has(m)) months.set(m, []);
    const n = toNumber(r.values[valueIndex]);
    if (n !== null) months.get(m).push(n);
  }
  return [...months.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([month, nums]) => ({ month, sum: exactSum(nums), count: nums.length }));
}

const pickMeasure = (profiles) => {
  const numeric = profiles.filter((p) => p.numeric && !ID_LIKE.test(p.name));
  return numeric.find((p) => MONEY_LIKE.test(p.name) && /total|amount|sales|revenue|value/i.test(p.name)) ||
    numeric.find((p) => MONEY_LIKE.test(p.name)) || numeric.at(-1) || null;
};

/** Charts worth drawing for a table, all from calculated values. */
export function suggestCharts(table, profiles) {
  const charts = [];
  const measure = pickMeasure(profiles);
  const mi = measure ? table.columns.indexOf(measure.name) : null;
  const category = profiles.find((p) => p.category && !ID_LIKE.test(p.name));
  if (category) {
    const ci = table.columns.indexOf(category.name);
    const b = categoryBreakdown(table, ci, mi);
    const rows = b.rows.slice(0, 15);
    charts.push({
      chartType: 'bar',
      title: measure ? `${measure.name} by ${category.name}` : `Rows by ${category.name}`,
      labels: rows.map((r) => r.label),
      series: [{ name: measure ? `Sum of ${measure.name}` : 'Rows', values: rows.map((r) => (measure ? r.sum : r.count)) }],
      xTitle: category.name,
      yTitle: measure ? `Sum of ${measure.name}` : 'Rows',
    });
    if (b.rows.length >= 2 && b.rows.length <= 8 && (!measure || b.rows.every((r) => (r.sum ?? 0) >= 0)))
      charts.push({
        chartType: 'pie',
        title: `Share of ${measure ? measure.name : 'rows'} by ${category.name}`,
        labels: b.rows.map((r) => r.label),
        series: [{ name: measure ? measure.name : 'Rows', values: b.rows.map((r) => (measure ? r.sum : r.count)) }],
      });
  }
  const date = profiles.find((p) => p.date && p.date.months.length >= 2);
  if (date && measure) {
    const series = monthlySeries(table, table.columns.indexOf(date.name), mi);
    if (series.length >= 2)
      charts.push({
        chartType: series.length > 12 ? 'area' : 'line',
        title: `Monthly ${measure.name}`,
        labels: series.map((s) => s.month),
        series: [{ name: measure.name, values: series.map((s) => s.sum) }],
        xTitle: 'Month',
        yTitle: measure.name,
      });
  }
  if (measure && measure.numeric.numbers >= 8) {
    const h = histogramBins(table.rows.map((r) => r.values[mi]));
    if (h && h.labels.length > 1)
      charts.push({
        chartType: 'histogram',
        title: `Distribution of ${measure.name}`,
        labels: h.labels,
        series: [{ name: 'Rows', values: h.counts }],
        xTitle: measure.name,
        yTitle: 'Rows',
      });
  }
  const numeric = profiles.filter((p) => p.numeric && !ID_LIKE.test(p.name));
  if (numeric.length >= 2 && table.rows.length >= 5) {
    const [x, y] = [numeric[0], numeric.find((p) => p !== numeric[0] && p === measure) || numeric[1]];
    const xi = table.columns.indexOf(x.name);
    const yi = table.columns.indexOf(y.name);
    const points = table.rows
      .map((r) => [toNumber(r.values[xi]), toNumber(r.values[yi])])
      .filter(([a, b]) => a !== null && b !== null);
    if (points.length >= 5)
      charts.push({ chartType: 'scatter', title: `${y.name} vs ${x.name}`, points, xTitle: x.name, yTitle: y.name });
  }
  return charts;
}

/** Full analysis of one table: profile, quality, breakdowns, charts and plain-language facts. */
export function analyzeTable(table, { file } = {}) {
  if (!table?.rows) throw new DocIntelError('NO_TABLES', 'There is no table to analyze.');
  const types = columnTypes(table);
  const profiles = table.columns.map((_, i) => profileColumn(table, i, types[i]));
  const duplicates = duplicateReport(table, profiles);
  const validation = validateTable(table, profiles, duplicates);
  const measure = pickMeasure(profiles);
  const category = profiles.find((p) => p.category && !ID_LIKE.test(p.name));
  const breakdown = category
    ? categoryBreakdown(table, table.columns.indexOf(category.name), measure ? table.columns.indexOf(measure.name) : null)
    : null;
  const missingCells = profiles.reduce((n, p) => n + p.missing, 0);
  const cells = table.rows.length * table.columns.length;
  const facts = [];
  facts.push(`${table.rows.length.toLocaleString('en-IN')} rows × ${table.columns.length} columns; ${pct(cells - missingCells, cells)}% of cells are filled.`);
  for (const p of profiles.filter((x) => x.numeric && !ID_LIKE.test(x.name)).slice(0, 6))
    facts.push(
      `${p.name}: total ${fmt(p.numeric.sum)}, average ${fmt(p.numeric.mean)}, min ${fmt(p.numeric.min)}, max ${fmt(p.numeric.max)} (${p.numeric.numbers} numeric cells${p.numeric.invalid.length ? `, ${p.numeric.invalid.length} non-numeric excluded` : ''}).`,
    );
  if (breakdown?.rows.length) {
    const top = breakdown.rows[0];
    facts.push(
      measure
        ? `Largest ${breakdown.category}: ${top.label} with ${fmt(top.sum)} ${measure.name} (${top.sumPct}% of ${fmt(breakdown.total)}).`
        : `Most common ${breakdown.category}: ${top.label} (${top.count} rows, ${top.countPct}%).`,
    );
  }
  for (const p of profiles.filter((x) => x.date))
    facts.push(`${p.name} runs from ${p.date.first} to ${p.date.last} (${p.date.months.length} month(s)).`);
  if (duplicates.duplicateRows) facts.push(`${duplicates.duplicateRows} exact duplicate row(s).`);
  return {
    file: file || null,
    table: table.name,
    rows: table.rows.length,
    columns: table.columns.length,
    columnNames: table.columns,
    types,
    profiles,
    missingCells,
    completeness: pct(cells - missingCells, cells),
    duplicates,
    validation,
    measure: measure?.name || null,
    category: category?.name || null,
    breakdown,
    charts: suggestCharts(table, profiles),
    facts,
  };
}

const fmt = (n) =>
  typeof n === 'number' ? n.toLocaleString('en-IN', { maximumFractionDigits: 2 }) : display(n);
export { fmt as formatNumber };

/**
 * Several files at once: each table analysed on its own, plus what they share
 * (columns present in more than one table, combined totals of shared numeric columns).
 */
export function analyzeCollection(entries) {
  const analyses = entries.map(({ table, file }) => analyzeTable(table, { file }));
  const byColumn = new Map();
  for (const a of analyses)
    for (const p of a.profiles) {
      const k = normKey(p.name);
      if (!byColumn.has(k)) byColumn.set(k, { name: p.name, tables: [], sums: [] });
      const e = byColumn.get(k);
      e.tables.push(`${a.file ? `${a.file} › ` : ''}${a.table}`);
      if (p.numeric) e.sums.push(p.numeric.sum);
    }
  const shared = [...byColumn.values()].filter((e) => e.tables.length > 1);
  return {
    analyses,
    totals: {
      files: new Set(analyses.map((a) => a.file)).size,
      tables: analyses.length,
      rows: analyses.reduce((n, a) => n + a.rows, 0),
    },
    sharedColumns: shared.map((e) => ({
      column: e.name,
      tables: e.tables,
      combinedSum: e.sums.length === e.tables.length && e.sums.length ? exactSum(e.sums) : null,
    })),
  };
}

// --------------------------------------------------------- merge / split

/** Best shared key column for a join: an ID-like column present in every table and unique in the first. */
export function joinKey(tables, wanted) {
  if (wanted) {
    const k = normKey(wanted);
    if (tables.every((t) => t.columns.some((c) => normKey(c) === k)))
      return tables[0].columns.find((c) => normKey(c) === k);
    return null;
  }
  const shared = tables[0].columns.filter((c) => tables.every((t) => t.columns.some((d) => normKey(d) === normKey(c))));
  return shared.find((c) => ID_LIKE.test(c)) || null;
}

/**
 * mode 'stack': rows of every table one after another, columns matched by name, plus a Source column.
 * mode 'join':  left join on `key` — each row of the first table gets the other tables' columns.
 * Returns { name, columns, rows: any[][], report } with counts for every input.
 */
export function mergeDatasets(inputs, { mode = 'stack', key } = {}) {
  if (inputs.length < 2) throw new DocIntelError('NEED_TWO', 'Attach at least two tables to merge.');
  if (mode === 'join') {
    const tables = inputs.map((i) => i.table);
    const k = joinKey(tables, key);
    if (!k)
      throw new DocIntelError(
        'COLUMN_REQUIRED',
        `Which column links the files? Shared columns: ${tables[0].columns
          .filter((c) => tables.every((t) => t.columns.some((d) => normKey(d) === normKey(c))))
          .join(', ') || 'none'}.`,
      );
    const [base, ...others] = inputs;
    const keyIn = (t) => t.columns.findIndex((c) => normKey(c) === normKey(k));
    const extra = others.map((o) => ({
      label: o.label,
      table: o.table,
      ki: keyIn(o.table),
      cols: o.table.columns.map((c, i) => ({ c, i })).filter(({ c }) => normKey(c) !== normKey(k)),
      map: new Map(),
    }));
    const duplicateKeys = [];
    for (const e of extra)
      for (const r of e.table.rows) {
        const kv = display(r.values[e.ki]).trim().toLowerCase();
        if (!kv) continue;
        if (e.map.has(kv)) duplicateKeys.push(`${e.label}: ${display(r.values[e.ki])}`);
        else e.map.set(kv, r);
      }
    const usedNames = new Set(base.table.columns.map(normKey));
    const columns = [...base.table.columns];
    for (const e of extra)
      for (const col of e.cols) {
        let name = col.c;
        if (usedNames.has(normKey(name))) name = `${col.c} (${e.label})`;
        usedNames.add(normKey(name));
        columns.push(name);
        col.out = name;
      }
    const bk = keyIn(base.table);
    const unmatched = extra.map(() => 0);
    const rows = base.table.rows.map((r) => {
      const kv = display(r.values[bk]).trim().toLowerCase();
      const out = [...r.values];
      extra.forEach((e, n) => {
        const m = e.map.get(kv);
        if (!m) unmatched[n]++;
        for (const col of e.cols) out.push(m ? m.values[col.i] : null);
      });
      return out;
    });
    const baseKeys = new Set(base.table.rows.map((r) => display(r.values[bk]).trim().toLowerCase()));
    return {
      name: 'Merged',
      columns,
      rows,
      report: {
        mode: 'join',
        key: k,
        inputs: inputs.map((i) => ({ label: i.label, rows: i.table.rows.length, columns: i.table.columns.length })),
        outputRows: rows.length,
        unmatched: extra.map((e, n) => ({ label: e.label, baseRowsWithoutMatch: unmatched[n], rowsNotInBase: [...e.map.keys()].filter((x) => !baseKeys.has(x)).length })),
        duplicateKeys: duplicateKeys.slice(0, 20),
      },
    };
  }
  const columns = [];
  const keys = [];
  for (const { table } of inputs)
    for (const c of table.columns)
      if (!keys.includes(normKey(c))) {
        keys.push(normKey(c));
        columns.push(c);
      }
  const rows = [];
  const schemaNotes = [];
  for (const { table, label } of inputs) {
    const map = table.columns.map((c) => keys.indexOf(normKey(c)));
    const missingCols = columns.filter((c) => !table.columns.some((d) => normKey(d) === normKey(c)));
    if (missingCols.length) schemaNotes.push(`${label} has no ${missingCols.join(', ')}; those cells are left blank.`);
    for (const r of table.rows) {
      const out = new Array(columns.length).fill(null);
      map.forEach((target, i) => (out[target] = r.values[i] ?? null));
      out.push(label);
      rows.push(out);
    }
  }
  return {
    name: 'Merged',
    columns: [...columns, 'Source'],
    rows,
    report: {
      mode: 'stack',
      inputs: inputs.map((i) => ({ label: i.label, rows: i.table.rows.length, columns: i.table.columns.length })),
      outputRows: rows.length,
      schemaNotes,
    },
  };
}

/** One part per distinct value of `column` (for "split by Region" → one sheet each). */
export function splitTable(table, column) {
  const i = table.columns.findIndex((c) => normKey(c) === normKey(column));
  if (i < 0)
    throw new DocIntelError('COLUMN_NOT_FOUND', `There is no column "${column}". Columns: ${table.columns.join(', ')}.`);
  const parts = new Map();
  for (const r of table.rows) {
    const k = display(r.values[i]).trim() || '(blank)';
    if (!parts.has(k)) parts.set(k, []);
    parts.get(k).push(r.values);
  }
  if (parts.size > 200)
    throw new DocIntelError('TOO_MANY_PARTS', `"${table.columns[i]}" has ${parts.size} different values — too many parts to split into.`);
  return { column: table.columns[i], parts: [...parts.entries()].map(([value, rows]) => ({ value, rows })) };
}
