/**
 * Worker thread for the explicit admin retrain operation, so training (a few seconds of CPU) never blocks the
 * Express event loop. Receives already-merged rows (base dataset + VERIFIED feedback); returns the model document.
 */
import { parentPort, workerData } from 'node:worker_threads';
import { trainIntentModel } from './train.js';

try {
  const { rows, challenge, version } = workerData;
  const { model, report } = trainIntentModel({ rows, challenge, version });
  parentPort.postMessage({
    ok: true,
    model,
    summary: {
      bestC: report.bestC,
      thresholds: report.thresholds,
      validation: { accuracy: report.validation.accuracy, macroF1: report.validation.macroF1 },
      test: report.test ? { accuracy: report.test.accuracy, macroF1: report.test.macroF1 } : null,
    },
  });
} catch (error) {
  parentPort.postMessage({ ok: false, error: error.message });
}
