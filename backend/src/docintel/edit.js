import fs from 'node:fs/promises';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import { DocIntelError } from './errors.js';
import { filterRows, resolveColumn } from './operations.js';
import { columnTypes } from './parser.js';
import { display, exactSum, normKey, toNumber } from './values.js';
import { documentBlocks } from './conversion.js';
import { parseRichBlocks } from '../lib/documentFormatter.js';

/**
 * Safe edits for EVERY uploaded format (Excel/CSV, Word, PDF, Markdown, TXT, HTML, PPTX).
 * The original upload is never modified: every edit reads the stored read-only copy and
 * produces a brand-new verified file with a change preview.
 */

// --------------------------------------------------------------- formulas

const SAFE_FUNCTIONS = new Set(
  'SUM SUMIF SUMIFS SUMPRODUCT AVERAGE AVERAGEIF AVERAGEIFS COUNT COUNTA COUNTBLANK COUNTIF COUNTIFS MIN MAX MINIFS MAXIFS MEDIAN ROUND ROUNDUP ROUNDDOWN INT ABS MOD POWER SQRT IF IFS IFERROR IFNA AND OR NOT TRUE FALSE ISBLANK ISNUMBER ISTEXT LEN LEFT RIGHT MID UPPER LOWER PROPER TRIM CONCAT CONCATENATE TEXT VALUE DATE YEAR MONTH DAY TODAY EDATE EOMONTH DATEDIF NETWORKDAYS VLOOKUP HLOOKUP XLOOKUP INDEX MATCH SUBTOTAL PRODUCT'.split(
    ' ',
  ),
);

const CELL_REF = String.raw`\$?[A-Z]{1,3}\$?\d{1,7}`;
const REF_RE = new RegExp(
  String.raw`(?<![\w.$!'])((?:'(?:[^']|'')+'|[A-Za-z_][\w.]*)!)?(${CELL_REF})(?::(${CELL_REF}))?(?![\w(!])`,
  'g',
);

export function shiftFormulaRows(formula, deleted, { onSheet = true, sheetName = '' } = {}) {
  const del = [...new Set(deleted)].sort((a, b) => a - b);
  const removed = new Set(del);
  const before = (r, inclusive) => {
    let n = 0;
    for (const d of del) {
      if (d < r || (inclusive && d === r)) n++;
      else break;
    }
    return n;
  };
  const target = String(sheetName).toLowerCase();
  let changed = false;
  let shrunk = false;
  let broken = false;
  const cell = (s) => {
    const m = s.match(/^(\$?[A-Z]{1,3}\$?)(\d+)$/);
    return { col: m[1], row: Number(m[2]) };
  };
  const shiftPart = (part) =>
    part.replace(REF_RE, (whole, prefix, a, b) => {
      const sheet = prefix
        ? prefix.slice(0, -1).replace(/^'|'$/g, '').replace(/''/g, "'").toLowerCase()
        : null;
      if (sheet !== null ? sheet !== target : !onSheet) return whole;
      const A = cell(a);
      if (!b) {
        if (removed.has(A.row)) {
          changed = broken = true;
          return '#REF!';
        }
        const row = A.row - before(A.row, false);
        if (row === A.row) return whole;
        changed = true;
        return `${prefix || ''}${A.col}${row}`;
      }
      const B = cell(b);
      const [lo, hi] = A.row <= B.row ? [A, B] : [B, A];
      const inside = del.filter((d) => d >= lo.row && d <= hi.row).length;
      if (inside === hi.row - lo.row + 1) {
        changed = broken = true;
        return '#REF!';
      }
      const start = lo.row - before(lo.row, false);
      const end = hi.row - before(hi.row, true);
      if (start === lo.row && end === hi.row) return whole;
      changed = true;
      if (inside) shrunk = true;
      const [first, last] = A.row <= B.row ? [start, end] : [end, start];
      return `${prefix || ''}${A.col}${first}:${B.col}${last}`;
    });
  const out = String(formula)
    .split(/("(?:[^"]|"")*")/)
    .map((part, i) => (i % 2 ? part : shiftPart(part)))
    .join('');
  return { formula: out, changed, shrunk, broken };
}

function unshareFormulas(wb) {
  const fixes = [];
  wb.eachSheet((sheet) =>
    sheet.eachRow({ includeEmpty: false }, (row) =>
      row.eachCell({ includeEmpty: false }, (c) => {
        const v = c.value;
        if (v && typeof v === 'object' && ('sharedFormula' in v || v.shareType === 'shared'))
          fixes.push([c, c.formula, c.result]);
      }),
    ),
  );
  for (const [c, formula, result] of fixes)
    if (formula) c.value = result === undefined ? { formula } : { formula, result };
}

function shiftWorkbookFormulas(wb, sheetName, deleted) {
  wb.eachSheet((sheet) =>
    sheet.eachRow({ includeEmpty: false }, (row) =>
      row.eachCell({ includeEmpty: false }, (c) => {
        const v = c.value;
        if (!v || typeof v !== 'object' || typeof v.formula !== 'string' || v.shareType === 'array')
          return;
        const r = shiftFormulaRows(v.formula, deleted, {
          onSheet: sheet.name === sheetName,
          sheetName,
        });
        if (!r.changed) return;
        const result = c.result;
        c.value =
          r.shrunk || r.broken || result === undefined
            ? { formula: r.formula }
            : { formula: r.formula, result };
      }),
    ),
  );
}

/**
 * True when every formula only uses the arithmetic/lookup functions above and
 * no external workbook references.
 */
