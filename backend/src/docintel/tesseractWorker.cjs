'use strict';

const path = require('node:path');
const { parentPort } = require('node:worker_threads');
const { createRequire } = require('node:module');

const tesseractPkgPath = require.resolve('tesseract.js/package.json');
const tesseractDir = path.dirname(tesseractPkgPath);
const tesseractRequire = createRequire(tesseractPkgPath);

const worker = require(path.join(tesseractDir, 'src', 'worker-script'));
const gunzip = require(path.join(tesseractDir, 'src', 'worker-script', 'node', 'gunzip'));
const cache = require(path.join(tesseractDir, 'src', 'worker-script', 'node', 'cache'));
const { simd } = tesseractRequire('wasm-feature-detect');
const OEM = require(path.join(tesseractDir, 'src', 'constants', 'OEM'));

const fetch = global.fetch || tesseractRequire('node-fetch');

let TesseractCore = null;

/**
 * Safe Node WASM core loader for tesseract.js-core@7.x.
 *
 * Two upstream bugs in tesseract.js 7.0.0 / tesseract.js-core 7.0.0 crash Node 24+:
 *   1. `tesseract-core-relaxedsimd*.wasm` aborts with
 *      `missing function: _ZN9tesseract13DotProductSSEEPKfS1_i` whenever V8 advertises
 *      WASM relaxed-SIMD support (Node 24+).
 *   2. `worker-script/index.js` passes boolean `lstmOnly` as the first argument to
 *      `getCore`, while the built-in `node/getCore.js` compares it to numeric OEM values.
 *
 * Loading standard SIMD (with scalar fallback) avoids the broken relaxed-SIMD build while
 * keeping fast LSTM OCR fully offline.
 */
const getCore = async (lstmOnlyOrOem, _corePath, res) => {
  if (TesseractCore === null) {
    const statusText = 'loading tesseract core';
    const simdSupport = await simd().catch(() => false);
    const useLstm =
      typeof lstmOnlyOrOem === 'boolean'
        ? lstmOnlyOrOem
        : [OEM.DEFAULT, OEM.LSTM_ONLY].includes(lstmOnlyOrOem);

    res.progress({ status: statusText, progress: 0 });
    if (simdSupport) {
      TesseractCore = tesseractRequire(
        useLstm
          ? 'tesseract.js-core/tesseract-core-simd-lstm'
          : 'tesseract.js-core/tesseract-core-simd',
      );
    } else {
      TesseractCore = tesseractRequire(
        useLstm ? 'tesseract.js-core/tesseract-core-lstm' : 'tesseract.js-core/tesseract-core',
      );
    }
    res.progress({ status: statusText, progress: 1 });
  }
  return TesseractCore;
};

parentPort.on('message', (packet) => {
  worker.dispatchHandlers(packet, (obj) => parentPort.postMessage(obj));
});

worker.setAdapter({
  getCore,
  gunzip,
  fetch,
  ...cache,
});
