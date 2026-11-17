#!/usr/bin/env node
/**
 * Rebuild intent_dataset.csv from templates.json (deterministic: same templates + seed = same file).
 *   node src/router/ml/dataset/build.js [--check]
 * --check fails (exit 1) when the committed CSV differs from what the templates produce.
 */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  CHALLENGE_FILE,
  DATASET_COLUMNS,
  DATASET_FILE,
  TEMPLATES_FILE,
  buildDataset,
  challengeTextSet,
  datasetStats,
  loadChallenge,
  toCsv,
} from './datasetTools.js';

export function buildDatasetFile({ check = false } = {}) {
  const spec = JSON.parse(fs.readFileSync(TEMPLATES_FILE, 'utf8'));
  const challenge = fs.existsSync(CHALLENGE_FILE) ? loadChallenge() : [];
  const { rows, conflicts } = buildDataset(spec, { challengeTexts: challengeTextSet(challenge) });
  const ordered = [...rows].sort(
    (a, b) =>
      a.intent.localeCompare(b.intent) ||
      a.split.localeCompare(b.split) ||
      a.text.localeCompare(b.text),
  );
  const csv = toCsv(ordered, DATASET_COLUMNS);
  if (check) {
    const current = fs.existsSync(DATASET_FILE) ? fs.readFileSync(DATASET_FILE, 'utf8') : '';
    return { rows: ordered, conflicts, upToDate: current === csv };
  }
  fs.writeFileSync(DATASET_FILE, csv);
  return { rows: ordered, conflicts, upToDate: true };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const check = process.argv.includes('--check');
  const { rows, conflicts, upToDate } = buildDatasetFile({ check });
  const { byIntent, totals } = datasetStats(rows);
  console.table(byIntent);
  console.log('totals', totals);
  if (conflicts.length) {
    console.warn(`${conflicts.length} sentence(s) generated under two intents (first kept):`);
    for (const conflict of conflicts.slice(0, 20))
      console.warn(' ', conflict.text, conflict.intents.join(' vs '));
  }
  if (check && !upToDate) {
    console.error('intent_dataset.csv is out of date: run node src/router/ml/dataset/build.js');
    process.exit(1);
  }
}
