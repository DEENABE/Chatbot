/**
 * Query normaliser for the context engine.
 *
 * Builds on the router's normaliser (router/services/queryNormalizer.js: NFKC, lower case, contractions, chat
 * shorthand) and adds what conversation understanding needs:
 *   - Tamil script and romanised Tamil ("Tanglish") words mapped to the English word the engine reasons with
 *     (lexicon.json → canonical). Phrases first, then single words. Tamil-script words also match by stem, since
 *     Tamil attaches suffixes ("ஒப்பிடுங்கள்" → "ஒப்பிடு").
 *   - Tokens keep combining marks (\p{M}), so Tamil words are not split apart.
 *   - Spelling correction against the engine's own vocabulary (Damerau distance 1, or 2 for long words). Words
 *     that look like proper names in the original text are never corrected.
 * The original text is kept untouched for entity extraction and for the model.
 */
import { normalizeQuery, editDistance } from '../../router/services/queryNormalizer.js';
import { replyLanguage } from '../../intelligence/language.js';

const WORD = /[\p{L}\p{M}\p{N}]+/gu;
const TAMIL = /[஀-௿]/u;
const LATIN = /[A-Za-z]/;

export const wordTokens = (text) => String(text || '').match(WORD) || [];

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Vocabulary the spelling corrector may correct towards (built once per registry version). */
const vocabularyCache = new WeakMap();
export function engineVocabulary(registry) {
  const lexicon = registry.lexicon();
  const cached = vocabularyCache.get(lexicon);
  if (cached) return cached;
  const words = new Set();
  const addText = (text) => {
    for (const word of wordTokens(String(text).toLowerCase()))
      if (word.length >= 3 && !/\d/.test(word) && !TAMIL.test(word)) words.add(word);
  };
  for (const op of Object.values(lexicon.operations)) {
    op.cues.forEach(addText);
    op.seeds.forEach((seed) => addText(seed.replace(/\{[a-z0-9_]+\}/g, ' ')));
  }
  for (const intent of registry.intents()) {
    addText(intent.description);
    intent.seeds.forEach((seed) => addText(seed.replace(/\{[a-z0-9_]+\}/g, ' ')));
  }
  for (const list of [
    lexicon.chartNouns,
    lexicon.visualForms,
    lexicon.documentNouns,
    lexicon.outputNouns,
    lexicon.languages,
    lexicon.programmingLanguages,
    lexicon.months,
    lexicon.newTopicCues,
    lexicon.mathLeads,
    ...Object.values(lexicon.mathWords),
  ])
    list.forEach(addText);
  for (const entry of [...lexicon.chartTypes, ...lexicon.formats]) addText(entry.phrase);
  // Function words are known (never corrected) but are never correction targets: "theme" must not become "these".
  const targets = new Set(words);
  for (const word of [...lexicon.stopwords, ...lexicon.referenceWords]) {
    targets.delete(word);
    addText(word);
  }
  const byLength = new Map();
  for (const word of targets) {
    if (word.length < 4) continue;
    if (!byLength.has(word.length)) byLength.set(word.length, []);
    byLength.get(word.length).push(word);
  }
  const vocabulary = { words, byLength, corrections: new Map() };
  vocabularyCache.set(lexicon, vocabulary);
  return vocabulary;
}

