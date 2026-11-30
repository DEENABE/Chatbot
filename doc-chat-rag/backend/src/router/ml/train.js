#!/usr/bin/env node
/**
 * Offline training for the intent classifier. Never runs per query.
 *
 *   node src/router/ml/train.js [--version v2] [--out <dir>] [--no-activate] [--with-feedback]
 *
 * Pipeline (all CPU, deterministic):
 *   1. Model selection on the VALIDATION split: C in {0.1, 0.3, 1, 3} (TF-IDF fitted on train only).
 *   2. Calibration: 5-fold stratified CV over the training split (vectoriser AND SVM refitted per fold), Platt
 *      sigmoid per class fitted on the out-of-fold margins (CalibratedClassifierCV(method='sigmoid')).
 *   3. Final vectoriser + SVM fitted on the full training split.
 *   4. Thresholds chosen on VALIDATION from the calibrated probabilities (see chooseThresholds).
 *   5. Test-split metrics recorded in the model for reference; the test split never influenced 1-4.
 */
import { pathToFileURL } from 'node:url';
import { fitTfidf, compileTfidf, transform } from './tfidf.js';
import { fitLinearSvm, decisionFunction } from './linearSvm.js';
import { fitPlatt, stratifiedFolds, calibratedProbabilities } from './calibration.js';
import { serializeModel, loadClassifier } from './classifier.js';
import { classificationReport, calibrationReport, round, percentile } from './metrics.js';
import {
  loadDataset,
  loadChallenge,
  challengeTextSet,
  datasetStats,
  seededRandom,
  mergeVerifiedFeedback,
} from './dataset/datasetTools.js';
import { normalizeQuery } from '../services/queryNormalizer.js';
import crypto from 'node:crypto';

export const DEFAULT_TRAINING = Object.freeze({
  cGrid: [0.1, 0.3, 1, 3],
  folds: 5,
  seed: 7,
  tfidf: {},
  targetPrecisionHigh: 0.97,
  targetPrecisionMedium: 0.85,
});

function fitPipeline(rows, classes, C, tfidfOptions, seed) {
  const tfidfState = fitTfidf(
    rows.map((row) => row.text),
    tfidfOptions,
  );
  const compiled = compileTfidf(tfidfState);
  const X = rows.map((row) => transform(compiled, row.text));
  const svm = fitLinearSvm(
    X,
    rows.map((row) => row.intent),
    compiled.dimension,
    { C, classes, seed },
  );
  return { tfidfState, compiled, svm };
}
const margins = (pipeline, text) =>
  decisionFunction(pipeline.svm, transform(pipeline.compiled, text));
const argmax = (scores) => scores.reduce((best, value, i) => (value > scores[best] ? i : best), 0);

/**
 * Threshold selection on validation predictions (calibrated):
 *  - high: smallest probability t such that predictions with p >= t are correct at least targetPrecisionHigh of
 *    the time (and at least 20% of validation is accepted); otherwise 0.9.
 *  - medium: same with targetPrecisionMedium, floored at 0.35.
 *  - minMargin: a small fixed floor on top1 - top2 to catch near-ties.
 *  - minRawMax: OOD floor; the 2nd percentile of the unnormalised max sigmoid on validation rows the model got
 *    right (in-distribution rows rarely fall below it).
 */
export function chooseThresholds(validation, { targetPrecisionHigh, targetPrecisionMedium }) {
  const sorted = [...validation].sort((a, b) => b.probability - a.probability);
  const pick = (target, minShare, fallback) => {
    let correct = 0;
    let best = null;
    sorted.forEach((item, i) => {
      if (item.correct) correct += 1;
      const accepted = i + 1;
      if (correct / accepted >= target && accepted / sorted.length >= minShare)
        best = item.probability;
    });
    return best ?? fallback;
  };
  const high = Math.max(0.5, round(pick(targetPrecisionHigh, 0.2, 0.9), 3));
  const medium = Math.min(high, Math.max(0.35, round(pick(targetPrecisionMedium, 0.3, 0.5), 3)));
  const rawMaxCorrect = validation.filter((item) => item.correct).map((item) => item.rawMax);
  return {
    high,
    medium,
    minMargin: 0.1,
    minRawMax: round(percentile(rawMaxCorrect, 2), 3),
    minCoverage: 0.34,
  };
}

/**
 * @param {{rows:Array, challenge?:Array, version:string, options?:object, log?:Function}} input
 * @returns {{model:object, report:object}}
 */
