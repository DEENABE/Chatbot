/**
 * Query normalisation shared by the heuristic engine, the TF-IDF vectoriser (training AND inference) and the
 * dataset tools. Training and inference must see byte-identical text, so there is exactly one implementation.
 *
 * Steps: Unicode NFKC, lower case, typographic quotes to ASCII, control characters removed, a few technical names
 * protected before punctuation is split (c++, c#, .net, node.js, wi-fi), contractions and common chat shorthand
 * expanded ("pls" -> "please", "isn't" -> "is not"), whitespace collapsed. The result is plain words separated by
 * single spaces; the original text is never modified for the agents that answer it.
 */

const PROTECT = [
  [/\bc\+\+/g, ' cplusplus '],
  [/\bc#/g, ' csharp '],
  [/(^|\s)\.net\b/g, ' dotnet '],
  [/\bnode\.js\b/g, ' nodejs '],
  [/\bnext\.js\b/g, ' nextjs '],
  [/\bvue\.js\b/g, ' vuejs '],
  [/\bwi-?fi\b/g, ' wifi '],
  [/\be-?mail\b/g, ' email '],
  [/\bto-?do\b/g, ' todo '],
  [/\bnotepad\+\+/g, ' notepadplusplus '],
];

const CONTRACTIONS = [
  [/\bcan'?t\b/g, 'cannot'],
  [/\bwon'?t\b/g, 'will not'],
  [/\bshan'?t\b/g, 'shall not'],
  [/\b(is|are|was|were|does|do|did|has|have|had|could|should|would|must|need)n'?t\b/g, '$1 not'],
  [/\bi'm\b/g, 'i am'],
  [/\b(it|that|what|where|who|how|there|here|he|she)'s\b/g, '$1 is'],
  [/\b(you|we|they)'re\b/g, '$1 are'],
  [/\b(i|you|we|they)'ve\b/g, '$1 have'],
  [/\b(i|you|we|they|he|she|it)'ll\b/g, '$1 will'],
  [/\b(i|you|we|they|he|she)'d\b/g, '$1 would'],
  [/\blet's\b/g, 'let us'],
];

// Chat shorthand that carries the same meaning as the long form. Only whole words; deliberately short.
const SHORTHAND = new Map(
  Object.entries({
    pls: 'please',
    plz: 'please',
    plzz: 'please',
    pleasee: 'please',
    u: 'you',
    ur: 'your',
    r: 'are',
    thx: 'thanks',
    thanx: 'thanks',
    ty: 'thanks',
    tnx: 'thanks',
    wat: 'what',
    wht: 'what',
    whats: 'what is',
    wats: 'what is',
    hows: 'how is',
    wheres: 'where is',
    im: 'i am',
    dont: 'do not',
    doesnt: 'does not',
    didnt: 'did not',
    isnt: 'is not',
    cant: 'cannot',
    wont: 'will not',
    wanna: 'want to',
    gonna: 'going to',
    gimme: 'give me',
    lemme: 'let me',
    abt: 'about',
    bcoz: 'because',
    coz: 'because',
    msg: 'message',
    pic: 'picture',
    pics: 'pictures',
    pc: 'pc',
    nite: 'night',
    tmrw: 'tomorrow',
    tmr: 'tomorrow',
    info: 'information',
  }),
);

/** Word tokens of normalised text (letters/digits of any script). */
export const tokenize = (normalized) => normalized.match(/[\p{L}\p{N}]+/gu) || [];

/**
 * @param {string} text
 * @returns {string} normalised text ('' for non-strings)
 */
export function normalizeQuery(text) {
  if (typeof text !== 'string') return '';
  let out = text.normalize('NFKC').toLowerCase();
  out = out
    .replace(/[‘’‛′`´]/g, "'")
    .replace(/[“”‟″]/g, '"')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ');
  for (const [pattern, replacement] of PROTECT) out = out.replace(pattern, replacement);
  for (const [pattern, replacement] of CONTRACTIONS) out = out.replace(pattern, replacement);
  const words = tokenize(out).map((word) => SHORTHAND.get(word) ?? word);
  return words.join(' ');
}

/**
 * Normalised text plus the signals later stages need.
 * @returns {{original:string, text:string, tokens:string[], empty:boolean}}
 */
export function analyzeQuery(text) {
  const normalized = normalizeQuery(text);
  const tokens = tokenize(normalized);
  return {
    original: typeof text === 'string' ? text : '',
    text: normalized,
    tokens,
    empty: tokens.length === 0,
  };
}

/** Optimal-string-alignment (Damerau) distance, abandoned once it exceeds `max`. */
export function editDistance(a, b, max = 2) {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const rows = a.length + 1;
  const cols = b.length + 1;
  let prevPrev = null;
  let prev = Array.from({ length: cols }, (_, j) => j);
  for (let i = 1; i < rows; i++) {
    const row = new Array(cols);
    row[0] = i;
    let best = row[0];
    for (let j = 1; j < cols; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let value = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
        value = Math.min(value, prevPrev[j - 2] + 1);
      row[j] = value;
      if (value < best) best = value;
    }
    if (best > max) return max + 1;
    prevPrev = prev;
    prev = row;
  }
  return prev[cols - 1];
}
