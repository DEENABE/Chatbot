import path from 'node:path';
import { getTableRows, listTables } from '../docqa/structuredStore.js';
import { answerWithPlanner } from '../docqa/queryPlanner.js';
import { analyzeCollection, analyzeTable } from './analysis.js';
import { columnLetter, parseDocument } from './parser.js';
import { pyWorker as defaultPyWorker } from '../services/pyWorkerService.js';

function toNumber(v) {
  if (v && typeof v === 'object' && 'value' in v) return toNumber(v.value);
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (v === null || v === undefined || typeof v === 'boolean') return null;
  const cleaned = String(v)
    .trim()
    .replace(/^(?:INR|Rs\.?|₹|\$|USD|EUR)\s*/i, '')
    .replace(/,/g, '')
    .replace(/%$/, '')
    .trim();
  if (!cleaned || /^#/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function normalizeTable(table) {
  const columns = table.columns || table.headers || [];
  const rows = Array.isArray(table.rows)
    ? table.rows.map((r) => (Array.isArray(r?.values) ? r.values : Array.isArray(r) ? r : []))
    : [];
  return {
    id: table.id || null,
    name: table.name || table.sheet || 'Sheet1',
    columns,
    rows,
  };
}

function toDocIntelTable(normTable) {
  return {
    name: normTable.name,
    columns: normTable.columns,
    rows: normTable.rows.map((r, rIdx) => ({ ref: rIdx + 2, values: r })),
  };
}

function medianOf(sorted) {
  const n = sorted.length;
  if (!n) return 0;
  const mid = Math.floor(n / 2);
  return n % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Deterministic JS numeric outlier detector (Standard Z-score + MAD Modified Z-score)
 * across one structured table.
 */
export function detectNumericOutliers(table, { zThreshold = 2.2 } = {}) {
  const norm = normalizeTable(table);
  const anomalies = [];

  norm.columns.forEach((colName, cIdx) => {
    const pts = [];
    norm.rows.forEach((row, rIdx) => {
      const val = toNumber(row[cIdx]);
      if (val !== null) pts.push({ row: rIdx + 2, val });
    });
    if (pts.length < 5) return;
    const vals = pts.map((p) => p.val);
    const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
    const stdev = Math.sqrt(vals.reduce((a, b) => a + (b - mean) ** 2, 0) / vals.length);
    const sorted = [...vals].sort((a, b) => a - b);
    const median = medianOf(sorted);
    const mad = medianOf(vals.map((v) => Math.abs(v - median)).sort((a, b) => a - b));

    for (const p of pts) {
      const stdZ = stdev > 1e-12 ? (p.val - mean) / stdev : 0;
      const modZ = mad > 1e-12 ? (0.6745 * (p.val - median)) / mad : 0;
      const score = Math.abs(modZ) > Math.abs(stdZ) && mad > 1e-12 ? modZ : stdZ;
      if (Math.abs(stdZ) >= zThreshold || Math.abs(modZ) >= 3.5) {
        anomalies.push({
          sheet: norm.name,
          row: p.row,
          column: colName,
          cellRef: `${columnLetter(cIdx)}${p.row}`,
          value: p.val,
          mean: Number(mean.toFixed(4)),
          median: Number(median.toFixed(4)),
          zScore: Number(score.toFixed(3)),
          direction: p.val - median >= 0 ? 'high' : 'low',
        });
      }
    }
  });

  return anomalies.sort((a, b) => Math.abs(b.zScore) - Math.abs(a.zScore));
}

function resolveColIndex(columns, target) {
  if (!target || !columns?.length) return -1;
  const clean = String(target).trim().toLowerCase();
  let idx = columns.findIndex((c) => String(c).trim().toLowerCase() === clean);
  if (idx >= 0) return idx;
  idx = columns.findIndex((c) => String(c).trim().toLowerCase().includes(clean));
  return idx;
}

function matchesWhere(row, columns, where) {
  if (!where) return true;
  const idx = resolveColIndex(columns, where.column);
  if (idx < 0) return false;
  const cell = row[idx];
  const op = String(where.op || 'eq').toLowerCase();
  const expected = where.value;
  if (op === 'eq' || op === 'equals' || op === '=') {
    return String(cell ?? '').trim().toLowerCase() === String(expected ?? '').trim().toLowerCase();
  }
  if (op === 'contains') {
    return String(cell ?? '').toLowerCase().includes(String(expected ?? '').toLowerCase());
  }
  const a = toNumber(cell);
  const b = toNumber(expected);
  if (a === null || b === null) return false;
  if (op === 'gt' || op === '>') return a > b;
  if (op === 'gte' || op === '>=') return a >= b;
  if (op === 'lt' || op === '<') return a < b;
  if (op === 'lte' || op === '<=') return a <= b;
  return false;
}

/**
 * Deterministic JS fallback for structured spreadsheet operations (`sum`, `avg`, `min`, `max`, `count`, `group_by`, `top_n`).
 */
export function executeSpreadsheetOperations(tables = [], operations = []) {
  const normalized = tables.map(normalizeTable);
  const out = [];

  for (const spec of operations || []) {
    const op = String(spec?.op || '').toLowerCase();
    const tbl = spec?.sheet
      ? normalized.find((t) => t.name.toLowerCase() === String(spec.sheet).toLowerCase())
      : normalized[0];
    if (!tbl) {
      out.push({ op, error: `Sheet "${spec?.sheet}" not found` });
      continue;
    }
    const rows = tbl.rows.filter((r) => matchesWhere(r, tbl.columns, spec.where));

    if (op === 'count') {
      out.push({ op, sheet: tbl.name, value: rows.length });
      continue;
    }

    const colIdx = resolveColIndex(tbl.columns, spec.column);
    if (colIdx < 0) {
      out.push({ op, sheet: tbl.name, error: `Column "${spec.column}" not found` });
      continue;
    }

    if (['sum', 'avg', 'mean', 'min', 'max'].includes(op)) {
      const nums = rows.map((r) => toNumber(r[colIdx])).filter((v) => v !== null);
      if (!nums.length) {
        out.push({ op, sheet: tbl.name, column: tbl.columns[colIdx], value: null, count: 0 });
        continue;
      }
      const sum = nums.reduce((a, b) => a + b, 0);
      const val =
        op === 'sum'
          ? sum
          : op === 'avg' || op === 'mean'
            ? sum / nums.length
            : op === 'min'
              ? Math.min(...nums)
              : Math.max(...nums);
      out.push({
        op,
        sheet: tbl.name,
        column: tbl.columns[colIdx],
        value: Number(val.toFixed(6)),
        count: nums.length,
      });
    } else if (op === 'group_by') {
      const grpIdx = resolveColIndex(tbl.columns, spec.groupBy);
      if (grpIdx < 0) {
        out.push({ op, sheet: tbl.name, error: `Group column "${spec.groupBy}" not found` });
        continue;
      }
      const agg = String(spec.agg || 'sum').toLowerCase();
      const map = new Map();
      for (const r of rows) {
        const key = String(r[grpIdx] ?? '').trim() || '(blank)';
        const entry = map.get(key) || { count: 0, vals: [] };
        entry.count += 1;
        const num = toNumber(r[colIdx]);
        if (num !== null) entry.vals.push(num);
        map.set(key, entry);
      }
      const groups = [...map.entries()]
        .map(([group, { count, vals }]) => {
          const sum = vals.reduce((a, b) => a + b, 0);
          const value =
            agg === 'count'
              ? count
              : !vals.length
                ? 0
                : agg === 'sum'
                  ? sum
                  : agg === 'avg' || agg === 'mean'
                    ? sum / vals.length
                    : agg === 'max'
                      ? Math.max(...vals)
                      : Math.min(...vals);
          return { group, count, value: Number(value.toFixed(6)) };
        })
        .sort((a, b) => b.value - a.value);
      out.push({
        op,
        sheet: tbl.name,
        groupBy: tbl.columns[grpIdx],
        column: tbl.columns[colIdx],
        agg,
        groups: groups.slice(0, 50),
      });
    } else if (op === 'top_n') {
      const limit = Math.max(1, Math.min(100, Number(spec.limit) || 5));
      const desc = String(spec.order || 'desc').toLowerCase() !== 'asc';
      const scored = rows
        .map((r) => ({ val: toNumber(r[colIdx]), row: r }))
        .filter((x) => x.val !== null)
        .sort((a, b) => (desc ? b.val - a.val : a.val - b.val))
        .slice(0, limit)
        .map((x) => Object.fromEntries(tbl.columns.map((c, idx) => [c, x.row[idx] ?? ''])));
      out.push({ op, sheet: tbl.name, column: tbl.columns[colIdx], rows: scored });
    } else {
      out.push({ op, error: `Unsupported operation: ${op}` });
    }
  }

  return out;
}

/**
 * Orchestrates deterministic Excel / CSV intelligence over a user's document:
 *   1. Python worker (openpyxl/pandas or OOXML/CSV stdlib) when original file is available
 *   2. Pure-JS `docintel/analysis.js` statistical profiling, validation & outlier detection
 *   3. Exact structured operation execution & NL-to-deterministic-query planner (`queryPlanner.js`)
 */
export async function analyzeDocumentSpreadsheet({
  documentId,
  userId,
  filePath = null,
  filename = 'spreadsheet',
  tables: suppliedTables = null,
  sheets = null,
  operations = [],
  query = null,
  preferPyWorker = true,
  pyClient = defaultPyWorker,
} = {}) {
  const ext = (path.extname(filename || '') || path.extname(filePath || ''))
    .toLowerCase()
    .replace(/^\./, '');
  let pyAnalysis = null;
  let engine = 'node-analysis';

  // 1. Run Python worker when original spreadsheet/CSV file exists
  if (
    preferPyWorker &&
    filePath &&
    ['xlsx', 'xlsm', 'csv'].includes(ext) &&
    process.env.CHANAKYA_PYWORKER_ENABLED !== 'false'
  ) {
    try {
      pyAnalysis = await pyClient.analyzeSpreadsheet(filePath, {
        ext,
        sheets,
        operations,
      });
      if (pyAnalysis) engine = pyAnalysis.extractionMethod || 'pyworker-spreadsheet';
    } catch {
      // Transparent fallback to JS engine below
    }
  }

  // 2. Load structured tables from SQLite (or parse original file / supplied tables)
  let tables = Array.isArray(suppliedTables) ? suppliedTables : [];
  if (!tables.length && documentId && userId) {
    const dbTables = listTables(userId, [documentId]);
    tables = dbTables.map((t) => ({
      id: t.id,
      name: t.sheet,
      columns: t.columns,
      rows: getTableRows(t.id, userId),
    }));
  }
  let parsedDoc = null;
  if (!tables.length && filePath) {
    parsedDoc = await parseDocument(filePath, filename);
    tables = parsedDoc.tables || [];
  }

  const normalizedTables = (
    Array.isArray(sheets) && sheets.length
      ? tables.filter((t) =>
          sheets.some((s) => String(s).toLowerCase() === String(t.name || t.sheet).toLowerCase()),
        )
      : tables
  ).map(normalizeTable);

  // 3. Run pure-JS statistical analysis + duplicates + chart suggestions
  const collection = normalizedTables.length
    ? analyzeCollection(normalizedTables.map((t) => ({ table: toDocIntelTable(t), file: filename })))
    : { analyses: [], totals: { files: 1, tables: 0, rows: 0 }, sharedColumns: [] };

  // 4. Combine anomalies (prefer Python z-score output or JS detector)
  const anomalies = pyAnalysis?.anomalies?.length
    ? pyAnalysis.anomalies
    : normalizedTables.flatMap((t) => detectNumericOutliers(t));

  // 5. Formula audit (Python OOXML/openpyxl audit + Node formula/error scan if parsedDoc available)
  const formulaAudit = pyAnalysis?.formulaAudit || {
    totalFormulas: parsedDoc?.metadata?.formulaCount || 0,
    formulasBySheet: {},
    errorCount: 0,
    errors: [],
    formulas: [],
  };

  // 6. Execute explicit deterministic operations (prefer Python results if computed)
  const operationResults =
    pyAnalysis?.operationResults?.length
      ? pyAnalysis.operationResults
      : operations?.length
        ? executeSpreadsheetOperations(normalizedTables, operations)
        : [];

  // 7. Natural-language deterministic query execution via docqa queryPlanner
  let queryResult = null;
  if (query && String(query).trim()) {
    try {
      const dbTables =
        userId && documentId
          ? listTables(userId, [documentId])
          : normalizedTables.map((t, idx) => ({
              id: t.id || `mem-${idx}`,
              sheet: t.name,
              columns: t.columns,
              rowCount: t.rows.length,
            }));
      const loadRows = (tableId) => {
        if (userId && documentId && !String(tableId).startsWith('mem-')) {
          return getTableRows(tableId, userId);
        }
        const idx = Number(String(tableId).replace(/^mem-/, '')) || 0;
        return normalizedTables[idx]?.rows || [];
      };
      const planned = await answerWithPlanner({
        question: String(query).trim(),
        tables: dbTables,
        loadRows,
        useModel: false,
      });
      if (planned?.answer) {
        queryResult = {
          query: String(query).trim(),
          answer: planned.answer,
          via: planned.source || 'rules',
          plan: planned.plan || null,
        };
      }
    } catch {
      queryResult = null;
    }
  }

  return {
    documentId: documentId || null,
    filename,
    engine,
    sheetCount: pyAnalysis?.sheets?.length || normalizedTables.length,
    totals: collection.totals,
    sheets: pyAnalysis?.sheets || normalizedTables.map((t) => ({ name: t.name, rowCount: t.rows.length })),
    sharedColumns: collection.sharedColumns,
    summaryStats: collection.analyses,
    formulaAudit,
    anomalies,
    chartSuggestions: collection.analyses.flatMap((a) =>
      (a.charts || []).map((c) => ({ sheet: a.table, ...c })),
    ),
    operationResults,
    ...(queryResult ? { queryResult } : {}),
  };
}