export function formulasAreSafe(formulas) {
  for (const f of formulas) {
    const text = String(f || '');
    if (/\[|\b(?:https?|file):|'[^']*\.(?:xls|xlsx|xlsm)/i.test(text)) return false;
    for (const m of text.matchAll(/([A-Z][A-Z0-9.]*)\s*\(/gi))
      if (!SAFE_FUNCTIONS.has(m[1].toUpperCase().replace(/^_XLFN\./, ''))) return false;
  }
  return true;
}

export function collectFormulas(doc) {
  const out = [];
  for (const t of doc.tables || [])
    for (const r of t.rows) if (r.formulas) out.push(...Object.values(r.formulas));
  return out;
}

// ------------------------------------------------------------ spreadsheets

/** The number Excel itself would use for a cell in SUM / arithmetic: real numbers and numeric formula results only. */
function excelNumber(cell) {
  const value = cell?.value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (value && typeof value === 'object' && ('formula' in value || 'sharedFormula' in value))
    return typeof cell.result === 'number' ? cell.result : null;
  return null;
}

function cellScalar(cell) {
  const value = cell?.value;
  if (value === null || value === undefined) return null;
  if (typeof value === 'object') {
    if ('result' in value) return value.result ?? null;
    if ('text' in value) return value.text ?? null;
    if (Array.isArray(value.richText)) return value.richText.map((r) => r.text || '').join('');
    if (value instanceof Date) return value;
  }
  return value;
}

function coerceCellInput(v) {
  if (v === null || v === undefined) return '';
  if (typeof v !== 'string') return v;
  const s = v.trim();
  if (!s) return '';
  if (/^0\d/.test(s) || /^[+]/.test(s) || s.length > 15) return s;
  const n = toNumber(s);
  return n !== null && /^[-(]?[₹$]?[\d,]*\.?\d+\)?$/.test(s.replace(/\s/g, '')) ? n : s;
}

async function openWorkbook(doc) {
  const wb = new ExcelJS.Workbook();
  if (doc.original && (doc.ext === '.xlsx' || doc.ext === '.xlsm')) {
    await wb.xlsx.readFile(doc.original.path);
    return { wb, rebuilt: false };
  }
  // CSV / TSV / JSON / converted .xls / index-only copies: rebuild a workbook from the parsed table.
  for (const t of doc.tables) {
    const ws = wb.addWorksheet(
      String(t.name)
        .slice(0, 31)
        .replace(/[[\]:*?/\\]/g, ' '),
    );
    ws.addRow(t.columns);
    ws.getRow(1).font = { bold: true };
    for (const r of t.rows)
      ws.addRow(
        r.values.map((v) =>
          typeof v === 'string' && toNumber(v) !== null && !/^0\d/.test(v.trim()) ? toNumber(v) : v,
        ),
      );
    t.headerRow = 1;
    t.columnLetters = t.columns.map((_, i) => ws.getColumn(i + 1).letter);
    t.rows = t.rows.map((r, i) => ({ ...r, ref: i + 2 }));
  }
  return { wb, rebuilt: true };
}

/** Read current live columns & data rows directly from an ExcelJS worksheet so multi-step edits compose cleanly. */
function snapshotLiveTable(ws, headerRow) {
  const hRow = Math.max(1, headerRow || 1);
  let maxCol = 0;
  ws.eachRow({ includeEmpty: false }, (r) => {
    r.eachCell({ includeEmpty: false }, (c) => {
      if (c.col > maxCol) maxCol = c.col;
    });
  });

  const colEntries = [];
  for (let c = 1; c <= maxCol; c++) {
    const raw = cellScalar(ws.getCell(hRow, c));
    const title = display(raw).trim();
    if (title) {
      colEntries.push({ colNum: c, letter: ws.getColumn(c).letter, name: title });
    }
  }
  if (!colEntries.length && maxCol > 0) {
    for (let c = 1; c <= maxCol; c++) {
      colEntries.push({ colNum: c, letter: ws.getColumn(c).letter, name: `Column ${ws.getColumn(c).letter}` });
    }
  }

  const rows = [];
  for (let r = hRow + 1; r <= ws.rowCount; r++) {
    const values = colEntries.map((ce) => cellScalar(ws.getCell(r, ce.colNum)));
    if (values.every((v) => v === null || v === undefined || String(v).trim() === '')) continue;
    rows.push({ ref: r, values });
  }

  const liveTable = {
    name: ws.name,
    columns: colEntries.map((c) => c.name),
    columnLetters: colEntries.map((c) => c.letter),
    colNums: colEntries.map((c) => c.colNum),
    headerRow: hRow,
    rows,
  };
  return { liveTable, colEntries, maxCol };
}

function findLiveCol(colEntries, name) {
  const want = normKey(name);
  if (!want) return null;
  return (
    colEntries.find((c) => normKey(c.name) === want) ||
    colEntries.find((c) => normKey(c.name).includes(want) || want.includes(normKey(c.name))) ||
    null
  );
}

/** Use local LLM (think=false) to plan complex natural-language spreadsheet edits against real columns. */
async function planSpreadsheetEditsWithLLM({ instruction, liveTable, completeJSON, signal }) {
  if (!completeJSON) return [];
  const sampleRows = liveTable.rows
    .slice(0, 5)
    .map((r) => Object.fromEntries(liveTable.columns.map((c, i) => [c, r.values[i] ?? ''])));
  const raw = await completeJSON({
    system: `You convert a user's spreadsheet edit request into a JSON list of safe operations.
Reply with JSON ONLY: {"operations": [...]}
Allowed operations:
- {"kind":"delete_columns","columns":["ExactColName"]}
- {"kind":"rename_column","from":"OldColName","to":"NewColName"}
- {"kind":"add_columns","columns":[{"name":"NewCol","defaultValue":""}]}
- {"kind":"formula_column","name":"NewCol","left":"ColA","op":"*"|"+"|"-"|"/","right":"ColB"}
- {"kind":"formula_column","name":"NewCol","left":"ColA","op":"*"|"+"|"-"|"/","rightConst":0.18}
- {"kind":"delete_rows","conditions":[{"column":"ColName","op":"eq"|"ne"|"gt"|"gte"|"lt"|"lte"|"contains","value":"..."}]}
- {"kind":"delete_rows","rowNumbers":[5,6]}
- {"kind":"delete_duplicates"}
- {"kind":"add_rows","rows":[{"Col1":"val1","Col2":123}]}
- {"kind":"update_cells","column":"TargetCol","value":"NewVal","conditions":[{"column":"ColName","op":"eq","value":"..."}]}
- {"kind":"total_row","columns":["NumericCol"]}
Use ONLY exact column names from the provided columns list for existing columns.`,
    prompt: `Columns: ${JSON.stringify(liveTable.columns)}\nSample rows: ${JSON.stringify(sampleRows)}\nUser request: ${instruction}`,
    signal,
    think: false,
    temperature: 0.1,
    numPredict: 1400,
    timeoutMs: 60_000,
  });
  return Array.isArray(raw?.operations) ? raw.operations.slice(0, 20) : [];
}

/**
 * Execute one or multiple spreadsheet edits on a read-only copy and write a new `.xlsx` buffer.
 * Supports: delete_columns, rename_column, add_columns, formula_column, delete_rows,
 * delete_duplicates, add_rows, update_cells, total_row, plan (multi-step), and llm_plan.
 */
export async function editSpreadsheet(doc, tableName, edit, { completeJSON, signal } = {}) {
  const { wb, rebuilt } = await openWorkbook(doc);
  const table = doc.tables.find((t) => t.name === tableName) || doc.tables[0];
  if (!table) throw new DocIntelError('NO_TABLES', 'There is no table to edit.');
  const ws = rebuilt
    ? wb.worksheets[doc.tables.indexOf(table)]
    : wb.getWorksheet(table.source?.sheet || table.name) || wb.worksheets[0];
  if (!ws) throw new DocIntelError('SHEET_NOT_FOUND', `Sheet "${table.name}" was not found.`);

  const headerRow = Math.max(1, table.headerRow || (table.rows[0]?.ref ? table.rows[0].ref - 1 : 1));
  const notes = [];
  const preview = [];
  const formulas = [];

  if (rebuilt)
    notes.push(
      `"${doc.name}" is not an .xlsx workbook, so a new workbook was built from its values.`,
    );
  if (doc.ext === '.xlsm')
    notes.push(
      'The macro-enabled workbook is saved as .xlsx: macros are not copied (they are never run).',
    );

  let ops = edit?.kind === 'plan' ? edit.operations || [] : [edit];
  if (edit?.kind === 'llm_plan') {
    const { liveTable } = snapshotLiveTable(ws, headerRow);
    ops = await planSpreadsheetEditsWithLLM({
      instruction: edit.instruction,
      liveTable,
      completeJSON,
      signal,
    });
    if (!ops.length) {
      throw new DocIntelError(
        'UNSUPPORTED_EDIT',
        `I could not map that spreadsheet edit cleanly. Try naming the exact column or row change (available columns: ${liveTable.columns.join(', ')}).`,
      );
    }
  }

  for (const opSpec of ops) {
    if (!opSpec || !opSpec.kind) continue;
    const { liveTable, colEntries, maxCol } = snapshotLiveTable(ws, headerRow);

    if (opSpec.kind === 'delete_columns') {
      const targets = (opSpec.columns || [])
        .map((c) => findLiveCol(colEntries, c))
        .filter(Boolean);
      const unique = [...new Map(targets.map((t) => [t.colNum, t])).values()].sort(
        (a, b) => b.colNum - a.colNum,
      );
      if (!unique.length)
        throw new DocIntelError(
          'COLUMN_NOT_FOUND',
          `Column(s) not found. Available columns: ${liveTable.columns.join(', ')}.`,
        );
      if (unique.length >= colEntries.length)
        throw new DocIntelError('BAD_EDIT', 'Cannot delete every column in the sheet.');
      for (const col of unique) {
        ws.spliceColumns(col.colNum, 1);
      }
      preview.push(
        `Deleted ${unique.length} column(s): ${unique
          .reverse()
          .map((c) => `"${c.name}"`)
          .join(', ')}.`,
      );
      continue;
    }

    if (opSpec.kind === 'rename_column') {
      const target = findLiveCol(colEntries, opSpec.from);
      if (!target)
        throw new DocIntelError(
          'COLUMN_NOT_FOUND',
          `Column "${opSpec.from}" was not found. Available: ${liveTable.columns.join(', ')}.`,
        );
      const nextName = String(opSpec.to || '').trim().slice(0, 80);
      if (!nextName) throw new DocIntelError('BAD_EDIT', 'Provide a new name for the column.');
      ws.getCell(headerRow, target.colNum).value = nextName;
      ws.getColumn(target.colNum).width = Math.max(ws.getColumn(target.colNum).width || 12, nextName.length + 3);
      preview.push(`Renamed column ${target.letter} "${target.name}" → "${nextName}".`);
      continue;
    }

    if (opSpec.kind === 'add_columns') {
      const toAdd = Array.isArray(opSpec.columns) ? opSpec.columns : [];
      if (!toAdd.length) continue;
      let nextCol = Math.max(maxCol, colEntries.length) + 1;
      const styleSource = colEntries.length ? ws.getCell(headerRow, colEntries.at(-1).colNum) : null;
      const created = [];
      for (const item of toAdd) {
        const colName = String(typeof item === 'string' ? item : item?.name || '').trim().slice(0, 80);
        if (!colName) continue;
        const existing = findLiveCol(colEntries, colName);
        if (existing && normKey(existing.name) === normKey(colName)) {
          notes.push(`Column "${colName}" already exists (${existing.letter}); kept existing column.`);
          continue;
        }
        const defaultVal =
          typeof item === 'object' && item !== null && item.defaultValue !== undefined
            ? coerceCellInput(item.defaultValue)
            : '';
        const letter = ws.getColumn(nextCol).letter;
        const hCell = ws.getCell(headerRow, nextCol);
        hCell.value = colName;
        hCell.font = styleSource?.font || { bold: true };
        if (styleSource?.fill) hCell.fill = styleSource.fill;
        if (defaultVal !== '') {
          for (const r of liveTable.rows) {
            ws.getCell(r.ref, nextCol).value = defaultVal;
          }
        }
        ws.getColumn(nextCol).width = Math.max(12, colName.length + 4);
        created.push(
          `${letter} "${colName}"${defaultVal !== '' ? ` (filled with "${display(defaultVal)}")` : ' (blank)'}`,
        );
        nextCol++;
      }
      if (created.length) {
        preview.push(`Created ${created.length} column(s): ${created.join(', ')}.`);
      }
      continue;
    }

    if (opSpec.kind === 'formula_column') {
      const op = { '*': '*', '+': '+', '-': '-', '/': '/' }[opSpec.op];
      if (!op)
        throw new DocIntelError(
          'BAD_FORMULA',
          'Only +, -, * and / formulas are supported for calculated columns.',
        );
      const leftCol = opSpec.left ? findLiveCol(colEntries, opSpec.left) : null;
      const rightCol = opSpec.right ? findLiveCol(colEntries, opSpec.right) : null;
      const hasLeftConst = typeof opSpec.leftConst === 'number' && Number.isFinite(opSpec.leftConst);
      const hasRightConst = typeof opSpec.rightConst === 'number' && Number.isFinite(opSpec.rightConst);
      if ((!leftCol && !hasLeftConst) || (!rightCol && !hasRightConst)) {
        throw new DocIntelError(
          'COLUMN_NOT_FOUND',
          `Formula column "${opSpec.name}" references an unknown column. Available: ${liveTable.columns.join(', ')}.`,
        );
      }
      const newCol = Math.max(maxCol, colEntries.length) + 1;
      const letter = ws.getColumn(newCol).letter;
      const styleSource = colEntries.length ? ws.getCell(headerRow, colEntries.at(-1).colNum) : null;
      const hCell = ws.getCell(headerRow, newCol);
      hCell.value = String(opSpec.name).slice(0, 80);
      hCell.font = styleSource?.font || { bold: true };
      if (styleSource?.fill) hCell.fill = styleSource.fill;

      // Detect text concatenation (ColA + ColB where both columns are text)
      const isTextConcat =
        op === '+' &&
        leftCol &&
        rightCol &&
        liveTable.rows.some((r) => {
          const lv = cellScalar(ws.getCell(r.ref, leftCol.colNum));
          const rv = cellScalar(ws.getCell(r.ref, rightCol.colNum));
          return typeof lv === 'string' && typeof rv === 'string' && toNumber(lv) === null;
        });

      let skipped = 0;
      for (const r of liveTable.rows) {
        if (isTextConcat) {
          const lv = display(cellScalar(ws.getCell(r.ref, leftCol.colNum))).trim();
          const rv = display(cellScalar(ws.getCell(r.ref, rightCol.colNum))).trim();
          const joined = [lv, rv].filter(Boolean).join(' ');
          const formula = `CONCAT(${leftCol.letter}${r.ref}," ",${rightCol.letter}${r.ref})`;
          ws.getCell(`${letter}${r.ref}`).value = { formula, result: joined };
          formulas.push({ cell: `${letter}${r.ref}`, formula: `=${formula}`, value: joined });
          continue;
        }
        const a = leftCol ? excelNumber(ws.getCell(r.ref, leftCol.colNum)) : opSpec.leftConst;
        const b = rightCol ? excelNumber(ws.getCell(r.ref, rightCol.colNum)) : opSpec.rightConst;
        let value = null;
        if (a !== null && b !== null && !(op === '/' && b === 0)) {
          value =
            op === '*'
              ? a * b
              : op === '+'
                ? exactSum([a, b])
                : op === '-'
                  ? exactSum([a, -b])
                  : a / b;
        } else {
          skipped++;
        }
        const lhsExpr = leftCol ? `${leftCol.letter}${r.ref}` : String(opSpec.leftConst);
        const rhsExpr = rightCol ? `${rightCol.letter}${r.ref}` : String(opSpec.rightConst);
        const formula = `${lhsExpr}${op}${rhsExpr}`;
        const rounded = value === null ? null : Math.round(value * 1e10) / 1e10;
        ws.getCell(`${letter}${r.ref}`).value =
          rounded === null ? { formula } : { formula, result: rounded };
        formulas.push({ cell: `${letter}${r.ref}`, formula: `=${formula}`, value: rounded });
      }
      ws.getColumn(newCol).width = Math.max(12, String(opSpec.name).length + 3);
      const exprLabel = `${leftCol ? leftCol.name : opSpec.leftConst} ${op} ${rightCol ? rightCol.name : opSpec.rightConst}`;
      preview.push(
        `New column ${letter} "${opSpec.name}" = ${exprLabel} for ${liveTable.rows.length} row(s).`,
      );
      if (skipped)
        notes.push(
          `${skipped} row(s) have a non-numeric, text or blank input (or divide by zero); Excel computes those formulas when opened.`,
        );
      continue;
    }

    if (opSpec.kind === 'delete_rows') {
      const refsToDelete = new Set();
      if (Array.isArray(opSpec.rowIndexes) && opSpec.rowIndexes.length) {
        for (const idx of opSpec.rowIndexes) {
          if (idx >= 0 && idx < liveTable.rows.length) refsToDelete.add(liveTable.rows[idx].ref);
        }
      }
      if (Array.isArray(opSpec.rowNumbers) && opSpec.rowNumbers.length) {
        const validRefs = new Set(liveTable.rows.map((r) => r.ref));
        for (const n of opSpec.rowNumbers) {
          if (validRefs.has(n)) refsToDelete.add(n);
          else if (n >= 1 && n <= liveTable.rows.length) refsToDelete.add(liveTable.rows[n - 1].ref);
        }
      }
      if (Array.isArray(opSpec.conditions) && opSpec.conditions.length) {
        const matched = filterRows(liveTable, liveTable.rows, opSpec.conditions).rows;
        for (const r of matched) refsToDelete.add(r.ref);
      }
      const sorted = [...refsToDelete].sort((a, b) => b - a);
      if (!sorted.length) {
        preview.push('No rows matched the deletion criteria (0 rows removed).');
        continue;
      }
      unshareFormulas(wb);
      for (const ref of sorted) ws.spliceRows(ref, 1);
      shiftWorkbookFormulas(wb, ws.name, sorted);
      preview.push(`Deleted ${sorted.length} row(s) (${liveTable.rows.length - sorted.length} row(s) remaining).`);
      continue;
    }

    if (opSpec.kind === 'delete_duplicates') {
      const seen = new Set();
      const dupRefs = [];
      for (const r of liveTable.rows) {
        const key = r.values.map((v) => display(v).trim().toLowerCase()).join('\u0001');
        if (seen.has(key)) dupRefs.push(r.ref);
        else seen.add(key);
      }
      for (const ref of dupRefs.sort((a, b) => b - a)) ws.spliceRows(ref, 1);
      preview.push(
        dupRefs.length
          ? `Removed ${dupRefs.length} duplicate row(s) (${liveTable.rows.length - dupRefs.length} unique row(s) kept).`
          : 'No duplicate rows were found.',
      );
      continue;
    }

    if (opSpec.kind === 'add_rows') {
      const newRows = Array.isArray(opSpec.rows) ? opSpec.rows : [];
      if (!newRows.length) continue;
      const lastRef = liveTable.rows.length ? liveTable.rows.at(-1).ref : headerRow;
      let insertAt = lastRef + 1;
      for (const record of newRows) {
        for (const col of colEntries) {
          const matchKey = Object.keys(record).find((k) => normKey(k) === normKey(col.name));
          if (matchKey !== undefined) {
            ws.getCell(insertAt, col.colNum).value = coerceCellInput(record[matchKey]);
          }
        }
        insertAt++;
      }
      preview.push(`Added ${newRows.length} new row(s) starting at row ${lastRef + 1}.`);
      continue;
    }

    if (opSpec.kind === 'update_cells') {
      const targetCol = findLiveCol(colEntries, opSpec.column);
      if (!targetCol)
        throw new DocIntelError(
          'COLUMN_NOT_FOUND',
          `Column "${opSpec.column}" was not found. Available: ${liveTable.columns.join(', ')}.`,
        );
      const matched =
        Array.isArray(opSpec.conditions) && opSpec.conditions.length
          ? filterRows(liveTable, liveTable.rows, opSpec.conditions).rows
          : liveTable.rows;
      const coerced = coerceCellInput(opSpec.value);
      for (const r of matched) {
        ws.getCell(r.ref, targetCol.colNum).value = coerced;
      }
      preview.push(
        `Updated "${targetCol.name}" to "${display(coerced)}" in ${matched.length} row(s).`,
      );
      continue;
    }

    if (opSpec.kind === 'total_row') {
      if (!liveTable.rows.length) continue;
      const types = columnTypes(liveTable);
      let cols = opSpec.columns?.length
        ? opSpec.columns.map((c) => resolveColumn(liveTable, c))
        : types.map((t, i) => (t === 'number' ? i : -1)).filter((i) => i >= 0);
      cols = [...new Set(cols)];
      if (!cols.length)
        throw new DocIntelError(
          'COLUMN_REQUIRED',
          `Which column should be totalled? Columns: ${liveTable.columns.join(', ')}.`,
          { details: { columns: liveTable.columns } },
        );
      const firstRef = liveTable.rows[0].ref;
      const lastRef = liveTable.rows.at(-1).ref;
      const target = lastRef + 1;
      const row = ws.getRow(target);
      if (row.values.some((v) => v !== null && v !== undefined && v !== '')) {
        ws.spliceRows(target, 0, []);
      }
      const labelCol = colEntries.findIndex((_, i) => !cols.includes(i));
      if (labelCol >= 0) {
        ws.getCell(target, colEntries[labelCol].colNum).value = 'Total';
        ws.getCell(target, colEntries[labelCol].colNum).font = { bold: true };
      }
      for (const c of cols) {
        const letter = colEntries[c].letter;
        const cell = `${letter}${target}`;
        const formula = `SUM(${letter}${firstRef}:${letter}${lastRef})`;
        const nums = [];
        for (let r = firstRef; r <= lastRef; r++) {
          const n = excelNumber(ws.getCell(`${letter}${r}`));
          if (n !== null) nums.push(n);
        }
        const excelTotal = Math.round(exactSum(nums) * 1e10) / 1e10;
        ws.getCell(cell).value = { formula, result: excelTotal };
        ws.getCell(cell).font = { bold: true };
        const above = ws.getCell(`${letter}${lastRef}`);
        if (above.numFmt) ws.getCell(cell).numFmt = above.numFmt;
        formulas.push({ cell, formula: `=${formula}`, value: excelTotal, column: colEntries[c].name });
        preview.push(`${cell}: =${formula} → ${display(excelTotal)} (${nums.length} numeric cell(s))`);
      }
      continue;
    }

    throw new DocIntelError('UNSUPPORTED_EDIT', `Unsupported spreadsheet edit: ${opSpec.kind}.`);
  }

  notes.push('Saved as a new file; the original is unchanged.');
  wb.calcProperties = { ...(wb.calcProperties || {}), fullCalcOnLoad: true };
  const buffer = Buffer.from(await wb.xlsx.writeBuffer());
  return { buffer, ext: 'xlsx', preview, formulas, notes, sheet: ws.name };
}

// ------------------------------------------------------------------- Word

const xmlEscape = (s) =>
  String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const xmlUnescape = (s) =>
  String(s)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');

/**
 * Replace text inside one Word XML part. Matches may span several runs: the
 * replacement goes into the first run (keeping its formatting) and the rest
 * of the matched text is removed from the following runs.
 */
export function replaceInWordXml(xml, find, replacement, { section, matchCase = false } = {}) {
  if (!find) throw new DocIntelError('BAD_EDIT', 'What text should be replaced?');
  let count = 0;
  const samples = [];
  let currentSection = null;
  const norm = (s) => (matchCase ? s : s.toLowerCase());
  const needle = norm(find);
  const out = xml.replace(/<w:p\b[^>]*\/>|<w:p\b[^>]*>[\s\S]*?<\/w:p>/g, (para) => {
    const style = para.match(/<w:pStyle w:val="([^"]+)"/)?.[1] || '';
    const texts = [...para.matchAll(/(<w:t(?:\s[^>]*)?>)([^<]*)(<\/w:t>)/g)];
    const plain = texts.map((t) => xmlUnescape(t[2])).join('');
    if (/^(Heading\d|Title)$/i.test(style)) currentSection = plain.trim();
    if (section && (currentSection || '').toLowerCase() !== section.toLowerCase()) return para;
    if (!texts.length || !norm(plain).includes(needle)) return para;
    const pieces = texts.map((t) => xmlUnescape(t[2]));
    const starts = [];
    let pos = 0;
    for (const p of pieces) {
      starts.push(pos);
      pos += p.length;
    }
    const hits = [];
    let i = norm(plain).indexOf(needle);
    while (i >= 0) {
      hits.push(i);
      i = norm(plain).indexOf(needle, i + needle.length);
    }
    const newPieces = [...pieces];
    for (const h of hits.reverse()) {
      const end = h + find.length;
      let first = true;
      for (let k = 0; k < pieces.length; k++) {
        const a = starts[k];
        const b = a + pieces[k].length;
        if (b <= h || a >= end) continue;
        const from = Math.max(h, a) - a;
        const to = Math.min(end, b) - a;
        const cur = newPieces[k];
        newPieces[k] = cur.slice(0, from) + (first ? replacement : '') + cur.slice(to);
        first = false;
      }
    }
    count += hits.length;
    const after = newPieces.join('');
    if (samples.length < 10)
      samples.push({
        before: plain.slice(0, 300),
        after: after.slice(0, 300),
        section: currentSection,
      });
    let k = 0;
    return para.replace(
      /(<w:t)((?:\s[^>]*)?>)([^<]*)(<\/w:t>)/g,
      (m, open, attrs, _text, close) => {
        const text = newPieces[k++] ?? '';
        const keepSpace = /xml:space=/.test(attrs)
          ? attrs
          : attrs.replace(/>$/, ' xml:space="preserve">');
        return `${open}${keepSpace}${xmlEscape(text)}${close}`;
      },
    );
  });
  return { xml: out, count, samples };
}

