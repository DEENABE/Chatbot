/**
 * Linear Support Vector Machine (scikit-learn LinearSVC semantics), one-vs-rest, CPU-only, dependency-free.
 *
 * Solver: dual coordinate descent for L2-regularised, squared-hinge-loss SVC (Hsieh et al., ICML 2008 — the
 * liblinear solver LinearSVC uses by default). The intercept is learned as an extra constant feature
 * (intercept_scaling = 1), exactly like liblinear. `classWeight: 'balanced'` scales C per class by
 * n_samples / (n_classes * n_class_samples).
 *
 * decisionFunction() returns raw margins. Margins are NOT probabilities; calibration.js turns them into
 * probabilities with Platt scaling fitted on held-out (cross-validated) margins.
 */
import { seededRandom } from './dataset/datasetTools.js';

export const DEFAULT_SVM = Object.freeze({
  C: 1,
  tol: 1e-4,
  maxIter: 1000,
  classWeight: 'balanced',
  interceptScaling: 1,
  seed: 7,
});

const dotSparse = (w, x, bias, scaling) => {
  let sum = bias * scaling;
  for (let k = 0; k < x.indices.length; k++) sum += w[x.indices[k]] * x.values[k];
  return sum;
};

/** One binary problem (y in {+1,-1}). Returns { w: Float64Array(dim), b: number, iterations, converged }. */
function trainBinary(X, y, dim, { C, tol, maxIter, interceptScaling, seed, sampleC }) {
  const n = X.length;
  const w = new Float64Array(dim);
  let b = 0; // weight of the constant feature
  const alpha = new Float64Array(n);
  const diag = new Float64Array(n);
  const qd = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    diag[i] = 0.5 / (sampleC ? sampleC[i] : C);
    let norm = interceptScaling * interceptScaling;
    for (const value of X[i].values) norm += value * value;
    qd[i] = norm + diag[i];
  }
  const order = Array.from({ length: n }, (_, i) => i);
  const random = seededRandom(seed);
  let iteration = 0;
  let converged = false;
  let pgMaxOld = Infinity;
  let pgMinOld = -Infinity;
  let active = n;
  while (iteration < maxIter) {
    let pgMax = -Infinity;
    let pgMin = Infinity;
    for (let i = 0; i < active; i++) {
      const j = i + Math.floor(random() * (active - i));
      [order[i], order[j]] = [order[j], order[i]];
    }
    for (let s = 0; s < active; s++) {
      const i = order[s];
      const yi = y[i];
      const G = yi * dotSparse(w, X[i], b, interceptScaling) - 1 + alpha[i] * diag[i];
      let PG = 0;
      if (alpha[i] === 0) {
        if (G > pgMaxOld) {
          // Shrinking: this variable is at its bound and likely to stay there.
          active--;
          [order[s], order[active]] = [order[active], order[s]];
          s--;
          continue;
        }
        if (G < 0) PG = G;
      } else PG = G;
      if (PG > pgMax) pgMax = PG;
      if (PG < pgMin) pgMin = PG;
      if (Math.abs(PG) > 1e-12) {
        const old = alpha[i];
        alpha[i] = Math.max(old - G / qd[i], 0);
        const delta = (alpha[i] - old) * yi;
        if (delta !== 0) {
          const xi = X[i];
          for (let k = 0; k < xi.indices.length; k++) w[xi.indices[k]] += delta * xi.values[k];
          b += delta * interceptScaling;
        }
      }
    }
    iteration++;
    if (pgMax - pgMin <= tol) {
      if (active === n) {
        converged = true;
        break;
      }
      // Re-check every variable without shrinking before declaring convergence.
      active = n;
      pgMaxOld = Infinity;
      pgMinOld = -Infinity;
      continue;
    }
    pgMaxOld = pgMax <= 0 ? Infinity : pgMax;
    pgMinOld = pgMin >= 0 ? -Infinity : pgMin;
  }
  return { w, b: b * interceptScaling, iterations: iteration, converged };
}

/**
 * Fit a one-vs-rest LinearSVC.
 * @param {Array<{indices:Int32Array, values:Float64Array}>} X sparse rows
 * @param {string[]} labels
 * @param {number} dim feature dimension
 * @param {object} [options] see DEFAULT_SVM; `classes` fixes the class order.
 */
export function fitLinearSvm(X, labels, dim, options = {}) {
  const config = { ...DEFAULT_SVM, ...options };
  const classes = config.classes || [...new Set(labels)].sort();
  const counts = new Map(classes.map((name) => [name, 0]));
  for (const label of labels) counts.set(label, (counts.get(label) || 0) + 1);
  const sampleC =
    config.classWeight === 'balanced'
      ? Float64Array.from(
          labels,
          (label) => (config.C * labels.length) / (classes.length * counts.get(label)),
        )
      : null;
  const weights = [];
  const intercepts = [];
  const diagnostics = [];
  classes.forEach((name, index) => {
    const y = Int8Array.from(labels, (label) => (label === name ? 1 : -1));
    const model = trainBinary(X, y, dim, { ...config, seed: config.seed + index, sampleC });
    weights.push(model.w);
    intercepts.push(model.b);
    diagnostics.push({ class: name, iterations: model.iterations, converged: model.converged });
  });
  return {
    type: 'linear-svc',
    classes,
    weights,
    intercepts,
    dim,
    params: { C: config.C, classWeight: config.classWeight },
    diagnostics,
  };
}

/** Raw one-vs-rest margins for one sparse row, in class order. */
export function decisionFunction(model, x) {
  const scores = new Float64Array(model.classes.length);
  for (let c = 0; c < model.classes.length; c++) {
    const w = model.weights[c];
    let sum = model.intercepts[c];
    for (let k = 0; k < x.indices.length; k++) sum += w[x.indices[k]] * x.values[k];
    scores[c] = sum;
  }
  return scores;
}
