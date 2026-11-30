import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import ExcelJS from 'exceljs';
import { runDocumentIntelligence, routeTask } from './agent.js';
import { parseDocument } from './parser.js';
import { renderDocument } from './generation.js';
import { OutputStore } from '../fileagent/outputs.js';
import { parseSpreadsheetEditRequest, selectEditTarget } from './editParser.js';

async function makeTempXlsx(dir, filename = 'sales.xlsx') {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Sales');
  ws.addRow(['Item', 'Amount', 'Status', 'Notes']);
  ws.addRow(['Laptop', 1000, 'Paid', 'Urgent']);
  ws.addRow(['Mouse', 50, 'Cancelled', 'Duplicate']);
  ws.addRow(['Monitor', 400, 'Paid', 'Office']);
  const filePath = path.join(dir, filename);
  await wb.xlsx.writeFile(filePath);
  const parsed = await parseDocument(filePath, filename);
  return { ...parsed, id: 'sheet-1', original: { path: filePath } };
}

test('Excel compound edit: delete column, add formula column, create blank column in one request', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'chanakya-xlsx-edit-'));
  try {
    const doc = await makeTempXlsx(tmp);
    const outputs = new OutputStore(tmp);
    const res = await runDocumentIntelligence({
      message:
        'generate new excel delete column Notes add column Tax = Amount * 0.18 create column Remarks',
      userId: 'u1',
      documentIds: [doc.id],
      emit: () => {},
      status: () => {},
      deps: { loadDocuments: async () => [doc], outputs },
    });
    assert.ok(res?.content?.includes('#chanakya-output='), `Expected download link, got: ${res?.content}`);
    const outId = res.content.match(/#chanakya-output=([a-f0-9-]+)/i)?.[1];
    assert.ok(outId);
    const stored = await outputs.get('u1', outId);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(stored.path);
    const ws = wb.getWorksheet('Sales');
    const headers = ws.getRow(1).values.slice(1);
    assert.deepEqual(headers, ['Item', 'Amount', 'Status', 'Tax', 'Remarks']);
    assert.equal(ws.getCell('D2').value.formula, 'B2*0.18');
    assert.equal(ws.getCell('D2').result, 180);
    assert.equal(ws.getCell('D4').result, 72);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});

test('Excel edit: rename column, delete rows by condition, update cell, add row, and add total row', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'chanakya-xlsx-ops-'));
  try {
    const doc = await makeTempXlsx(tmp);
    const outputs = new OutputStore(tmp);
    const res = await runDocumentIntelligence({
      message:
        'delete rows where Status = Cancelled; rename column Item to Product; add row Product=Keyboard, Amount=100, Status=Paid, Notes=New; add total row',
      userId: 'u1',
      documentIds: [doc.id],
      emit: () => {},
      status: () => {},
      deps: { loadDocuments: async () => [doc], outputs },
    });
    assert.ok(res?.content?.includes('#chanakya-output='), `Expected download link, got: ${res?.content}`);
    const outId = res.content.match(/#chanakya-output=([a-f0-9-]+)/i)?.[1];
    const stored = await outputs.get('u1', outId);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(stored.path);
    const ws = wb.getWorksheet('Sales');
    assert.equal(ws.getCell('A1').value, 'Product');
    // 1 header + 2 surviving rows (Laptop, Monitor) + 1 added row (Keyboard) + 1 Total row = 5 rows
    assert.equal(ws.rowCount, 5);
    assert.equal(ws.getCell('A4').value, 'Keyboard');
    assert.equal(ws.getCell('B5').result, 1500);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});

test('Generate brand-new Excel from scratch with explicit columns works without LLM', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'chanakya-new-xlsx-'));
  try {
    const outputs = new OutputStore(tmp);
    const res = await runDocumentIntelligence({
      message: 'generate new excel for Employee Tracker with columns ID, Name, Department, Salary, Status',
      userId: 'u1',
      documentIds: [],
      emit: () => {},
      status: () => {},
      deps: { loadDocuments: async () => [], outputs },
    });
    assert.ok(res?.content?.includes('#chanakya-output='), `Expected download link, got: ${res?.content}`);
    const outId = res.content.match(/#chanakya-output=([a-f0-9-]+)/i)?.[1];
    const stored = await outputs.get('u1', outId);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(stored.path);
    const headers = wb.worksheets[0].getRow(1).values.slice(1);
    assert.deepEqual(headers, ['ID', 'Name', 'Department', 'Salary', 'Status']);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});

test('Edit Word (.docx): remove point 2 from uploaded Word document cleanly', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'chanakya-word-edit-'));
  try {
    const { buffer } = await renderDocument('docx', {
      title: 'Office Rules',
      blocks: [
        { type: 'heading', level: 1, text: 'Guidelines' },
        {
          type: 'bullets',
          items: [
            'Arrive on time for morning standup',
            'Legacy fax protocol must be signed daily',
            'Lock workstations before leaving your desk',
          ],
        },
      ],
    });
    const docxPath = path.join(tmp, 'rules.docx');
    await fs.writeFile(docxPath, buffer);
    const parsed = await parseDocument(docxPath, 'rules.docx');
    const doc = { ...parsed, id: 'word-1', original: { path: docxPath } };
    const outputs = new OutputStore(tmp);

    const res = await runDocumentIntelligence({
      message: 'remove point 2 form this word',
      userId: 'u1',
      documentIds: [doc.id],
      emit: () => {},
      status: () => {},
      deps: { loadDocuments: async () => [doc], outputs },
    });
    assert.ok(res?.content?.includes('#chanakya-output='), `Expected download link, got: ${res?.content}`);
    const outId = res.content.match(/#chanakya-output=([a-f0-9-]+)/i)?.[1];
    const stored = await outputs.get('u1', outId);
    const reopened = await parseDocument(stored.path, stored.name);
    assert.ok(reopened.text.includes('Arrive on time'), 'point 1 preserved');
    assert.ok(!reopened.text.includes('Legacy fax protocol'), 'point 2 removed');
    assert.ok(reopened.text.includes('Lock workstations'), 'point 3 preserved');
  } finally {
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});