/** Find/replace in a DOCX copy (body, headers and footers). */
export async function editDocx(doc, { find, replace, section, matchCase } = {}) {
  if (!doc.original || doc.ext !== '.docx')
    throw new DocIntelError(
      'ORIGINAL_MISSING',
      'Editing needs the original .docx file. Upload it again (legacy .doc: convert it to DOCX first).',
      { status: 410 },
    );
  const zip = await JSZip.loadAsync(await fs.readFile(doc.original.path));
  const parts = Object.keys(zip.files).filter((n) =>
    /^word\/(?:document|header\d*|footer\d*)\.xml$/.test(n),
  );
  let count = 0;
  const samples = [];
  for (const name of parts) {
    const xml = await zip.file(name).async('string');
    const r = replaceInWordXml(xml, find, replace, {
      section: name === 'word/document.xml' ? section : null,
      matchCase,
    });
    if (section && name !== 'word/document.xml') continue;
    if (r.count) {
      zip.file(name, r.xml);
      count += r.count;
      samples.push(...r.samples);
    }
  }
  if (!count)
    throw new DocIntelError(
      'NOT_FOUND_TEXT',
      `"${find}" was not found${section ? ` in the "${section}" section` : ''}. Nothing was changed.`,
      { status: 404 },
    );
  const buffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  return {
    buffer,
    ext: 'docx',
    count,
    preview: samples
      .slice(0, 10)
      .map((s) => `${s.section ? `[${s.section}] ` : ''}"${s.before}" → "${s.after}"`),
    notes: [
      'Saved as a new file; the original is unchanged. Only the matched text was changed; other formatting, images and sections are kept.',
    ],
  };
}