/** Words written with a capital letter (not at the start of a sentence): probably names, never "corrected". */
function properNameSet(original) {
  const names = new Set();
  const sentences = String(original || '').split(/[.!?\n]+/);
  for (const sentence of sentences) {
    const words = sentence.match(/[\p{L}\p{M}][\p{L}\p{M}'’.&-]*/gu) || [];
    words.forEach((word, index) => {
      if (index > 0 && /^\p{Lu}/u.test(word)) names.add(word.toLowerCase());
      if (/^\p{Lu}{2,}$/u.test(word)) names.add(word.toLowerCase());
    });
  }
  return names;
}

function correctToken(token, vocabulary, protectedWords) {
  if (token.length < 5 || /\d/.test(token) || TAMIL.test(token)) return null;
  if (vocabulary.words.has(token) || protectedWords.has(token)) return null;
  // An inflection of a known word ("exports", "charts", "converted") is a real word, not a typo.
  for (const suffix of ['s', 'es', 'ed', 'd', 'ing', 'ly', 'er'])
    if (token.endsWith(suffix) && vocabulary.words.has(token.slice(0, -suffix.length))) return null;
  if (vocabulary.corrections.has(token)) return vocabulary.corrections.get(token);
  // Two edits only for long words: shorter ones within two edits of a vocabulary word are usually real words
  // ("analytics" is not a typo of "analysis").
  const maxDistance = token.length >= 10 ? 2 : 1;
  let best = null;
  let bestDistance = maxDistance + 1;
  for (let length = token.length - maxDistance; length <= token.length + maxDistance; length++)
    for (const word of vocabulary.byLength.get(length) || []) {
      // Typos rarely touch the first letter; requiring it keeps real words ("cable") from being "corrected".
      if (word[0] !== token[0]) continue;
      const distance = editDistance(token, word, maxDistance);
      if (distance < bestDistance || (distance === bestDistance && best && word < best)) {
        best = word;
        bestDistance = distance;
      }
    }
  const result = bestDistance <= maxDistance ? best : null;
  if (vocabulary.corrections.size > 5000) vocabulary.corrections.clear();
  vocabulary.corrections.set(token, result);
  return result;
}

/**
 * @param {string} text original user text
 * @param {object} registry contextRegistry()
 * @returns {{original:string, base:string, canonical:string, tokens:string[], language:{language:string,
 *   style:string}, script:'latin'|'tamil'|'mixed'|'none', corrections:Array<{from:string,to:string}>}}
 */
export function normalizeMessage(text, registry) {
  const original = typeof text === 'string' ? text : '';
  const lexicon = registry.lexicon();
  let base = original
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[‘’‛′`´]/g, "'")
    .replace(/[“”‟″]/g, '"');

  // Phrase-level canonical forms (Tamil-script phrases may carry suffixes: match the stem).
  let canonicalSource = base;
  for (const [from, to] of lexicon.canonicalPhrases) {
    if (!canonicalSource.includes(from)) continue;
    const pattern = TAMIL.test(from)
      ? new RegExp(`(^|[^\\p{L}\\p{M}])${escapeRegex(from)}[\\p{L}\\p{M}]*`, 'gu')
      : new RegExp(
          `(^|[^\\p{L}\\p{M}\\p{N}])${escapeRegex(from)}(?=$|[^\\p{L}\\p{M}\\p{N}])`,
          'gu',
        );
    canonicalSource = canonicalSource.replace(pattern, (_, lead) => `${lead} ${to} `);
  }
  // The router normaliser handles contractions and chat shorthand on the Latin part; Tamil-script words that are
  // not in the lexicon are kept whole (with their combining marks).
  const tamilWords = [];
  const protectedSource = canonicalSource.replace(/[஀-௿]+/gu, (word) => {
    tamilWords.push(word);
    return ` tamilword${tamilWords.length - 1} `;
  });
  const routed = normalizeQuery(protectedSource).replace(
    /\btamilword(\d+)\b/g,
    (_, i) => tamilWords[i],
  );

  const vocabulary = engineVocabulary(registry);
  const protectedWords = properNameSet(original);
  const corrections = [];
  const tokens = [];
  for (const raw of wordTokens(routed)) {
    const mapped = lexicon.canonicalWords.get(raw);
    if (mapped) {
      tokens.push(...wordTokens(mapped));
      continue;
    }
    const corrected = correctToken(raw, vocabulary, protectedWords);
    if (corrected) {
      corrections.push({ from: raw, to: corrected });
      tokens.push(corrected);
    } else tokens.push(raw);
  }
  const hasTamil = TAMIL.test(original);
  const hasLatin = LATIN.test(original);
  // The original wording (punctuation kept) with spelling corrections applied, for extractors that need structure.
  let corrected = base;
  for (const { from, to } of corrections)
    corrected = corrected.replace(
      new RegExp(`(^|[^\\p{L}\\p{M}\\p{N}])${from}(?=$|[^\\p{L}\\p{M}\\p{N}])`, 'gu'),
      `$1${to}`,
    );
  return {
    original,
    base,
    corrected,
    canonical: tokens.join(' '),
    tokens,
    language: replyLanguage(original),
    script: hasTamil && hasLatin ? 'mixed' : hasTamil ? 'tamil' : hasLatin ? 'latin' : 'none',
    corrections,
  };
}
