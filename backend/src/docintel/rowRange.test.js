// node --test backend/src/docintel/rowRange.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { routeDocumentTask, parseRowRange } from './router.js';
import { executeTask } from './agent.js';

function makeDoc(rowCount = 600) {
  const rows = Array.from({ length: rowCount }, (_, i) => ({
    ref: i + 2,
    values: [
      `Person ${i + 1}`,
      `person${i + 1}@example.com`,
      `555-0100-${i + 1}`,
      `City ${i % 5}`,
    ],
  }));
  return {
    id: 'doc-1',
    name: '13mb.xlsx',
    kind: 'spreadsheet',
    tables: [
      {
        name: 'Worksheet',
        columns: ['Name', 'Email', 'Phone', 'City'],
        types: ['text', 'text', 'text', 'text'],
        rows,
        source: { kind: 'sheet', name: 'Worksheet' },
      },
    ],
  };
}

test('parseRowRange handles explicit and bare row ranges including typos', () => {
  assert.deepEqual(parseRowRange('list out 100 to 500'), { from: 100, to: 500 });
  assert.deepEqual(parseRowRange('list out only row 100 to 500'), { from: 100, to: 500 });
  assert.deepEqual(parseRowRange('fliter row 100 to 500'), { from: 100, to: 500 });
  assert.deepEqual(parseRowRange('rows 500 to 100'), { from: 100, to: 500 });
  assert.deepEqual(parseRowRange('between row 10 and 25'), { from: 10, to: 25 });
  // Year range on a table with a date column is not hijacked as row range
  assert.equal(
    parseRowRange('show 2018 to 2020', [{ types: ['text', 'date'] }]),
    null,
  );
  // Explicit "rows" keyword overrides year guard
  assert.deepEqual(
    parseRowRange('rows 2018 to 2020', [{ types: ['text', 'date'] }]),
    { from: 2018, to: 2020 },
  );
});

test('routeDocumentTask routes row range prompts to row_range and executeTask slices accurately', async () => {
  const doc = makeDoc(600);
  const ctxDocs = {
    documents: [
      {
        id: doc.id,
        name: doc.name,
        kind: doc.kind,
        tables: doc.tables.map((t) => ({ name: t.name, columns: t.columns, types: t.types })),
      },
    ],
  };

  for (const prompt of [
    'list out 100 to 500',
    'list out only row 100 to 500',
    'fliter row 100 to 500',
  ]) {
    const task = routeDocumentTask(prompt, ctxDocs);
    assert.equal(task?.action, 'row_range', `expected row_range for "${prompt}"`);
    assert.deepEqual(task.rows, { from: 100, to: 500 });

    const stored = [];
    const res = await executeTask(task, [doc], {
      userId: 'u1',
      results: {
        put: (_u, payload) => {
          stored.push(payload);
          return 'res-1';
        },
      },
    });
    assert.equal(res.status, 'ok');
    assert.match(res.markdown, /Rows 100 to 500/);
    assert.match(res.markdown, /401 rows of 600/);
    assert.match(res.markdown, /Person 100/);
    assert.match(res.markdown, /Show all 401 rows/);
    assert.equal(stored.length, 1);
    assert.equal(stored[0].rows.length, 401);
    assert.equal(stored[0].rows[0][0], 'Person 100');
    assert.equal(stored[0].rows[400][0], 'Person 500');
  }
});

test('executeTask returns all 46 rows of a 46-row sheet without cutting off at 40', async () => {
  const doc = makeDoc(46);
  const task = { action: 'row_range', rows: { from: 1, to: 46 }, documents: [doc.id] };
  const res = await executeTask(task, [doc], { userId: 'u1' });
  assert.equal(res.status, 'ok');
  assert.match(res.markdown, /46 rows of 46/);
  assert.match(res.markdown, /Person 46/);
});
