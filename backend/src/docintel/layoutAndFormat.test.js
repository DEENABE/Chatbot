// node --test backend/src/docintel/layoutAndFormat.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import { toDocx, computeColumnShares } from '../fileagent/documents.js';
import { blocksToHtml } from './generation.js';
import { documentBlocks, convertDocument } from './conversion.js';
import { verifyOutput } from './verify.js';

const WIDE_COLS = ['Name', 'Email', 'Phone', 'Address', 'Company', 'Text', 'Description', 'Job Title'];
const WIDE_ROWS = Array.from({ length: 50 }, (_, i) => [
  `Aaliyah Abbott ${i}`,
  'kiarra.beahan@yahoo.com',
  '(828) 434-7102',
  '920 Skiles Park Apt. 500 East Haileyshire, DE 06390-7923',
  'Flatley, Baumbach and Daniel',
  'Molestiae quia atque totam nihil. Iste dolorum vitae in voluptatem ducimus. Ea occaecati voluptatem nostrum sequi molestias quia.',
  'Doloribus non ipsam et ut repellat ut qui. Facilis nihil temporibus et ut ut quisquam nesciunt. Vero veritatis molestias et.',
  'Extruding Machine Operator',
]);

test('computeColumnShares gives wide text columns significantly more width than short columns', () => {
  const { shares } = computeColumnShares(WIDE_COLS, WIDE_ROWS);
  assert.equal(shares.length, WIDE_COLS.length);
  const sum = shares.reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sum - 1) < 1e-6);
  // Text (idx 5) and Description (idx 6) must be > 2x wider than Phone (idx 2)
  assert.ok(shares[5] > shares[2] * 2, `Text share ${shares[5]} should be > 2x Phone ${shares[2]}`);
  assert.ok(shares[6] > shares[2] * 2, `Description share ${shares[6]} should be > 2x Phone ${shares[2]}`);
});

test('toDocx switches wide tables to A4 Landscape with fixed proportional grid and top alignment', async () => {
  const buf = toDocx({ title: '13mb', blocks: [{ type: 'table', columns: WIDE_COLS, rows: WIDE_ROWS }] });
  const zip = await JSZip.loadAsync(buf);
  const xml = await zip.file('word/document.xml').async('string');
  assert.match(xml, /w:orient="landscape"/);
  assert.match(xml, /w:tblW w:w="15704" w:type="dxa"/);
  assert.match(xml, /w:tblLayout w:type="fixed"/);
  assert.match(xml, /w:vAlign w:val="top"/);
  const gridCols = [...xml.matchAll(/<w:gridCol w:w="(\d+)"\/>/g)].map((m) => Number(m[1]));
  assert.equal(gridCols.length, WIDE_COLS.length);
  assert.equal(gridCols.reduce((a, b) => a + b, 0), 15704);
  assert.ok(gridCols[5] > gridCols[2] * 2);
});

test('blocksToHtml emits A4 landscape, colgroup proportional widths, and clean word wrapping', () => {
  const html = blocksToHtml({ title: '13mb', blocks: [{ type: 'table', columns: WIDE_COLS, rows: WIDE_ROWS }] });
  assert.match(html, /size:\s*A4 landscape/);
  assert.match(html, /<colgroup>/);
  assert.match(html, /table-layout:\s*fixed/);
  assert.match(html, /overflow-wrap:\s*break-word/);
});

test('documentBlocks caps massive visual tables at 1000 rows so PDF/DOCX never hangs Edge/Chrome', () => {
  const bigDoc = {
    kind: 'spreadsheet',
    tables: [
      {
        name: 'Worksheet',
        columns: ['Name', 'Phone'],
        rows: Array.from({ length: 5000 }, (_, i) => ({ ref: i + 2, values: [`P${i}`, `555-${i}`] })),
      },
    ],
  };
  const blocks = documentBlocks(bigDoc);
  const table = blocks.find((b) => b.type === 'table');
  const note = blocks.find((b) => b.type === 'paragraph');
  assert.equal(table.rows.length, 1000);
  assert.match(note.text, /Showing first 1,000 of 5,000 rows/);
});

test('wide 8-column spreadsheet -> PDF passes verifyOutput even when table cells wrap across lines', async () => {
  const doc = {
    name: '13mb.xlsx',
    ext: '.xlsx',
    kind: 'spreadsheet',
    text: 'Sheet: Worksheet\nName\tEmail\tPhone\tAddress\tCompany\tText\tDescription\tJob Title\n',
    tables: [
      {
        name: 'Worksheet',
        columns: WIDE_COLS,
        rows: [
          {
            ref: 2,
            values: [
              'Norene Schulist',
              'travis.lehner@gottlieb.net',
              '(828) 434-7102',
              '920 Skiles Park Apt. 500 East Haileyshire, DE 06390-7923',
              'Flatley, Baumbach and Daniel',
              'Molestiae quia atque totam nihil. Iste dolorum vitae in voluptatem ducimus. Ea occaecati voluptatem nostrum sequi molestias quia.',
              'Doloribus non ipsam et ut repellat ut qui. Facilis nihil temporibus et ut ut quisquam nesciunt. Vero veritatis molestias et.',
              'Extruding Machine Operator',
            ],
          },
          ...WIDE_ROWS.slice(0, 15).map((values, i) => ({ ref: i + 3, values })),
        ],
      },
    ],
  };
  const [file] = await convertDocument({ doc, target: 'pdf', soffice: null });
  assert.equal(file.ext, 'pdf');
  const check = await verifyOutput(file.buffer, 'pdf', file.expectations);
  assert.equal(check.ok, true, JSON.stringify(check.checks));
});