export function trainIntentModel({ rows, challenge = [], version, options = {}, log = () => {} }) {
  const config = { ...DEFAULT_TRAINING, ...options };
  const train = rows.filter((row) => row.split === 'train');
  const validation = rows.filter((row) => row.split === 'validation');
  const test = rows.filter((row) => row.split === 'test');
  if (!train.length || !validation.length)
    throw new Error('training and validation splits are required');
  const classes = [...new Set(train.map((row) => row.intent))].sort();
  const started = Date.now();

  // 1. Model selection on validation.
  const selection = [];
  for (const C of config.cGrid) {
    const pipeline = fitPipeline(train, classes, C, config.tfidf, config.seed);
    const predicted = validation.map((row) => classes[argmax(margins(pipeline, row.text))]);
    const report = classificationReport(
      validation.map((row) => row.intent),
      predicted,
      classes,
    );
    selection.push({ C, macroF1: report.macroF1, accuracy: report.accuracy });
    log(`C=${C}: validation macroF1=${report.macroF1} accuracy=${report.accuracy}`);
  }
  const bestC = selection.reduce((best, item) =>
    item.macroF1 > best.macroF1 || (item.macroF1 === best.macroF1 && item.C < best.C) ? item : best,
  ).C;

  // 2. Cross-validated Platt calibration on the training split.
  const folds = stratifiedFolds(
    train.map((row) => row.intent),
    config.folds,
    seededRandom(config.seed),
  );
  const oof = new Array(train.length);
  for (let k = 0; k < config.folds; k++) {
    const fitRows = train.filter((_, i) => folds[i] !== k);
    const pipeline = fitPipeline(fitRows, classes, bestC, config.tfidf, config.seed);
    train.forEach((row, i) => {
      if (folds[i] === k) oof[i] = margins(pipeline, row.text);
    });
  }
  const calibrators = classes.map((name, c) =>
    fitPlatt(
      oof.map((scores) => scores[c]),
      train.map((row) => row.intent === name),
    ),
  );

  // 3. Final model on the full training split.
  const final = fitPipeline(train, classes, bestC, config.tfidf, config.seed);
  const draft = serializeModel({
    version,
    tfidf: final.tfidfState,
    svm: final.svm,
    calibrators,
    thresholds: null,
    metrics: null,
    training: null,
  });
  const draftClassifier = loadClassifier(draft);

  // 4. Thresholds from calibrated validation predictions.
  const validationPredictions = validation.map((row) => {
    const prediction = draftClassifier.predict(normalizeQuery(row.text));
    return { ...prediction, correct: prediction.intent === row.intent };
  });
  const thresholds = chooseThresholds(validationPredictions, config);

  // Uncalibrated reference: softmax-free "probability" = share of positive margins is meaningless, so report the
  // calibration of the calibrated model only, plus the raw-margin accuracy for transparency.
  const validationReport = classificationReport(
    validation.map((row) => row.intent),
    validationPredictions.map((p) => p.intent),
    classes,
  );
  const validationCalibration = calibrationReport(
    validation.map((row) => row.intent),
    validationPredictions,
    classes,
  );
  const testPredictions = test.map((row) => draftClassifier.predict(normalizeQuery(row.text)));
  const testReport = test.length
    ? classificationReport(
        test.map((row) => row.intent),
        testPredictions.map((p) => p.intent),
        classes,
      )
    : null;
  const testCalibration = test.length
    ? calibrationReport(
        test.map((row) => row.intent),
        testPredictions,
        classes,
      )
    : null;

  const datasetHash = crypto
    .createHash('sha256')
    .update(
      rows
        .map((row) => `${row.split}\t${row.intent}\t${row.text}`)
        .sort()
        .join('\n'),
    )
    .digest('hex');
  const model = serializeModel({
    version,
    tfidf: final.tfidfState,
    svm: final.svm,
    calibrators,
    thresholds,
    metrics: {
      validation: {
        accuracy: validationReport.accuracy,
        macroF1: validationReport.macroF1,
        ece: validationCalibration.ece,
        brier: validationCalibration.brier,
      },
      test: testReport
        ? {
            accuracy: testReport.accuracy,
            macroF1: testReport.macroF1,
            ece: testCalibration.ece,
            brier: testCalibration.brier,
          }
        : null,
    },
    training: {
      C: bestC,
      selection,
      folds: config.folds,
      seed: config.seed,
      features: compileTfidf(final.tfidfState).dimension,
      convergence: final.svm.diagnostics,
      dataset: {
        sha256: datasetHash,
        ...datasetStats(rows).totals,
        challengeRows: challenge.length,
      },
      durationMs: Date.now() - started,
    },
  });
  return {
    model,
    report: {
      selection,
      bestC,
      thresholds,
      validation: validationReport,
      validationCalibration,
      test: testReport,
      testCalibration,
    },
  };
}

// ---- CLI -----------------------------------------------------------------------------------------------------------
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const args = process.argv.slice(2);
  const value = (flag) => {
    const at = args.indexOf(flag);
    return at >= 0 ? args[at + 1] : undefined;
  };
  const { saveModelVersion, setActiveVersion, nextVersionName, BUNDLED_MODELS_DIR } =
    await import('./modelStore.js');
  let rows = loadDataset();
  const challenge = loadChallenge();
  if (args.includes('--with-feedback')) {
    const { verifiedFeedbackExamples } = await import('../services/routingLog.js');
    const { intentRegistry } = await import('../intent/intentRegistry.js');
    const merged = mergeVerifiedFeedback(rows, verifiedFeedbackExamples(), {
      challengeTexts: challengeTextSet(challenge),
      knownIntents: new Set(intentRegistry().ids()),
    });
    console.log(`feedback: ${merged.added.length} added, ${merged.rejected.length} rejected`);
    rows = merged.rows;
  }
  const out = value('--out') || BUNDLED_MODELS_DIR;
  const version = value('--version') || nextVersionName(out);
  const { model, report } = trainIntentModel({
    rows,
    challenge,
    version,
    log: (line) => console.log(line),
  });
  const file = saveModelVersion(model, out);
  if (!args.includes('--no-activate')) setActiveVersion(version, out);
  console.log(`saved ${version} -> ${file}`);
  console.log('best C', report.bestC, 'thresholds', report.thresholds);
  console.log('validation', {
    accuracy: report.validation.accuracy,
    macroF1: report.validation.macroF1,
    ece: report.validationCalibration.ece,
  });
  if (report.test)
    console.log('test', {
      accuracy: report.test.accuracy,
      macroF1: report.test.macroF1,
      ece: report.testCalibration.ece,
    });
}
