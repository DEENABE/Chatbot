/**
 * Probability calibration for the one-vs-rest SVM (scikit-learn CalibratedClassifierCV(method='sigmoid')
 * semantics, ensemble=False):
 *   1. Stratified k-fold: train the SVM on k-1 folds, record decision margins on the held-out fold, so every
 *      training row gets an out-of-fold margin per class.
 *   2. Per class, fit Platt's sigmoid P(y=1|f) = 1 / (1 + exp(A f + B)) on those out-of-fold margins, using
 *      Platt's smoothed targets and the Newton method with backtracking of Lin, Lin & Weng (2007).
 *   3. At inference the per-class sigmoids are evaluated and normalised to sum to 1 (as sklearn does for
 *      multiclass). The UNnormalised maximum is kept too: when every class sigmoid is low the query looks like
 *      nothing the model was trained on, which normalisation would otherwise hide.
 */

/** Fit A, B for one class. `scores` are margins, `positive[i]` is whether row i belongs to the class. */
export function fitPlatt(scores, positive) {
  const n = scores.length;
  let prior1 = 0;
  for (const p of positive) if (p) prior1++;
  const prior0 = n - prior1;
  const hiTarget = (prior1 + 1) / (prior1 + 2);
  const loTarget = 1 / (prior0 + 2);
  const t = Float64Array.from(positive, (p) => (p ? hiTarget : loTarget));
  let A = 0;
  let B = Math.log((prior0 + 1) / (prior1 + 1));
  const minStep = 1e-10;
  const sigma = 1e-12;
  const objective = (a, b) => {
    let f = 0;
    for (let i = 0; i < n; i++) {
      const fApB = scores[i] * a + b;
      f +=
        fApB >= 0
          ? t[i] * fApB + Math.log1p(Math.exp(-fApB))
          : (t[i] - 1) * fApB + Math.log1p(Math.exp(fApB));
    }
    return f;
  };
  let fval = objective(A, B);
  for (let iter = 0; iter < 100; iter++) {
    let h11 = sigma;
    let h22 = sigma;
    let h21 = 0;
    let g1 = 0;
    let g2 = 0;
    for (let i = 0; i < n; i++) {
      const fApB = scores[i] * A + B;
      let p;
      let q;
      if (fApB >= 0) {
        p = Math.exp(-fApB) / (1 + Math.exp(-fApB));
        q = 1 / (1 + Math.exp(-fApB));
      } else {
        p = 1 / (1 + Math.exp(fApB));
        q = Math.exp(fApB) / (1 + Math.exp(fApB));
      }
      const d2 = p * q;
      h11 += scores[i] * scores[i] * d2;
      h22 += d2;
      h21 += scores[i] * d2;
      const d1 = t[i] - p;
      g1 += scores[i] * d1;
      g2 += d1;
    }
    if (Math.abs(g1) < 1e-5 && Math.abs(g2) < 1e-5) break;
    const det = h11 * h22 - h21 * h21;
    const dA = -(h22 * g1 - h21 * g2) / det;
    const dB = -(-h21 * g1 + h11 * g2) / det;
    const gd = g1 * dA + g2 * dB;
    let step = 1;
    let moved = false;
    while (step >= minStep) {
      const newA = A + step * dA;
      const newB = B + step * dB;
      const newF = objective(newA, newB);
      if (newF < fval + 1e-4 * step * gd) {
        A = newA;
        B = newB;
        fval = newF;
        moved = true;
        break;
      }
      step /= 2;
    }
    if (!moved) break;
  }
  return { A, B };
}

export const sigmoid = ({ A, B }, score) => {
  const z = A * score + B;
  return z >= 0 ? Math.exp(-z) / (1 + Math.exp(-z)) : 1 / (1 + Math.exp(z));
};

/** Stratified fold assignment (deterministic): rows of each class dealt round-robin after a seeded shuffle. */
export function stratifiedFolds(labels, k, random) {
  const byClass = new Map();
  labels.forEach((label, index) => {
    if (!byClass.has(label)) byClass.set(label, []);
    byClass.get(label).push(index);
  });
  const fold = new Int32Array(labels.length);
  for (const indices of byClass.values()) {
    for (let i = indices.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [indices[i], indices[j]] = [indices[j], indices[i]];
    }
    indices.forEach((index, position) => {
      fold[index] = position % k;
    });
  }
  return fold;
}

/**
 * Calibrated class probabilities from raw margins.
 * @returns {{probabilities:Float64Array, rawMax:number}}
 */
export function calibratedProbabilities(calibrators, scores) {
  const raw = Float64Array.from(scores, (score, c) => sigmoid(calibrators[c], score));
  let sum = 0;
  let rawMax = 0;
  for (const value of raw) {
    sum += value;
    if (value > rawMax) rawMax = value;
  }
  const probabilities = sum > 0 ? raw.map((value) => value / sum) : raw.map(() => 1 / raw.length);
  return { probabilities, rawMax };
}