/** `replace "old" with "new" [in (the) "Section" section]` — quotes are required so nothing is guessed. */
export function parseReplace(text) {
  const t = String(text);
  const q = String.raw`["“'‘]([^"”'’]{1,200})["”'’]`;
  const m = t.match(
    new RegExp(
      String.raw`\b(?:replace|change|substitute)\s+(?:all\s+)?(?:the\s+)?(?:word\s+|text\s+|phrase\s+)?${q}\s+(?:with|to|by|into|as)\s+${q}`,
      'i',
    ),
  );
  if (!m) return null;
  const s = t.match(
    new RegExp(
      String.raw`\bin\s+(?:the\s+)?${q}\s+section\b|\bin\s+(?:the\s+)?section\s+${q}`,
      'i',
    ),
  );
  return {
    find: m[1],
    replace: m[2],
    section: s ? s[1] || s[2] : null,
    matchCase: /\bmatch case\b|\bcase[- ]sensitive\b/i.test(t),
  };
}

// -------------------------------------------------- Universal Document Editing (PDF/Word/MD/TXT/HTML/PPTX)

/**
 * Extract clean editable blocks from ANY uploaded non-spreadsheet document.
 * For PDFs, parses bullet/numbered lines into real list blocks instead of artificial "Page N" headers.
 */
