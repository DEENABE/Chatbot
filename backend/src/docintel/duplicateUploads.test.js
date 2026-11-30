import test from 'node:test';
import assert from 'node:assert/strict';
import { routeTask } from './agent.js';

// Regression: uploading 13mb.xlsx twice into one chat made every request ask
// 'Both "Worksheet" and "Worksheet" have those columns. Which one should I use?'.
const columns = ['Name', 'Email', 'Phone', 'Address', 'Company', 'Job Title'];
const sheet = (name = 'Worksheet') => ({
  name,
  columns,
  rows: [{ ref: 2, values: ['Asha', 'a@x.in', '98400', 'Chennai', 'Acme', 'Engineer'] }],
});
const upload = (id, name, uploadedAt, sheetName) => ({
  id,
  name,
  kind: 'spreadsheet',
  uploadedAt,
  tables: [sheet(sheetName)],
});

const older = upload('old', '13mb.xlsx', '2026-11-25T12:09:59.974Z');
const newer = upload('new', '13mb.xlsx', '2026-11-25T12:24:29.952Z');

// The exact messages from that chat: two uploads now route like one upload (no question).
for (const message of ['list only phone details', 'phone details', '13mb worksheet only show names']) {
  test(`two uploads of one file route like one: "${message}"`, () => {
    const single = routeTask(message, [newer]) ?? null;
    for (const docs of [
      [older, newer],
      [newer, older],
    ]) {
      const task = routeTask(message, docs) ?? null;
      assert.notEqual(task?.action, 'clarify', task?.question);
      assert.deepEqual(task, single);
    }
  });
}

for (const message of ['show rows where Company is Acme', 'count rows where Company is Acme']) {
  test(`two uploads of one file use the newest copy: "${message}"`, () => {
    for (const docs of [
      [older, newer],
      [newer, older],
    ]) {
      const task = routeTask(message, docs);
      assert.notEqual(task?.action, 'clarify', task?.question);
      assert.deepEqual(task.documents, ['new']);
    }
  });
}

test('same sheet name in different files asks with the file names', () => {
  const task = routeTask('show rows where Company is Acme', [
    upload('a', 'customers.xlsx', '2026-11-25T10:00:00Z'),
    upload('b', 'suppliers.xlsx', '2026-11-25T11:00:00Z'),
  ]);
  assert.equal(task.action, 'clarify');
  assert.match(task.question, /"Worksheet" \(customers\.xlsx\) and "Worksheet" \(suppliers\.xlsx\)/);
  assert.deepEqual(task.options, ['Worksheet (customers.xlsx)', 'Worksheet (suppliers.xlsx)']);
});

test('naming one of two different files still picks that file', () => {
  const task = routeTask('show rows where Company is Acme in suppliers.xlsx', [
    upload('a', 'customers.xlsx', '2026-11-25T10:00:00Z'),
    upload('b', 'suppliers.xlsx', '2026-11-25T11:00:00Z'),
  ]);
  assert.notEqual(task?.action, 'clarify');
  assert.deepEqual(task.documents, ['b']);
});
