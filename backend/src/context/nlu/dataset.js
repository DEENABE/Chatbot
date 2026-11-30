/**
 * Training data for the context classifier, generated from the registry (intents.json seeds, lexicon.json operation
 * seeds and filler pools). Deterministic for a given seed: the same registry always yields the same rows, so the
 * trained model can be cached by registry digest.
 *
 * Each seed is a pattern with typed placeholders ({topic}, {company}, {year}, {chart}, {format}, ...). Rows are
 * produced by filling placeholders from the pools, adding polite prefixes / suffixes and, for some rows, a realistic
 * typo (adjacent swap or dropped letter), so the classifier learns the structure rather than the filler words.
 */
import { seededRandom } from '../../router/ml/dataset/datasetTools.js';
import { normalizeMessage } from './normalizer.js';

const PREFIXES = [
  '',
  '',
  '',
  'please ',
  'can you ',
  'pls ',
  'hey ',
  'now ',
  'ok ',
  'could you ',
  'i want you to ',
];
const SUFFIXES = ['', '', '', ' please', ' now', '?', ' for me', ' quickly', ' thanks'];
const PLACEHOLDER = /\{([a-z0-9_]+)\}/g;

function typo(text, random) {
  const words = text.split(' ');
  const candidates = words.map((w, i) => [w, i]).filter(([w]) => /^[a-z]{5,}$/.test(w));
  if (!candidates.length) return text;
  const [word, index] = candidates[Math.floor(random() * candidates.length)];
  const at = 1 + Math.floor(random() * (word.length - 2));
  words[index] =
    random() < 0.5
      ? word.slice(0, at) + word[at + 1] + word[at] + word.slice(at + 2)
      : word.slice(0, at) + word.slice(at + 1);
  return words.join(' ');
}

function fill(pattern, pools, random) {
  return pattern.replace(PLACEHOLDER, (_, name) => {
    const pool = pools[name] || pools[name.replace(/\d+$/, '')] || ['thing'];
    return pool[Math.floor(random() * pool.length)];
  });
}

/**
 * @param {Array<{pattern:string,label:string}>} seeds
 * @returns {Array<{text:string,label:string,pattern:string}>}
 */
function expand(seeds, { pools, random, perSeed, typoRate, registry }) {
  const rows = [];
  const seen = new Set();
  for (const { pattern, label } of seeds) {
    const hasSlots = PLACEHOLDER.test(pattern);
    PLACEHOLDER.lastIndex = 0;
    const count = hasSlots ? perSeed : Math.max(2, Math.ceil(perSeed / 2));
    for (let i = 0; i < count; i++) {
      let text = fill(pattern, pools, random);
      if (i > 0) {
        text = `${PREFIXES[Math.floor(random() * PREFIXES.length)]}${text}${SUFFIXES[Math.floor(random() * SUFFIXES.length)]}`;
        if (random() < typoRate) text = typo(text, random);
      }
      const canonical = normalizeMessage(text, registry).canonical;
      const key = `${label}|${canonical}`;
      if (!canonical || seen.has(key)) continue;
      seen.add(key);
      rows.push({ text: canonical, label, pattern });
    }
  }
  return rows;
}

/**
 * @param {object} registry contextRegistry()
 * @param {{seed?:number, perSeed?:number, typoRate?:number}} [options]
 * @returns {{intent:Array<{text,label,pattern}>, operation:Array<{text,label,pattern}>}}
 */
export function buildContextDataset(registry, { seed = 7, perSeed = 5, typoRate = 0.15 } = {}) {
  const random = seededRandom(seed);
  const pools = registry.lexicon().pools;
  const intentSeeds = registry
    .intents()
    .flatMap((intent) => intent.seeds.map((pattern) => ({ pattern, label: intent.id })));
  const operationSeeds = Object.values(registry.operations()).flatMap((op) =>
    op.seeds.map((pattern) => ({ pattern, label: op.id })),
  );
  const options = { pools, random, perSeed, typoRate, registry };
  return {
    intent: expand(intentSeeds, options),
    operation: expand(operationSeeds, options),
  };
}

/** Group-aware split: every row generated from one seed pattern lands on the same side (no leakage). */
export function splitByPattern(rows, { validationShare = 0.2, seed = 11 } = {}) {
  const random = seededRandom(seed);
  const patterns = [...new Set(rows.map((row) => `${row.label}|${row.pattern}`))];
  const held = new Set();
  const byLabel = new Map();
  for (const key of patterns) {
    const label = key.split('|')[0];
    if (!byLabel.has(label)) byLabel.set(label, []);
    byLabel.get(label).push(key);
  }
  for (const keys of byLabel.values()) {
    const shuffled = [...keys].sort(() => random() - 0.5);
    const n = Math.max(1, Math.round(shuffled.length * validationShare));
    for (const key of shuffled.slice(0, Math.min(n, shuffled.length - 1))) held.add(key);
  }
  return {
    train: rows.filter((row) => !held.has(`${row.label}|${row.pattern}`)),
    validation: rows.filter((row) => held.has(`${row.label}|${row.pattern}`)),
  };
}
