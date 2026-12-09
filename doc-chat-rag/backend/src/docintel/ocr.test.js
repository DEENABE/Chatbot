import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ocrImageBuffer, localOcrLanguages, terminateOcr } from './ocr.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ocrDir = path.resolve(__dirname, '../../storage/ocr');

after(async () => {
  await terminateOcr();
});

test('ocrImageBuffer handles corrupt image bytes without uncaughtException and recovers', async () => {
  const langs = localOcrLanguages(ocrDir);
  assert.ok(langs.includes('eng'), 'expected bundled eng.traineddata[.gz] in storage/ocr');

  let uncaught = null;
  const onUncaught = (err) => {
    uncaught = err;
  };
  process.once('uncaughtException', onUncaught);

  try {
    await assert.rejects(
      () => ocrImageBuffer(Buffer.from('not-a-valid-image-payload'), { langDir: ocrDir }),
      /Error|read|image/i,
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(uncaught, null, 'corrupt OCR input must never trigger an uncaughtException');
  } finally {
    process.removeListener('uncaughtException', onUncaught);
  }
});

test('ocrImageBuffer recognizes a real image without relaxed-SIMD WASM abort', async (t) => {
  const langs = localOcrLanguages(ocrDir);
  if (!langs.includes('eng')) return t.skip('no eng traineddata present');

  const fixturePath = path.resolve(__dirname, '../../../../backend/test/fixtures/docintel/scanned-invoice.jpg');
  if (!fs.existsSync(fixturePath)) return t.skip('scanned-invoice.jpg fixture not found');

  const bytes = fs.readFileSync(fixturePath);
  const result = await ocrImageBuffer(bytes, { langDir: ocrDir });
  assert.equal(result.available, true);
  assert.equal(typeof result.text, 'string');
  assert.ok(result.text.length > 0, 'expected non-empty OCR text from scanned invoice fixture');
});
