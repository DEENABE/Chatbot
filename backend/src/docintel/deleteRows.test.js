import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { parseDocument } from './parser.js';
import { executeTask, routeTask } from './agent.js';
import { shiftFormulaRows } from './edit.js';

async function makeInventoryWorkbook(dir) {
  const file = path.join(dir, 'Inventory-Records-Sample-Data.xlsx');
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Inventory Records Data');
  ws.addRow([
    'Product ID',
    'Product Name',
    'Opening Stock',
    'Purchase/ Stock in',
    'Number of Units Sold',
    'Hand-In- Stock',
    'Cost Price Per Unit (USD)',
    'Cost Price Total (USD)',
  ]);
  const items = [
    ['P109', 'Router', 38, 20, 10, 68],
    ['P110', 'Webcam', 40, 20, 10, 60],
    ['P111', 'Tablet', 41, 20, 10, 70],
    ['P112', 'Charger', 42, 20, 10, 71],
  ];
  items.forEach(([id, name, open, buy, sold, cost], i) => {
    const r = i + 2;
    ws.addRow([id, name, open, buy, sold, null, cost, null]);
    ws.getCell(`F${r}`).value = { formula: `C${r}+D${r}-E${r}`, result: open + buy - sold };
    ws.getCell(`H${r}`).value = { formula: `F${r}*G${r}`, result: (open + buy - sold) * cost };
  });
  await wb.xlsx.writeFile(file);
  const doc = await parseDocument(file, 'Inventory-Records-Sample-Data.xlsx');
  doc.id = 'd1';
  doc.original = { path: file };
  return doc;
}

test('shiftFormulaRows updates cell and range references when rows are deleted', () => {
  assert.equal(shiftFormulaRows('F5*G5', [3]).formula, 'F4*G4');
  assert.equal(shiftFormulaRows('F2*G2', [3]).formula, 'F2*G2');
  assert.deepEqual(shiftFormulaRows('SUM(H2:H5)', [3]), {
    formula: 'SUM(H2:H4)',
    changed: true,
    shrunk: true,
    broken: false,
  });
  assert.equal(shiftFormulaRows('H3', [3]).formula, '#REF!');
  assert.equal(shiftFormulaRows('LOG10(A5)+"A5"', [3]).formula, 'LOG10(A4)+"A5"');
});

test('delete row requests route to a delete_rows edit and produce a verified xlsx without the row', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'docintel-del-'));
  try {
    const doc = await makeInventoryWorkbook(dir);
    const docs = [doc];
    for (const msg of [
      'elete p110 add give excel format',
      'delete p110',
      'now give new excel sheet after delete p110',
    ]) {
      const task = routeTask(msg, docs);
      assert.equal(task?.action, 'edit', msg);
      assert.equal(task?.edit?.kind, 'delete_rows', msg);
      assert.deepEqual(task?.edit?.values, ['p110'], msg);
    }

    const saved = [];
    const res = await executeTask(routeTask('delete p110', docs), docs, {
      userId: 'u',
      soffice: null,
      results: { put: () => 'r1' },
      outputs: {
        save: async (_u, name, buffer) => {
          saved.push({ name, buffer });
          return { id: 'o1', name, size: buffer.length };
        },
      },
    });
    assert.equal(res.status, 'ok');
    assert.match(res.markdown, /Deleted 1 row/);
    assert.match(res.markdown, /Data rows: 4 → 3/);
    assert.equal(saved.length, 1);

    const out = new ExcelJS.Workbook();
    await out.xlsx.load(saved[0].buffer);
    const ws = out.getWorksheet('Inventory Records Data');
    const ids = [2, 3, 4].map((r) => ws.getCell(`A${r}`).value);
    assert.deepEqual(ids, ['P109', 'P111', 'P112']);
    assert.equal(ws.getCell('H3').value.formula, 'F3*G3');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
