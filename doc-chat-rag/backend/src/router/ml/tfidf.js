/**
 * TF-IDF vectoriser (scikit-learn TfidfVectorizer semantics), CPU-only and dependency-free.
 *
 * Two blocks are concatenated (like a sklearn FeatureUnion):
 *   - word n-grams (default 1-2) over the normalised query tokens;
 *   - optional character n-grams inside word boundaries (sklearn analyzer='char_wb', default 3-5), which makes the
 *     classifier robust to spelling mistakes ("calculater", "bluetoth").
 * Per block: raw counts -> optional sublinear tf (1 + ln tf) -> smoothed idf ln((1+n)/(1+df)) + 1 -> L2 normalised,
 * then scaled by the block weight. Vocabulary is chosen by min_df / max_df and capped at maxFeatures by corpus
 * frequency (ties by term). The fitted state is plain JSON, so training and inference use the exact same fitted
 * vectoriser by construction.
 *
 * Vectors are sparse: { indices: Int32Array (ascending), values: Float64Array }.
 */
import { normalizeQuery, tokenize } from '../services/queryNormalizer.js';

export const DEFAULT_TFIDF = Object.freeze({
  word: Object.freeze({
    enabled: true,
    ngram: [1, 2],
    minDf: 1,
    maxDf: 1,
    maxFeatures: 20000,
    weight: 1,
  }),
  char: Object.freeze({
    enabled: true,
    ngram: [3, 5],
    minDf: 2,
    maxDf: 1,
    maxFeatures: 30000,
    weight: 1,
  }),
  sublinearTf: true,
  stopWords: Object.freeze([]),
});

function wordTerms(tokens, [min, max], stop) {
  const words = stop.size ? tokens.filter((token) => !stop.has(token)) : tokens;
  const terms = [];
  for (let n = min; n <= max; n++)
    for (let i = 0; i + n <= words.length; i++)
      terms.push(n === 1 ? words[i] : words.slice(i, i + n).join(' '));
  return terms;
}

function charTerms(tokens, [min, max]) {
  const terms = [];
  for (const token of tokens) {
    const padded = ` ${token} `;
    for (let n = min; n <= max; n++) {
      if (padded.length < n) {
        if (n === min) terms.push(padded);
        break;
      }
      for (let i = 0; i + n <= padded.length; i++) terms.push(`#${padded.slice(i, i + n)}`);
    }
  }
  return terms;
}

const countTerms = (terms) => {
  const counts = new Map();
  for (const term of terms) counts.set(term, (counts.get(term) || 0) + 1);
  return counts;
};

function blockTerms(tokens, block, kind, stop) {
  return kind === 'word' ? wordTerms(tokens, block.ngram, stop) : charTerms(tokens, block.ngram);
}

function fitBlock(documents, block, kind, stop) {
  const df = new Map();
  const total = new Map();
  for (const tokens of documents) {
    const counts = countTerms(blockTerms(tokens, block, kind, stop));
    for (const [term, count] of counts) {
      df.set(term, (df.get(term) || 0) + 1);
      total.set(term, (total.get(term) || 0) + count);
    }
  }
  const n = documents.length;
  const maxDf = block.maxDf <= 1 ? Math.floor(block.maxDf * n) : block.maxDf;
  let terms = [...df.keys()].filter(
    (term) => df.get(term) >= block.minDf && df.get(term) <= Math.max(1, maxDf),
  );
  if (terms.length > block.maxFeatures)
    terms = terms
      .sort((a, b) => total.get(b) - total.get(a) || (a < b ? -1 : 1))
      .slice(0, block.maxFeatures);
  terms.sort();
  return {
    kind,
    ngram: [...block.ngram],
    weight: block.weight ?? 1,
    terms,
    idf: terms.map((term) => Math.log((1 + n) / (1 + df.get(term))) + 1),
  };
}

/**
 * Fit on training texts.
 * @param {string[]} texts raw texts (normalised here)
 * @param {object} [options] see DEFAULT_TFIDF
 */
export function fitTfidf(texts, options = {}) {
  const config = {
    ...DEFAULT_TFIDF,
    ...options,
    word: { ...DEFAULT_TFIDF.word, ...(options.word || {}) },
    char: { ...DEFAULT_TFIDF.char, ...(options.char || {}) },
  };
  const stop = new Set(config.stopWords || []);
  const documents = texts.map((text) => tokenize(normalizeQuery(text)));
  const blocks = [];
  if (config.word.enabled) blocks.push(fitBlock(documents, config.word, 'word', stop));
  if (config.char.enabled) blocks.push(fitBlock(documents, config.char, 'char', stop));
  return {
    type: 'tfidf',
    version: 1,
    sublinearTf: !!config.sublinearTf,
    stopWords: [...stop],
    blocks,
  };
}

/** Runtime form: term -> index maps built once per loaded model. */
export function compileTfidf(state) {
  let offset = 0;
  const blocks = state.blocks.map((block) => {
    const index = new Map(block.terms.map((term, i) => [term, i]));
    const compiled = { ...block, index, offset };
    offset += block.terms.length;
    return compiled;
  });
  return { ...state, blocks, dimension: offset, stop: new Set(state.stopWords || []) };
}

/**
 * Transform one text.
 * @returns {{indices:Int32Array, values:Float64Array, coverage:number, known:number, tokens:number}}
 *   coverage = share of the query's word unigrams present in the vocabulary (an out-of-distribution signal).
 */
export function transform(compiled, text, { normalized = false } = {}) {
  const tokens = tokenize(normalized ? text : normalizeQuery(text));
  const parts = [];
  let known = 0;
  let unigrams = 0;
  for (const block of compiled.blocks) {
    const counts = countTerms(blockTerms(tokens, block, block.kind, compiled.stop));
    const entries = [];
    for (const [term, count] of counts) {
      const at = block.index.get(term);
      if (block.kind === 'word' && !term.includes(' ')) {
        unigrams += count;
        if (at !== undefined) known += count;
      }
      if (at === undefined) continue;
      const tf = compiled.sublinearTf ? 1 + Math.log(count) : count;
      entries.push([block.offset + at, tf * block.idf[at]]);
    }
    let norm = 0;
    for (const [, value] of entries) norm += value * value;
    norm = Math.sqrt(norm);
    if (norm > 0) for (const entry of entries) entry[1] = (entry[1] / norm) * block.weight;
    parts.push(...entries);
  }
  parts.sort((a, b) => a[0] - b[0]);
  return {
    indices: Int32Array.from(parts, (entry) => entry[0]),
    values: Float64Array.from(parts, (entry) => entry[1]),
    coverage: unigrams ? known / unigrams : 0,
    known,
    tokens: tokens.length,
  };
}