export function extractEditableBlocks(doc) {
  if (doc.kind === 'pdf' && Array.isArray(doc.pages) && doc.pages.length) {
    const blocks = [];
    for (const p of doc.pages) {
      const text = String(p.text || '').trim();
      if (text) {
        blocks.push(...parseRichBlocks(text, { stripChatUi: false }));
      }
      const tablesHere = (doc.tables || []).filter((t) => t.source?.page === p.number);
      for (const t of tablesHere) {
        blocks.push({
          type: 'table',
          columns: t.columns.map(String),
          rows: t.rows.map((r) => r.values.map(display)),
        });
      }
    }
    if (blocks.length) return blocks;
  }
  return documentBlocks(doc, { maxTableRows: 0 });
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Exact string replacement across structured document blocks (for PDF, MD, TXT, HTML, PPTX). */
export function replaceInBlocks(blocks, { find, replace, section, matchCase = false }) {
  if (!find) throw new DocIntelError('BAD_EDIT', 'What text should be replaced?');
  const re = new RegExp(escapeRegExp(find), matchCase ? 'g' : 'gi');
  let count = 0;
  const preview = [];
  let currentSection = null;

  const swap = (s) => {
    const str = String(s ?? '');
    if (section && (currentSection || '').toLowerCase() !== section.toLowerCase()) return str;
    const matches = str.match(re);
    if (!matches) return str;
    count += matches.length;
    const after = str.replace(re, replace);
    if (preview.length < 10) preview.push(`"${str.slice(0, 140)}" → "${after.slice(0, 140)}"`);
    return after;
  };

  const updated = blocks.map((b) => {
    if (b.type === 'heading') {
      currentSection = String(b.text || '').trim();
      return { ...b, text: swap(b.text) };
    }
    if (b.type === 'paragraph' || b.type === 'callout' || b.type === 'code') {
      return { ...b, text: swap(b.text) };
    }
    if (b.type === 'bullets' || b.type === 'numbered') {
      return { ...b, items: (b.items || []).map(swap) };
    }
    if (b.type === 'kv') {
      return { ...b, pairs: (b.pairs || []).map((p) => ({ key: swap(p.key), value: swap(p.value) })) };
    }
    if (b.type === 'table') {
      return {
        ...b,
        columns: (b.columns || []).map(swap),
        rows: (b.rows || []).map((r) => r.map(swap)),
      };
    }
    return b;
  });

  return { blocks: updated, count, preview };
}

function sanitizeNewBlock(b) {
  if (!b || typeof b !== 'object') return null;
  if (b.type === 'heading' && b.text)
    return { type: 'heading', level: [1, 2, 3].includes(b.level) ? b.level : 2, text: String(b.text).trim() };
  if ((b.type === 'paragraph' || b.type === 'callout' || b.type === 'code') && b.text)
    return { type: b.type, text: String(b.text).trim() };
  if ((b.type === 'bullets' || b.type === 'numbered') && Array.isArray(b.items)) {
    const items = b.items.map((x) => String(x || '').trim()).filter(Boolean);
    return items.length ? { type: b.type, items } : null;
  }
  if (b.type === 'table' && Array.isArray(b.columns) && b.columns.length) {
    const columns = b.columns.map((c) => String(c ?? '').trim());
    const rows = (Array.isArray(b.rows) ? b.rows : []).map((r) =>
      columns.map((_, i) => String((Array.isArray(r) ? r[i] : '') ?? '')),
    );
    return { type: 'table', columns, rows };
  }
  if (b.type === 'divider') return { type: 'divider' };
  return null;
}

/**
 * Apply structured block-patch operations safely using stable block IDs (never suffers from index shifts).
 */
export function applyBlockOperations(blocks, operations = []) {
  // Deep-clone with stable `_id` tags so multiple operations referencing original indices always hit the right block.
  const tagged = blocks.map((b, i) => ({
    _id: i,
    block:
      b.type === 'bullets' || b.type === 'numbered'
        ? { ...b, items: [...(b.items || [])] }
        : b.type === 'table'
          ? { ...b, columns: [...(b.columns || [])], rows: (b.rows || []).map((r) => [...r]) }
          : { ...b },
  }));

  const preview = [];
  let applied = 0;

  // Group item deletions per block so we delete from highest item index downward
  const pendingItemDeletes = new Map();
  const nonItemDeleteOps = [];
  for (const op of Array.isArray(operations) ? operations : []) {
    if (!op || typeof op !== 'object') continue;
    if (op.op === 'remove_bullet' && Number.isInteger(op.block) && Number.isInteger(op.item)) {
      if (!pendingItemDeletes.has(op.block)) pendingItemDeletes.set(op.block, new Set());
      pendingItemDeletes.get(op.block).add(op.item);
    } else {
      nonItemDeleteOps.push(op);
    }
  }

  for (const [blockId, itemSet] of pendingItemDeletes.entries()) {
    const entry = tagged.find((e) => e._id === blockId);
    if (!entry || !Array.isArray(entry.block.items)) continue;
    const indices = [...itemSet].sort((a, b) => b - a);
    for (const idx of indices) {
      if (idx >= 0 && idx < entry.block.items.length) {
        const removed = entry.block.items.splice(idx, 1)[0];
        preview.push(`Removed point: "${removed.slice(0, 120)}"`);
        applied++;
      }
    }
    if (!entry.block.items.length) entry._removed = true;
  }

  for (const op of nonItemDeleteOps) {
    if (op.op === 'update_bullet' && Number.isInteger(op.block) && Number.isInteger(op.item) && op.text) {
      const entry = tagged.find((e) => e._id === op.block && !e._removed);
      if (entry && Array.isArray(entry.block.items) && op.item >= 0 && op.item < entry.block.items.length) {
        const before = entry.block.items[op.item];
        entry.block.items[op.item] = String(op.text).trim();
        preview.push(`Updated point: "${before.slice(0, 80)}" → "${entry.block.items[op.item].slice(0, 80)}"`);
        applied++;
      }
    } else if (op.op === 'add_bullet' && op.text) {
      const text = String(op.text).trim();
      const entry =
        Number.isInteger(op.block)
          ? tagged.find((e) => e._id === op.block && !e._removed)
          : [...tagged].reverse().find((e) => !e._removed && (e.block.type === 'bullets' || e.block.type === 'numbered'));
      if (entry && Array.isArray(entry.block.items)) {
        const pos =
          Number.isInteger(op.index) && op.index >= 0 && op.index <= entry.block.items.length
            ? op.index
            : entry.block.items.length;
        entry.block.items.splice(pos, 0, text);
        preview.push(`Added point: "${text.slice(0, 120)}"`);
        applied++;
      } else {
        tagged.push({ _id: -1, block: { type: 'bullets', items: [text] } });
        preview.push(`Added point: "${text.slice(0, 120)}"`);
        applied++;
      }
    } else if (op.op === 'remove_block' && Number.isInteger(op.block)) {
      const entry = tagged.find((e) => e._id === op.block && !e._removed);
      if (entry) {
        entry._removed = true;
        const snippet = entry.block.text || entry.block.items?.[0] || entry.block.type;
        preview.push(`Removed ${entry.block.type}: "${String(snippet).slice(0, 100)}"`);
        applied++;
      }
    } else if (op.op === 'update_block' && Number.isInteger(op.block) && op.text) {
      const entry = tagged.find((e) => e._id === op.block && !e._removed);
      if (entry && typeof entry.block.text === 'string') {
        const before = entry.block.text;
        entry.block.text = String(op.text).trim();
        preview.push(`Updated ${entry.block.type}: "${before.slice(0, 70)}" → "${entry.block.text.slice(0, 70)}"`);
        applied++;
      }
    } else if (op.op === 'replace_text' && op.find) {
      const liveBlocks = tagged.filter((e) => !e._removed).map((e) => e.block);
      const r = replaceInBlocks(liveBlocks, {
        find: String(op.find),
        replace: String(op.replace ?? ''),
        matchCase: Boolean(op.matchCase),
      });
      if (r.count > 0) {
        let k = 0;
        for (const e of tagged) if (!e._removed) e.block = r.blocks[k++];
        preview.push(...r.preview.slice(0, 3));
        applied += r.count;
      }
    } else if (op.op === 'insert_after' && op.block) {
      const nb = sanitizeNewBlock(op.block);
      if (!nb) continue;
      const idx = Number.isInteger(op.afterBlock)
        ? tagged.findIndex((e) => e._id === op.afterBlock)
        : tagged.length - 1;
      if (idx >= 0) tagged.splice(idx + 1, 0, { _id: -1, block: nb });
      else tagged.push({ _id: -1, block: nb });
      const snippet = nb.text || nb.items?.[0] || nb.type;
      preview.push(`Inserted ${nb.type}: "${String(snippet).slice(0, 110)}"`);
      applied++;
    } else if (op.op === 'append_block' && op.block) {
      const nb = sanitizeNewBlock(op.block);
      if (!nb) continue;
      tagged.push({ _id: -1, block: nb });
      const snippet = nb.text || nb.items?.[0] || nb.type;
      preview.push(`Added ${nb.type}: "${String(snippet).slice(0, 110)}"`);
      applied++;
    }
  }

  const finalBlocks = tagged.filter((e) => !e._removed).map((e) => e.block);
  return { blocks: finalBlocks, applied, preview };
}

/**
 * Deterministic fast-path edits on document blocks (works offline with zero LLM calls):
 * - "remove point 3" / "delete bullet 2"
 * - "add point: <text>" / "add this point to this pdf: <text>" (when single doc)
 * - "remove '<exact quoted text>'"
 */
function tryDeterministicBlockEdit(blocks, instruction, hasReferences) {
  if (hasReferences) return null;
  const text = String(instruction || '').trim();

  // 1. "remove/delete point N" or "remove the 2nd bullet" (only when no other add/replace action in same prompt)
  const ordMap = { first: 1, '1st': 1, second: 2, '2nd': 2, third: 3, '3rd': 3, fourth: 4, '4th': 4, fifth: 5, '5th': 5, last: -1 };
  const remNum =
    text.match(/^\s*(?:please\s+)?(?:edit\s+(?:this|the)\s+\w+\s*(?:and|,)?\s*)?(?:remove|delete|drop)\s+(?:the\s+)?(?:point|bullet|item)\s+#?(\d+)\b[^.;]*$/i) ||
    text.match(/^\s*(?:please\s+)?(?:remove|delete|drop)\s+(?:the\s+)?(first|1st|second|2nd|third|3rd|fourth|4th|fifth|5th|last)\s+(?:point|bullet|item)\b[^.;]*$/i);
  if (remNum && !/\b(?:add|insert|replace|update|change)\b/i.test(text)) {
    const rawIdx = remNum[1].toLowerCase();
    const targetN = ordMap[rawIdx] ?? Number(rawIdx);
    const flatPoints = [];
    blocks.forEach((b, bi) => {
      if (b.type === 'bullets' || b.type === 'numbered') {
        (b.items || []).forEach((_, ii) => flatPoints.push({ block: bi, item: ii }));
      }
    });
    const pick = targetN === -1 ? flatPoints.at(-1) : flatPoints[targetN - 1];
    if (pick) {
      return applyBlockOperations(blocks, [{ op: 'remove_bullet', block: pick.block, item: pick.item }]);
    }
  }

  // 2. Direct quoted add: `add point: "New point text"` or `add this point to this pdf: All staff must use MFA`
  const addColon = text.match(
    /\b(?:add|append|insert)\s+(?:a\s+|this\s+|new\s+)?(?:point|bullet|note|line|item)\b[^:\n]{0,40}:\s*["'“]?(.+?)["'”]?\s*$/i,
  );
  if (addColon && !/\b(?:remove|delete|replace|from)\b/i.test(text)) {
    const newPoint = addColon[1].trim();
    if (newPoint.length >= 3) {
      return applyBlockOperations(blocks, [{ op: 'add_bullet', text: newPoint }]);
    }
  }

  // 3. Direct quoted removal: `remove "exact text"`
  const remQuoted = text.match(
    /^\s*(?:please\s+)?(?:remove|delete|drop)\s+(?:the\s+)?(?:point|bullet|line|paragraph|sentence|text)?\s*["'“]([^"'”]{4,200})["'”]\b/i,
  );
  if (remQuoted && !/\b(?:add|insert|replace)\b/i.test(text)) {
    const needle = remQuoted[1].toLowerCase();
    const ops = [];
    blocks.forEach((b, bi) => {
      if (b.type === 'bullets' || b.type === 'numbered') {
        (b.items || []).forEach((it, ii) => {
          if (String(it).toLowerCase().includes(needle)) ops.push({ op: 'remove_bullet', block: bi, item: ii });
        });
      } else if (typeof b.text === 'string' && b.text.toLowerCase().includes(needle)) {
        ops.push({ op: 'remove_block', block: bi });
      }
    });
    if (ops.length) return applyBlockOperations(blocks, ops);
  }

  return null;
}

function formatIndexedBlocks(blocks, maxChars = 22000) {
  const lines = [];
  let len = 0;
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    let entry = '';
    if (b.type === 'heading') entry = `[B${i}] HEADING(${b.level || 1}): ${b.text}`;
    else if (b.type === 'paragraph' || b.type === 'callout' || b.type === 'code')
      entry = `[B${i}] ${b.type.toUpperCase()}: ${b.text}`;
    else if (b.type === 'bullets' || b.type === 'numbered')
      entry = `[B${i}] ${b.type.toUpperCase()}:\n${(b.items || []).map((it, j) => `  [${j}] ${it}`).join('\n')}`;
    else if (b.type === 'table')
      entry = `[B${i}] TABLE (${(b.columns || []).join(' | ')}, ${(b.rows || []).length} rows)`;
    else continue;
    if (len + entry.length > maxChars) {
      lines.push(`... (${blocks.length - i} more blocks omitted for brevity)`);
      break;
    }
    lines.push(entry);
    len += entry.length + 1;
  }
  return lines.join('\n');
}

/**
 * Edit ANY uploaded textual document (PDF, Word, Markdown, TXT, HTML, PPTX),
 * optionally referencing points from other attached documents (e.g., copy from Word → PDF).
 */
export async function editDocumentBlocks({
  doc,
  referenceDocs = [],
  instruction,
  completeJSON,
  chat,
  signal,
}) {
  const blocks = extractEditableBlocks(doc);
  if (!blocks.length) {
    throw new DocIntelError('EMPTY_DOCUMENT', `"${doc.name}" has no editable text content.`);
  }

  // 1. Fast deterministic path when instruction is unambiguous
  const fast = tryDeterministicBlockEdit(blocks, instruction, referenceDocs.length > 0);
  if (fast && fast.applied > 0) {
    return {
      blocks: fast.blocks,
      preview: fast.preview,
      notes: ['Saved as a new edited file; the original upload is unchanged.'],
    };
  }

  // 2. Fast structured block-patch via completeJSON (think=false, preserves all untouched sections!)
  const indexedTarget = formatIndexedBlocks(blocks);
  const refSection = referenceDocs.length
    ? `\n\nREFERENCE DOCUMENTS (read-only sources you may copy/extract points from if requested):\n${referenceDocs
        .map((r) => `<reference name="${r.name}">\n${String(r.text || '').slice(0, 8000)}\n</reference>`)
        .join('\n\n')}`
    : '';

  if (completeJSON) {
    try {
      const raw = await completeJSON({
        system: `You edit an indexed document by emitting a JSON patch of operations. Untouched blocks stay completely intact.
Reply with JSON ONLY:
{
  "summary": ["short human-readable description of each change"],
  "operations": [
    {"op": "remove_bullet", "block": 2, "item": 1},
    {"op": "update_bullet", "block": 2, "item": 0, "text": "updated bullet"},
    {"op": "add_bullet", "block": 2, "text": "new bullet text"},
    {"op": "remove_block", "block": 4},
    {"op": "update_block", "block": 3, "text": "updated paragraph or heading text"},
    {"op": "replace_text", "find": "exact old phrase", "replace": "new phrase"},
    {"op": "insert_after", "afterBlock": 1, "block": {"type": "heading"|"paragraph"|"bullets"|"numbered"|"callout", "level"?: 2, "text"?: "...", "items"?: ["..."]}},
    {"op": "append_block", "block": {"type": "heading"|"paragraph"|"bullets"|"numbered"|"callout", ...}}
  ]
}
Rules:
- Use the EXACT block number [B#] and item index [#] shown in TARGET DOCUMENT.
- Do NOT rewrite or remove blocks the user did not ask to change.
- If the user asks to copy or add a point/section from a REFERENCE DOCUMENT, extract the exact content from the reference document and insert/add it into TARGET DOCUMENT.
- Do NOT include emojis or chat instructions in any added/updated text.`,
        prompt: `TARGET DOCUMENT (${doc.name}):\n${indexedTarget}${refSection}\n\nUSER EDIT INSTRUCTION:\n${instruction}`,
        signal,
        think: false,
        temperature: 0.1,
        numPredict: 2400,
        timeoutMs: 90_000,
      });

      const ops = Array.isArray(raw?.operations) ? raw.operations : [];
      if (ops.length) {
        const res = applyBlockOperations(blocks, ops);
        if (res.applied > 0) {
          const summary = Array.isArray(raw.summary) && raw.summary.length ? raw.summary : res.preview;
          return {
            blocks: res.blocks,
            preview: summary.slice(0, 12),
            notes: ['Saved as a new edited file; the original upload is unchanged.'],
          };
        }
      }
    } catch (error) {
      if (signal?.aborted) throw error;
    }
  }

  // 3. Fallback: clean Markdown rewrite via ctx.chat (for complex prose edits or if JSON patch returned 0 ops)
  if (chat) {
    const rewritten = await chat([
      {
        role: 'system',
        content:
          'Apply the user edit instruction to the TARGET DOCUMENT and output the complete updated document in clean Markdown. Keep all untouched sections intact. Do NOT add emojis, citation tags, or chat explanations — output ONLY the updated document content.',
      },
      {
        role: 'user',
        content: `TARGET DOCUMENT (${doc.name}):\n${String(doc.text || '').slice(0, 18000)}${refSection}\n\nUSER EDIT INSTRUCTION:\n${instruction}`,
      },
    ]);
    const nextBlocks = parseRichBlocks(rewritten, { stripChatUi: true });
    if (nextBlocks.length) {
      return {
        blocks: nextBlocks,
        preview: [`Applied requested edit to ${doc.name}.`],
        notes: ['Saved as a new edited file; the original upload is unchanged.'],
      };
    }
  }

  throw new DocIntelError(
    'EDIT_FAILED',
    'Could not apply that edit automatically. Try stating the exact point to remove or add, or ensure Ollama is running.',
    { status: 422 },
  );
}