test('Edit PDF & Cross-doc transfer: add point from Word doc into uploaded PDF (real PDF rendering)', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'chanakya-pdf-edit-'));
  try {
    const pdfDoc = {
      id: 'pdf-1',
      name: 'handbook.pdf',
      ext: '.pdf',
      kind: 'pdf',
      pages: [
        {
          number: 1,
          text: '# Security Handbook\n\n- Use strong passwords on all accounts\n- Report phishing emails immediately',
        },
      ],
      text: 'Security Handbook\n- Use strong passwords on all accounts\n- Report phishing emails immediately',
      tables: [],
      warnings: [],
    };
    const wordDoc = {
      id: 'word-1',
      name: 'addendum.docx',
      ext: '.docx',
      kind: 'word',
      blocks: [
        { type: 'heading', level: 1, text: 'New VPN Requirement' },
        { type: 'list', items: ['Connect via company VPN before accessing internal portals'] },
      ],
      text: 'New VPN Requirement\nConnect via company VPN before accessing internal portals',
      tables: [],
      warnings: [],
    };

    // Confirm cross-document target selection picks PDF as target and Word as reference
    const sel = selectEditTarget('add the VPN point from this word to that pdf', [wordDoc, pdfDoc]);
    assert.equal(sel.target.id, 'pdf-1');
    assert.equal(sel.references[0].id, 'word-1');

    const outputs = new OutputStore(tmp);
    const res = await runDocumentIntelligence({
      message: 'add the VPN point from this word to that pdf',
      userId: 'u1',
      documentIds: [wordDoc.id, pdfDoc.id],
      emit: () => {},
      status: () => {},
      deps: {
        loadDocuments: async () => [wordDoc, pdfDoc],
        outputs,
        completeJSON: async () => ({
          summary: ['Added VPN requirement from addendum.docx to handbook.pdf'],
          operations: [
            {
              op: 'add_bullet',
              block: 1,
              text: 'Connect via company VPN before accessing internal portals',
            },
          ],
        }),
      },
    });
    assert.ok(res?.content?.includes('#chanakya-output='), `Expected PDF download link, got: ${res?.content}`);
    const outId = res.content.match(/#chanakya-output=([a-f0-9-]+)/i)?.[1];
    const stored = await outputs.get('u1', outId);
    assert.ok(stored.name.endsWith('.pdf'));
    const reopened = await parseDocument(stored.path, stored.name);
    assert.ok(reopened.text.includes('Use strong passwords'), 'existing PDF point preserved');
    assert.ok(reopened.text.includes('company VPN'), 'new point from Word added to PDF');
  } finally {
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});

test('parseSpreadsheetEditRequest parses column-to-constant and default-value columns cleanly', () => {
  const cols = ['Name', 'Price', 'Qty', 'Notes'];
  const types = ['text', 'number', 'number', 'text'];
  const p1 = parseSpreadsheetEditRequest('add column Status = Active', cols, types);
  assert.equal(p1.kind, 'add_columns');
  assert.equal(p1.columns[0].name, 'Status');
  assert.equal(p1.columns[0].defaultValue, 'Active');

  const p2 = parseSpreadsheetEditRequest('delete column Notes and add column Total = Price * Qty', cols, types);
  assert.equal(p2.kind, 'plan');
  assert.equal(p2.operations.length, 2);
  assert.equal(p2.operations[0].kind, 'delete_columns');
  assert.equal(p2.operations[1].kind, 'formula_column');
});

test('routeTask routes PDF single-doc edit and Excel delete/add/create column edits cleanly', () => {
  const pdfDoc = { id: 'p1', name: 'guide.pdf', ext: '.pdf', kind: 'pdf', tables: [], text: 'hello' };
  const t1 = routeTask('edit this pdf remove point 2', [pdfDoc]);
  assert.equal(t1?.action, 'edit');
  assert.equal(t1?.edit?.kind, 'doc_edit');
  assert.equal(t1?.output, 'pdf');

  const xlsxDoc = {
    id: 'x1',
    name: 'data.xlsx',
    ext: '.xlsx',
    kind: 'spreadsheet',
    tables: [{ name: 'Sheet1', columns: ['ID', 'Name', 'Notes'], rows: [{ ref: 2, values: [1, 'A', 'x'] }] }],
    text: '',
  };
  const t2 = routeTask('delete column Notes and create column Department', [xlsxDoc]);
  assert.equal(t2?.action, 'edit');
  assert.equal(t2?.edit?.kind, 'plan');
});
