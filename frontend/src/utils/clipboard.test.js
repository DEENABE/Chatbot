import test from 'node:test';
import assert from 'node:assert/strict';
import { copyText, markdownToPlainText } from './clipboard.js';

const fakeDocument = (result) => {
  const calls = { appended: 0, removed: 0, command: null, value: null };
  const document = {
    activeElement: null,
    body: { appendChild: () => (calls.appended += 1) },
    createElement: () => ({
      value: '',
      style: {},
      setAttribute() {},
      select() {
        calls.value = this.value;
      },
      remove: () => (calls.removed += 1),
    }),
    execCommand: (command) => {
      calls.command = command;
      return result;
    },
  };
  return { document, calls };
};

test('Electron copies through the main-process clipboard first', async () => {
  const seen = [];
  const ok = await copyText('hello', {
    electronAPI: { copyText: async (text) => (seen.push(text), true) },
    clipboard: { writeText: async () => assert.fail('web clipboard should not be needed') },
    document: undefined,
  });
  assert.equal(ok, true);
  assert.deepEqual(seen, ['hello']);
});

test('a refused navigator.clipboard falls back to a textarea copy', async () => {
  const { document, calls } = fakeDocument(true);
  const ok = await copyText('answer text', {
    electronAPI: undefined,
    clipboard: { writeText: async () => Promise.reject(new Error('NotAllowedError')) },
    document,
  });
  assert.equal(ok, true);
  assert.equal(calls.command, 'copy');
  assert.equal(calls.value, 'answer text');
  assert.equal(calls.removed, 1, 'the helper textarea is cleaned up');
});

test('a failing IPC still tries the web clipboard', async () => {
  const written = [];
  const ok = await copyText('x', {
    electronAPI: { copyText: async () => Promise.reject(new Error('no handler')) },
    clipboard: { writeText: async (text) => written.push(text) },
    document: undefined,
  });
  assert.equal(ok, true);
  assert.deepEqual(written, ['x']);
});

test('reports failure when every method fails, and never copies empty text', async () => {
  const { document } = fakeDocument(false);
  assert.equal(
    await copyText('x', { electronAPI: undefined, clipboard: undefined, document }),
    false,
  );
  assert.equal(
    await copyText('', {
      electronAPI: { copyText: async () => assert.fail('nothing to copy') },
      clipboard: undefined,
      document: undefined,
    }),
    false,
  );
});

test('Markdown answers are copied as plain text', () => {
  const markdown = [
    '## Steps',
    '',
    '1. Open **Settings** [Source 1]',
    '* Click *Network* and `Wi-Fi`',
    '',
    '> Note: see [the guide](https://example.test/guide).',
    '',
    '```powershell',
    'Get-NetAdapter',
    '```',
  ].join('\n');
  assert.equal(
    markdownToPlainText(markdown),
    [
      'Steps',
      '',
      '1. Open Settings',
      '- Click Network and Wi-Fi',
      '',
      'Note: see the guide (https://example.test/guide).',
      '',
      'Get-NetAdapter',
    ].join('\n'),
  );
  assert.equal(markdownToPlainText('2 * 3 * 4 = 24'), '2 * 3 * 4 = 24');
  assert.equal(markdownToPlainText('snake_case_name'), 'snake_case_name');
});
