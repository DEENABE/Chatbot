/**
 * Decides whether the local stages (heuristics + calibrated SVM) are sure enough, or whether the query needs the
 * model fallback. Calibrated probability alone is not trusted; it is combined with:
 *   - margin between the top two intents (near-ties are ambiguous),
 *   - vocabulary coverage (share of the query's words the vectoriser knows) and the unnormalised max class
 *     sigmoid (low for every class = out of distribution; normalisation would hide that),
 *   - agreement or conflict with the heuristic engine's candidates.
 * Thresholds come from the trained model (chosen on validation data) with env overrides (router/config.js).
 */

export const DECISIONS = Object.freeze({ ACCEPT: 'accept', FALLBACK: 'fallback' });

/**
 * @param {object} input
 * @param {object} input.heuristic evaluateHeuristics() output (not direct)
 * @param {object|null} input.svm classifier.predict() output, or null when the classifier is unavailable
 * @param {object} input.thresholds effectiveThresholds()
 * @param {number} [input.conflictFloor] heuristic score at which a disagreeing rule counts as a conflict
 */
export function evaluateConfidence({ heuristic, svm, thresholds, conflictFloor = 0.85 }) {
  const reasons = [];
  const heuristicTop = heuristic?.candidates?.[0] || null;

  if (!svm) {
    reasons.push('classifier-unavailable');
    if (heuristicTop && !heuristic.conflict && heuristicTop.score >= 0.7)
      return {
        decision: DECISIONS.ACCEPT,
        intent: heuristicTop.intent,
        subIntent: heuristicTop.subIntent,
        confidence: heuristicTop.score,
        source: 'heuristic',
        tier: 'heuristic-only',
        ood: false,
        ambiguous: false,
        reasons,
      };
    return {
      decision: DECISIONS.FALLBACK,
      intent: heuristicTop?.intent ?? null,
      confidence: heuristicTop?.score ?? 0,
      ood: false,
      ambiguous: !!heuristic?.conflict,
      reasons,
    };
  }

  const p = svm.probability;
  const second = svm.ranked[1] || null;
  const ambiguous = svm.margin < thresholds.minMargin;
  const lowCoverage = svm.coverage < thresholds.minCoverage;
  const lowRaw = svm.rawMax < thresholds.minRawMax;
  const ood = lowRaw || (lowCoverage && !heuristicTop);
  if (ambiguous) reasons.push('ambiguous-top-two');
  if (lowCoverage) reasons.push('low-vocabulary-coverage');
  if (lowRaw) reasons.push('low-raw-score');
  if (ood) reasons.push('out-of-distribution');

  const agrees = heuristicTop?.intent === svm.intent;
  // A rule that fired strongly for a different intent than the SVM picked.
  const conflicting = !!heuristicTop && !agrees && heuristicTop.score >= conflictFloor;
  if (conflicting) reasons.push('heuristic-svm-conflict');
  if (heuristic?.conflict) reasons.push('heuristic-internal-conflict');

  const base = { intent: svm.intent, ood, ambiguous, second: second?.intent ?? null };
  if (ood) return { ...base, decision: DECISIONS.FALLBACK, confidence: p, reasons };

  if (p >= thresholds.high && !ambiguous && !conflicting) {
    reasons.push('svm-high-confidence');
    return {
      ...base,
      decision: DECISIONS.ACCEPT,
      confidence: agrees ? Math.max(p, heuristicTop.score) : p,
      source: agrees ? 'heuristic+svm' : 'svm',
      tier: 'high',
      reasons,
    };
  }

  if (p >= thresholds.medium && !ambiguous && !conflicting) {
    // Additional analysis for the medium band: independent evidence must support the prediction.
    if (agrees) {
      reasons.push('medium-confidence-heuristic-agrees');
      return {
        ...base,
        decision: DECISIONS.ACCEPT,
        confidence: Math.max(p, Math.min(0.95, (p + heuristicTop.score) / 2 + 0.1)),
        source: 'heuristic+svm',
        tier: 'medium',
        reasons,
      };
    }
    if (!heuristicTop && svm.margin >= 2 * thresholds.minMargin && !lowCoverage) {
      reasons.push('medium-confidence-clear-margin');
      return {
        ...base,
        decision: DECISIONS.ACCEPT,
        confidence: p,
        source: 'svm',
        tier: 'medium',
        reasons,
      };
    }
    reasons.push('medium-confidence-unsupported');
    return { ...base, decision: DECISIONS.FALLBACK, confidence: p, reasons };
  }

  if (p < thresholds.medium) reasons.push('low-confidence');
  return { ...base, decision: DECISIONS.FALLBACK, confidence: p, reasons };
}
