/**
 * Dataset management for the intent classifier: CSV I/O, template expansion, typo augmentation, leakage-free
 * splitting, statistics and the trusted-feedback merge.
 *
 * Leakage rules (enforced, not just documented):
 *  - Splits are made per TEMPLATE (sentence structure), so a validation/test sentence never shares its structure
 *    with a training sentence, while every topic group keeps training examples. Typo variants are generated
 *    inside the split of their source sentence.
 *  - After normalisation, a sentence may appear in only one split (first split wins: test > validation > train).
 *  - The hand-written challenge set (challenge_test.csv) is test-only; any training row that normalises to a
 *    challenge sentence is dropped.
 *  - Only VERIFIED user corrections are ever added to training (mergeVerifiedFeedback); unverified model
 *    predictions are never labels.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { normalizeQuery } from '../../services/queryNormalizer.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const DATASET_DIR = here;
export const TEMPLATES_FILE = path.join(here, 'templates.json');
export const DATASET_FILE = path.join(here, 'intent_dataset.csv');
export const CHALLENGE_FILE = path.join(here, 'challenge_test.csv');
export const SPLITS = Object.freeze(['train', 'validation', 'test']);

// ---- CSV ---------------------------------------------------------------------------------------------------------
export function parseCsv(content) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  const text = String(content).replace(/^﻿/, '');
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      if (row.some((cell) => cell !== '')) rows.push(row);
      row = [];
      field = '';
    } else field += ch;
  }
  if (field !== '' || row.length) {
    row.push(field);
    if (row.some((cell) => cell !== '')) rows.push(row);
  }
  if (!rows.length) return [];
  const [header, ...body] = rows;
  return body.map((cells) =>
    Object.fromEntries(header.map((name, index) => [name.trim(), cells[index] ?? ''])),
  );
}

const csvCell = (value) => {
  const text = String(value ?? '');
  return /[",\r\n]/.test(text) || text !== text.trim() ? `"${text.replace(/"/g, '""')}"` : text;
};
export function toCsv(rows, columns) {
  return (
    [
      columns.join(','),
      ...rows.map((row) => columns.map((name) => csvCell(row[name])).join(',')),
    ].join('\n') + '\n'
  );
}

// ---- deterministic randomness -------------------------------------------------------------------------------------
/** mulberry32: small, fast, seedable. */
export function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export const hashUnit = (text) =>
  crypto.createHash('sha256').update(text).digest().readUInt32BE(0) / 4294967296;

// ---- templates -----------------------------------------------------------------------------------------------------
function fill(template, slots, random) {
  return template.replace(/\{(\w+)\}/g, (_, name) => {
    const values = slots[name];
    if (!values?.length) throw new Error(`Template slot {${name}} has no values`);
    return values[Math.floor(random() * values.length)];
  });
}

const KEYBOARD_NEIGHBOURS = {
  a: 'qs',
  b: 'vn',
  c: 'xv',
  d: 'sf',
  e: 'wr',
  f: 'dg',
  g: 'fh',
  h: 'gj',
  i: 'uo',
  j: 'hk',
  k: 'jl',
  l: 'k',
  m: 'n',
  n: 'bm',
  o: 'ip',
  p: 'o',
  q: 'w',
  r: 'et',
  s: 'ad',
  t: 'ry',
  u: 'yi',
  v: 'cb',
  w: 'qe',
  x: 'zc',
  y: 'tu',
  z: 'x',
};
/** One realistic typo in one word of 4+ letters: swap, drop, double or neighbouring key. */
export function addTypo(sentence, random) {
  const words = sentence.split(' ');
  const candidates = words
    .map((word, index) => (/^[a-z]{4,}$/.test(word) ? index : -1))
    .filter((index) => index >= 0);
  if (!candidates.length) return null;
  const index = candidates[Math.floor(random() * candidates.length)];
  const word = words[index];
  const at = 1 + Math.floor(random() * (word.length - 2));
  const kind = Math.floor(random() * 4);
  let typo;
  if (kind === 0) typo = word.slice(0, at) + word[at + 1] + word[at] + word.slice(at + 2);
  else if (kind === 1) typo = word.slice(0, at) + word.slice(at + 1);
  else if (kind === 2) typo = word.slice(0, at) + word[at] + word.slice(at);
  else {
    const near = KEYBOARD_NEIGHBOURS[word[at]] || word[at];
    typo = word.slice(0, at) + near[Math.floor(random() * near.length)] + word.slice(at + 1);
  }
  if (typo === word) return null;
  words[index] = typo;
  return words.join(' ');
}

/**
 * Assign the templates of one group to splits, deterministically. Every group (topic) keeps most of its templates
 * in training; the held-out templates are sentence structures the model never saw. Groups with fewer than 4
 * templates stay entirely in training.
 */
function assignTemplates(key, templates, ratios) {
  const count = templates.length;
  const order = templates
    .map((template, index) => ({ index, rank: hashUnit(`${key}#${template}`) }))
    .sort((a, b) => a.rank - b.rank);
  const testCount = count >= 4 ? Math.max(1, Math.round(count * ratios.test)) : 0;
  const validationCount = count >= 4 ? Math.max(1, Math.round(count * ratios.validation)) : 0;
  const split = new Array(count).fill('train');
  order.forEach(({ index }, position) => {
    if (position < testCount) split[index] = 'test';
    else if (position < testCount + validationCount) split[index] = 'validation';
  });
  return split;
}

