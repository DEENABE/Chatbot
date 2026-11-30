/** Classification metrics: accuracy, per-class precision/recall/F1, macro F1, confusion matrix, ECE, Brier. */

export function classificationReport(
  gold,
  predicted,
  classes = [...new Set([...gold, ...predicted])].sort(),
) {
  const index = new Map(classes.map((name, i) => [name, i]));
  const matrix = classes.map(() => new Array(classes.length).fill(0));
  let correct = 0;
  gold.forEach((label, i) => {
    const g = index.get(label);
    const p = index.get(predicted[i]);
    if (g !== undefined && p !== undefined) matrix[g][p] += 1;
    if (label === predicted[i]) correct += 1;
  });
  const perClass = {};
  let f1Sum = 0;
  let precisionSum = 0;
  let recallSum = 0;
  let counted = 0;
  classes.forEach((name, c) => {
    const tp = matrix[c][c];
    const support = matrix[c].reduce((a, b) => a + b, 0);
    const predictedCount = matrix.reduce((a, row) => a + row[c], 0);
    const precision = predictedCount ? tp / predictedCount : 0;
    const recall = support ? tp / support : 0;
    const f1 = precision + recall ? (2 * precision * recall) / (precision + recall) : 0;
    perClass[name] = { precision: round(precision), recall: round(recall), f1: round(f1), support };
    if (support) {
      f1Sum += f1;
      precisionSum += precision;
      recallSum += recall;
      counted += 1;
    }
  });
  return {
    accuracy: round(gold.length ? correct / gold.length : 0),
    macroPrecision: round(counted ? precisionSum / counted : 0),
    macroRecall: round(counted ? recallSum / counted : 0),
    macroF1: round(counted ? f1Sum / counted : 0),
    support: gold.length,
    perClass,
    confusion: { labels: classes, matrix },
  };
}

/** Expected calibration error (top-label, equal-width bins) and multiclass Brier score. */
export function calibrationReport(gold, predictions, classes, bins = 10) {
  const buckets = Array.from({ length: bins }, () => ({ count: 0, confidence: 0, correct: 0 }));
  let brier = 0;
  predictions.forEach((prediction, i) => {
    const bucket = buckets[Math.min(bins - 1, Math.floor(prediction.probability * bins))];
    bucket.count += 1;
    bucket.confidence += prediction.probability;
    if (prediction.intent === gold[i]) bucket.correct += 1;
    for (const name of classes) {
      const p = prediction.ranked.find((item) => item.intent === name)?.probability ?? 0;
      const y = name === gold[i] ? 1 : 0;
      brier += (p - y) ** 2;
    }
  });
  let ece = 0;
  for (const bucket of buckets)
    if (bucket.count)
      ece +=
        (bucket.count / predictions.length) *
        Math.abs(bucket.correct / bucket.count - bucket.confidence / bucket.count);
  return {
    ece: round(ece),
    brier: round(brier / Math.max(1, predictions.length)),
    reliability: buckets.map((bucket, i) => ({
      bin: `${(i / bins).toFixed(1)}-${((i + 1) / bins).toFixed(1)}`,
      count: bucket.count,
      meanConfidence: bucket.count ? round(bucket.confidence / bucket.count) : null,
      accuracy: bucket.count ? round(bucket.correct / bucket.count) : null,
    })),
  };
}

export const round = (value, digits = 4) => Math.round(value * 10 ** digits) / 10 ** digits;

export function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const at = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[at];
}

/** Render a confusion matrix as a Markdown table. */
export function confusionMarkdown({ labels, matrix }, abbreviate = (name) => name) {
  const head = `| gold \\ predicted | ${labels.map(abbreviate).join(' | ')} |`;
  const rule = `|---|${labels.map(() => '---:').join('|')}|`;
  const rows = labels.map(
    (name, i) =>
      `| ${abbreviate(name)} | ${matrix[i].map((n) => (n ? String(n) : '·')).join(' | ')} |`,
  );
  return [head, rule, ...rows].join('\n');
}
