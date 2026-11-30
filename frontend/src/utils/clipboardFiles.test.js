import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractClipboardFiles,
  extractDataUrlImageFromHtml,
  ensurePastedFileName,
} from './clipboardFiles.js';

function makeClipboard({ items = [], files = [], text = '', html = '' } = {}) {
  return {
    items,
    files,
    getData: (type) => (type === 'text/plain' ? text : type === 'text/html' ? html : ''),
  };
}

test('extractClipboardFiles detects pasted screenshots and assigns unique filenames', () => {
  const png1 = new File([new Uint8Array([1, 2, 3, 4])], 'image.png', { type: 'image/png' });
  const png2 = new File([new Uint8Array([5, 6, 7, 8])], 'image.png', { type: 'image/png' });
  const r1 = extractClipboardFiles(
    makeClipboard({ items: [{ kind: 'file', getAsFile: () => png1 }] }),
  );
  const r2 = extractClipboardFiles(
    makeClipboard({ items: [{ kind: 'file', getAsFile: () => png2 }] }),
  );
  assert.equal(r1.shouldPreventDefault, true);
  assert.equal(r1.files.length, 1);
  assert.match(r1.files[0].name, /^pasted-image-\d{6}-\d+\.png$/);
  assert.notEqual(r1.files[0].name, r2.files[0].name);
});

test('extractClipboardFiles attaches copied document files from File Explorer', () => {
  const pdf = new File([new Uint8Array([37, 80, 68, 70])], 'Quarterly_Report.pdf', {
    type: 'application/pdf',
  });
  const res = extractClipboardFiles(
    makeClipboard({
      items: [{ kind: 'file', getAsFile: () => pdf }],
      text: 'Quarterly_Report.pdf',
    }),
  );
  assert.equal(res.shouldPreventDefault, true);
  assert.equal(res.files.length, 1);
  assert.equal(res.files[0].name, 'Quarterly_Report.pdf');
});

test('extractClipboardFiles preserves normal Word/Excel rich-text paste when text accompanies preview image', () => {
  const preview = new File([new Uint8Array([1, 2, 3, 4])], 'image.png', { type: 'image/png' });
  const res = extractClipboardFiles(
    makeClipboard({
      items: [{ kind: 'file', getAsFile: () => preview }],
      text: 'Department\tBudget\nEngineering\t120000',
    }),
  );
  assert.equal(res.shouldPreventDefault, false);
  assert.equal(res.files.length, 0);
});

test('extractClipboardFiles decodes inline HTML base64 images when no file item exists', () => {
  const b64 = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString('base64');
  const html = `<html><body><img src="data:image/png;base64,${b64}" /></body></html>`;
  const res = extractClipboardFiles(makeClipboard({ html }));
  assert.equal(res.shouldPreventDefault, true);
  assert.equal(res.files.length, 1);
  assert.equal(res.files[0].type, 'image/png');
  assert.ok(extractDataUrlImageFromHtml(html));
  assert.match(
    ensurePastedFileName(new File([new Uint8Array([1, 2])], '', { type: 'image/jpeg' })).name,
    /^pasted-image-\d{6}-\d+\.jpg$/,
  );
});
