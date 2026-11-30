/**
 * The persisted intent classifier: fitted TF-IDF + one-vs-rest LinearSVC + per-class Platt calibrators +
 * validated thresholds, in one JSON document with an integrity digest.
 *
 * loadClassifier() compiles a model ONCE (term index maps, Float32 weight views); predict() is then a pure,
 * synchronous, allocation-light function, safe to call from any number of concurrent requests.
 */
import crypto from 'node:crypto';
import { compileTfidf, transform } from './tfidf.js';
import { decisionFunction } from './linearSvm.js';
import { calibratedProbabilities } from './calibration.js';

export const MODEL_FORMAT = 'chanakya-intent-svm';
export const MODEL_FORMAT_VERSION = 1;

const encodeWeights = (array) => Buffer.from(Float32Array.from(array).buffer).toString('base64');
const decodeWeights = (text, dim) => {
  const buffer = Buffer.from(text, 'base64');
  if (buffer.length !== dim * 4) throw new Error('weight vector has the wrong length');
  const copy = new Uint8Array(buffer.length);
  copy.set(buffer);
  return new Float32Array(copy.buffer);
};

/** Stable digest of everything that affects predictions. */
export function modelDigest(model) {
  const { digest, ...rest } = model;
  return crypto.createHash('sha256').update(JSON.stringify(rest)).digest('hex');
}

export function serializeModel({
  version,
  tfidf,
  svm,
  calibrators,
  thresholds,
  metrics,
  training,
  createdAt = new Date().toISOString(),
}) {
  const model = {
    format: MODEL_FORMAT,
    formatVersion: MODEL_FORMAT_VERSION,
    version,
    createdAt,
    classes: svm.classes,
    tfidf,
    svm: {
      dim: svm.dim,
      params: svm.params,
      intercepts: Array.from(svm.intercepts),
      weights: svm.weights.map(encodeWeights),
    },
    calibration: { method: 'sigmoid', calibrators },
    thresholds,
    metrics,
    training,
  };
  model.digest = modelDigest(model);
  return model;
}

/** Validate structure + digest; throws on anything unexpected (a corrupt or tampered file must not load). */
export function validateModelDocument(model) {
  if (!model || model.format !== MODEL_FORMAT) throw new Error('not an intent model');
  if (model.formatVersion !== MODEL_FORMAT_VERSION)
    throw new Error(`unsupported model format ${model.formatVersion}`);
  if (!Array.isArray(model.classes) || !model.classes.length)
    throw new Error('model has no classes');
  if (model.svm?.weights?.length !== model.classes.length)
    throw new Error('weights do not match classes');
  if (model.calibration?.calibrators?.length !== model.classes.length)
    throw new Error('calibrators do not match classes');
  if (modelDigest(model) !== model.digest)
    throw new Error('model digest mismatch (file corrupt or modified)');
  return model;
}

/**
 * @param {object} model serialized model document
 * @param {{enabledIntents?: Set<string>}} [options] intents disabled in the registry are masked out.
 */
export function loadClassifier(model, { enabledIntents = null } = {}) {
  validateModelDocument(model);
  const tfidf = compileTfidf(model.tfidf);
  if (tfidf.dimension !== model.svm.dim) throw new Error('vectoriser and SVM dimensions differ');
  const svm = {
    classes: model.classes,
    intercepts: Float64Array.from(model.svm.intercepts),
    weights: model.svm.weights.map((text) => decodeWeights(text, model.svm.dim)),
  };
  const calibrators = model.calibration.calibrators;
  const mask = model.classes.map((name) => !enabledIntents || enabledIntents.has(name));

  /**
   * @param {string} normalizedText output of normalizeQuery()
   * @returns {{ranked:Array<{intent:string, probability:number, score:number}>, intent:string|null,
   *   probability:number, margin:number, rawMax:number, coverage:number, knownTokens:number, tokens:number}}
   */
  function predict(normalizedText) {
    const x = transform(tfidf, normalizedText, { normalized: true });
    const scores = decisionFunction(svm, x);
    const { probabilities, rawMax } = calibratedProbabilities(calibrators, scores);
    let total = 0;
    for (let c = 0; c < probabilities.length; c++) if (mask[c]) total += probabilities[c];
    const ranked = [];
    for (let c = 0; c < probabilities.length; c++)
      if (mask[c])
        ranked.push({
          intent: model.classes[c],
          probability: total > 0 ? probabilities[c] / total : 0,
          score: scores[c],
        });
    ranked.sort((a, b) => b.probability - a.probability);
    const top = ranked[0];
    return {
      ranked,
      intent: top?.intent ?? null,
      probability: top?.probability ?? 0,
      margin: (top?.probability ?? 0) - (ranked[1]?.probability ?? 0),
      rawMax,
      coverage: x.coverage,
      knownTokens: x.known,
      tokens: x.tokens,
      features: x.indices.length,
    };
  }

  return Object.freeze({
    version: model.version,
    createdAt: model.createdAt,
    classes: model.classes,
    thresholds: model.thresholds,
    metrics: model.metrics,
    digest: model.digest,
    predict,
  });
}