/**
 * Expand templates.json into labelled rows {text, intent, split, group, source}.
 * @param {object} spec parsed templates.json
 * @param {{challengeTexts?: Set<string>}} [options]
 */
export function buildDataset(spec, { challengeTexts = new Set() } = {}) {
  const random = seededRandom(spec.seed ?? 1);
  const fills = spec.fillsPerTemplate ?? 3;
  const ratios = spec.split ?? { validation: 0.15, test: 0.15 };
  const rows = [];
  for (const [intent, groups] of Object.entries(spec.intents)) {
    for (const [group, templates] of Object.entries(groups)) {
      const splitOf = assignTemplates(`${intent}/${group}`, templates, ratios);
      templates.forEach((template, index) => {
        const variants = /\{\w+\}/.test(template) ? fills : 1;
        for (let i = 0; i < variants; i++)
          rows.push({
            text: fill(template, spec.slots, random),
            intent,
            split: splitOf[index],
            group: `${intent}/${group}#${index}`,
            source: 'template',
          });
      });
    }
  }
  // Typo variants stay in the split of the sentence they came from.
  const typoRate = spec.typoRate ?? 0;
  for (const row of [...rows]) {
    if (random() >= typoRate) continue;
    const typo = addTypo(row.text, random);
    if (typo) rows.push({ ...row, text: typo, source: 'typo' });
  }
  return dedupeAcrossSplits(rows, challengeTexts);
}

/** One sentence (after normalisation) lives in exactly one split; challenge sentences never in training data. */
export function dedupeAcrossSplits(rows, challengeTexts = new Set()) {
  const priority = { test: 0, validation: 1, train: 2 };
  const sorted = [...rows].sort((a, b) => priority[a.split] - priority[b.split]);
  const seen = new Map();
  const conflicts = [];
  const out = [];
  for (const row of sorted) {
    const key = normalizeQuery(row.text);
    if (!key) continue;
    if (challengeTexts.has(key)) continue;
    const previous = seen.get(key);
    if (previous) {
      if (previous.intent !== row.intent)
        conflicts.push({ text: row.text, intents: [previous.intent, row.intent] });
      continue;
    }
    seen.set(key, row);
    out.push(row);
  }
  return { rows: out, conflicts };
}

// ---- loading -------------------------------------------------------------------------------------------------------
export function loadDataset(file = DATASET_FILE) {
  return parseCsv(fs.readFileSync(file, 'utf8')).map((row) => ({
    ...row,
    text: row.text,
    intent: row.intent,
    split: row.split,
  }));
}
export function loadChallenge(file = CHALLENGE_FILE) {
  return parseCsv(fs.readFileSync(file, 'utf8')).map((row) => ({
    text: row.text,
    expected: row.expected,
    acceptable: row.acceptable ? row.acceptable.split('|').filter(Boolean) : [],
    kind: row.kind || 'normal',
    steps: row.steps ? row.steps.split('|').filter(Boolean) : [],
  }));
}
export const challengeTextSet = (challenge) =>
  new Set(challenge.map((row) => normalizeQuery(row.text)));

/**
 * Add verified user corrections to the TRAINING split only. Rows that collide with a validation/test/challenge
 * sentence are rejected so feedback can never leak into evaluation.
 */
export function mergeVerifiedFeedback(
  rows,
  feedback,
  { challengeTexts = new Set(), knownIntents = null } = {},
) {
  const heldOut = new Set(
    rows.filter((row) => row.split !== 'train').map((row) => normalizeQuery(row.text)),
  );
  const existing = new Map(
    rows.filter((row) => row.split === 'train').map((row) => [normalizeQuery(row.text), row]),
  );
  const added = [];
  const rejected = [];
  for (const item of feedback) {
    const key = normalizeQuery(item.text);
    if (!key || item.verified !== true) {
      rejected.push({ ...item, reason: 'unverified' });
      continue;
    }
    if (knownIntents && !knownIntents.has(item.intent)) {
      rejected.push({ ...item, reason: 'unknown-intent' });
      continue;
    }
    if (heldOut.has(key) || challengeTexts.has(key)) {
      rejected.push({ ...item, reason: 'held-out-collision' });
      continue;
    }
    const prior = existing.get(key);
    if (prior) {
      // A verified correction overrides the template label for that exact sentence.
      if (prior.intent !== item.intent) prior.intent = item.intent;
      continue;
    }
    const row = {
      text: item.text,
      intent: item.intent,
      split: 'train',
      group: 'feedback',
      source: 'feedback',
    };
    existing.set(key, row);
    added.push(row);
  }
  return { rows: [...rows, ...added], added, rejected };
}

export function datasetStats(rows) {
  const byIntent = {};
  for (const row of rows) {
    byIntent[row.intent] ||= { train: 0, validation: 0, test: 0, total: 0, typo: 0 };
    byIntent[row.intent][row.split] += 1;
    byIntent[row.intent].total += 1;
    if (row.source === 'typo') byIntent[row.intent].typo += 1;
  }
  const totals = { train: 0, validation: 0, test: 0, total: rows.length };
  for (const row of rows) totals[row.split] += 1;
  return { byIntent, totals };
}

export const DATASET_COLUMNS = ['text', 'intent', 'split', 'group', 'source'];
