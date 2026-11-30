/**
 * Entity extraction for the context engine: typed values, never sentences.
 *
 * Every extractor recognises the SHAPE of a value (a year, two dates joined by a range connector, a number between
 * an operator word and another number, a capitalised name, a determiner + document noun) using the vocabulary in
 * lexicon.json. Nothing here knows any example question, company, document or topic.
 *
 * Output (validated against ENTITY_SCHEMA before anything uses it):
 *   years, dates, dateRange, numbers, arithmetic, chartTypes, wantsChart, visualForms, formats, documents,
 *   references, operations, properNouns, companies, people, comparisonTargets, topics, languages,
 *   programmingLanguages, modifiers, shape
 */
import { evaluateExpression, formatNumber } from '../../intelligence/deterministic.js';
import { validate } from './schema.js';
import { wordTokens } from './normalizer.js';

const YEAR_MIN = 1900;
const YEAR_MAX = 2100;
const isYear = (n) => Number.isInteger(n) && n >= YEAR_MIN && n <= YEAR_MAX;

const MONTH_INDEX = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};
const MONTH = String.raw`(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)`;
// One date: "2023", "FY2023", "FY23", "Q1 2024", "March 2024", "2024-03-01", "01/03/2024".
const DATE = String.raw`(?:\d{4}-\d{1,2}-\d{1,2}|\d{1,2}[/.]\d{1,2}[/.]\d{4}|(?:${MONTH}\.?\s+)?(?:q[1-4]\s*)?(?:fy\s?)?(?:19|20)\d{2}|fy\s?\d{2})`;
const RANGE_CONNECTOR = String.raw`(?:to|till|until|through|thru|upto|up\s+to|-|–|—|/)`;

const VERBS = new Set(
  `create make draw plot show display explain describe tell give write generate convert compare calculate compute
  translate open close launch find list analyze analyse summarize summarise build design help need want get produce
  prepare draft export download save change switch turn use add include remove delete update improve rewrite
  continue resume forget ignore remind recall define teach solve evaluate rank benchmark visualize visualise check
  fix debug implement refactor review send email read extract merge split sort filter count search install set
  increase decrease enable disable start stop run play keep redo render plan estimate predict forecast
  simplify shorten lengthen expand elaborate rephrase reword polish refine adjust modify edit format clean
  highlight extend shrink trim condense paraphrase proofread correct clarify detail list outline organise organize
  move copy rename upload attach print share post publish schedule book order buy pay sell recommend suggest
  advise teach learn study practice compose narrate tell story sing say mean cause causes happen work works
  is are was were do does did can could would should will`
    .split(/\s+/)
    .filter(Boolean),
);
const AUXILIARIES = new Set([
  'is',
  'are',
  'was',
  'were',
  'do',
  'does',
  'did',
  'can',
  'could',
  'would',
  'should',
  'will',
]);
const QUESTION_START =
  /^(?:who|what|when|where|which|whose|why|how|is|are|was|were|do|does|did|can|could|should|would|will|shall|may)\b/i;
const COMMON_SENTENCE_START = new Set(
  `i a an the this that these those it what who when where which why how can could would should will please
  create make draw plot show explain describe tell give write generate convert compare calculate translate open
  close find list analyze analyse summarize summarise build design help hi hello hey thanks thank ok okay yes no
  and also but so then now just only same use add include change switch turn continue forget ignore remind
  is are was were do does did my our your their let lets kindly`.split(/\s+/),
);
const NOT_NAMES = new Set(
  `pdf csv json xml html docx xlsx pptx txt md word excel powerpoint ai ml api ui ux faq ok id url usd inr eur
  i im me q1 q2 q3 q4 fy am pm mon tue wed thu fri sat sun monday tuesday wednesday thursday friday saturday
  sunday`.split(/\s+/),
);

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Compiled patterns are cached: the lexicon is fixed per registry version, so building them per message is waste.
const regexCache = new Map();
function rx(source, flags = '') {
  const key = `${flags}|${source}`;
  let re = regexCache.get(key);
  if (!re) {
    if (regexCache.size > 2000) regexCache.clear();
    re = new RegExp(source, flags);
    regexCache.set(key, re);
  }
  re.lastIndex = 0;
  return re;
}

/** Token-level phrase lookup over the canonical text. */
function phraseIndex(tokens) {
  const padded = ` ${tokens.join(' ')} `;
  const positions = (phrase) => {
    const out = [];
    const needle = ` ${phrase} `;
    let from = 0;
    for (;;) {
      const at = padded.indexOf(needle, from);
      if (at < 0) break;
      out.push(padded.slice(0, at + 1).split(' ').length - 2);
      from = at + 1;
    }
    return out;
  };
  return { padded, has: (phrase) => padded.includes(` ${phrase} `), positions };
}

// ------------------------------------------------------------------------------------------------ dates

function parseDate(raw, now) {
  const text = String(raw).trim().toLowerCase();
  let m = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (m) return { text: raw, year: +m[1], month: +m[2], day: +m[3], kind: 'date' };
  m = text.match(/^(\d{1,2})[/.](\d{1,2})[/.](\d{4})$/);
  if (m) return { text: raw, year: +m[3], month: +m[2], day: +m[1], kind: 'date' };
  m = text.match(/^fy\s?(\d{2})$/);
  if (m) return { text: raw, year: 2000 + +m[1], kind: 'fiscal_year' };
  m = text.match(rx(`^(?:(${MONTH})\\.?\\s+)?(?:q([1-4])\\s*)?(?:fy\\s?)?(\\d{4})$`, 'i'));
  if (!m) return null;
  const year = +m[3];
  if (!isYear(year)) return null;
  const out = { text: raw, year, kind: /fy/.test(text) ? 'fiscal_year' : 'year' };
  if (m[1]) {
    out.month = MONTH_INDEX[m[1].replace(/\.$/, '')] || null;
    out.kind = 'month';
  }
  if (m[2]) {
    out.quarter = +m[2];
    out.kind = 'quarter';
  }
  void now;
  return out;
}

function extractDates(base, now) {
  const dates = [];
  const seen = new Set();
  const re = rx(`(?<![\\w.])${DATE}(?![\\w])`, 'gi');
  for (const match of base.matchAll(re)) {
    const parsed = parseDate(match[0], now);
    if (!parsed || seen.has(match.index)) continue;
    seen.add(match.index);
    dates.push({ ...parsed, index: match.index });
  }
  return dates;
}

const dateKey = (d) =>
  d.year * 10000 + (d.month || (d.quarter ? d.quarter * 3 - 2 : 1)) * 100 + (d.day || 1);

/** A period stated in the message: explicit range, open range or relative range. */
function extractDateRange(base, dates, now) {
  const year = now.getFullYear();
  const ranges = [];
  // English order: [from|between|since] DATE connector DATE
  const en = rx(
    `(?:(from|between|since|starting(?:\\s+from)?|for)\\s+(?:the\\s+)?(?:years?\\s+|period\\s+)?)?(${DATE})\\s*(${RANGE_CONNECTOR}|and)\\s*(${DATE})`,
    'gi',
  );
  for (const m of base.matchAll(en)) {
    const [, lead, a, connector, b] = m;
    if (/^and$/i.test(connector) && !/between/i.test(lead || '')) continue;
    const start = parseDate(a, now);
    let end = parseDate(b, now);
    // "2023-24", "FY2023-24": a two-digit end year in the same century.
    if (!end && /^\d{2}$/.test(b) && start)
      end = { text: b, year: Math.floor(start.year / 100) * 100 + +b, kind: start.kind };
    if (!start || !end) continue;
    ranges.push({
      text: m[0].trim(),
      start,
      end,
      connector: connector.toLowerCase().replace(/\s+/g, ' '),
      explicit: !!lead || !/^[-–—/]$/.test(connector),
      index: m.index,
    });
  }
  // "2023-24" short form (not caught above because "24" is not a DATE).
  for (const m of base.matchAll(
    /(?<![\w.])((?:fy\s?)?(?:19|20)\d{2})\s*[-–/]\s*(\d{2})(?![\w\d])/gi,
  )) {
    const start = parseDate(m[1], now);
    if (!start) continue;
    const endYear = Math.floor(start.year / 100) * 100 + +m[2];
    if (endYear <= start.year || ranges.some((r) => r.index === m.index)) continue;
    ranges.push({
      text: m[0],
      start,
      end: { text: m[2], year: endYear, kind: start.kind },
      connector: '-',
      explicit: true,
      index: m.index,
    });
  }
  // Tamil order: DATE [la] irundhu|mudhal|முதல்|இருந்து DATE [varai|வரை]
  const ta = rx(
    `(${DATE})\\s*(?:la\\s+|il\\s+|ல்\\s*)?(?:irundhu|irunthu|lerndhu|mudhal|முதல்|இருந்து)\\s*(${DATE})\\s*(?:varai|vara|வரை)?`,
    'giu',
  );
  for (const m of base.matchAll(ta)) {
    const start = parseDate(m[1], now);
    const end = parseDate(m[2], now);
    if (start && end)
      ranges.push({
        text: m[0].trim(),
        start,
        end,
        connector: 'varai',
        explicit: true,
        index: m.index,
      });
  }
  if (ranges.length) {
    const best = ranges.sort(
      (a, b) => Number(b.explicit) - Number(a.explicit) || a.index - b.index,
    )[0];
    const { index, ...range } = best;
    void index;
    const reversed = dateKey(range.start) > dateKey(range.end);
    return { ...range, reversed, open: null };
  }
  // Months without a year ("from January to June"): the current year, marked as assumed so the task's own year can
  // replace it.
  const monthOnly = base.match(
    new RegExp(
      `\\b(?:from\\s+|between\\s+)?(${MONTH})\\.?\\s*(?:to|till|until|through|-|–|and)\\s*(${MONTH})\\b(?!\\.?\\s*(?:19|20)\\d{2})`,
      'i',
    ),
  );
  if (monthOnly) {
    const a = MONTH_INDEX[monthOnly[1].toLowerCase()];
    const b = MONTH_INDEX[monthOnly[2].toLowerCase()];
    if (a && b)
      return {
        text: monthOnly[0],
        start: { year, month: a, kind: 'month' },
        end: { year, month: b, kind: 'month' },
        connector: 'to',
        explicit: true,
        assumedYear: true,
        reversed: a > b,
        open: null,
      };
  }
  // Relative: "last 3 years", "past five years", "next 2 years", "this year", "last year".
  const words = {
    one: 1,
    two: 2,
    three: 3,
    four: 4,
    five: 5,
    six: 6,
    seven: 7,
    eight: 8,
    nine: 9,
    ten: 10,
  };
  let m = base.match(
    /\b(last|past|previous|next|coming)\s+(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten)\s+years?\b/i,
  );
  if (m) {
    const n = words[m[2].toLowerCase()] ?? +m[2];
    const future = /next|coming/i.test(m[1]);
    return {
      text: m[0],
      start: { year: future ? year + 1 : year - n, kind: 'year' },
      end: { year: future ? year + n : year - 1, kind: 'year' },
      connector: 'relative',
      explicit: true,
      relative: true,
      reversed: false,
      open: null,
    };
  }
  // Open ranges: "since 2020", "from 2020 onwards", "till 2025", "until 2025", "before 2020", "after 2020".
  m = base.match(
    rx(`\\b(since|from|after|starting(?:\\s+from)?)\\s+(${DATE})(\\s+onwards?)?`, 'i'),
  );
  if (m && (/since|after|starting/i.test(m[1]) || m[3])) {
    const start = parseDate(m[2], now);
    if (start)
      return {
        text: m[0],
        start,
        end: { year, kind: 'year' },
        connector: m[1].toLowerCase(),
        explicit: true,
        open: 'end',
        reversed: false,
      };
  }
  m = base.match(rx(`\\b(till|until|upto|up to|before|through)\\s+(${DATE})`, 'i'));
  if (m) {
    const end = parseDate(m[2], now);
    if (end)
      return {
        text: m[0],
        start: null,
        end,
        connector: m[1].toLowerCase(),
        explicit: true,
        open: 'start',
        reversed: false,
      };
  }
  void dates;
  return null;
}

// ------------------------------------------------------------------------------------------- arithmetic

/**
 * The arithmetic the message asks for, written with symbols ("2023 minus 2026" -> "2023 - 2026"), or null.
 * `explicit` says the wording itself asks for a calculation (a math lead such as "calculate", an operator word,
 * or "=" / "?" after the expression). A bare "2023-2026" is NOT explicit: it is also a way to write a period.
 */
function extractArithmetic(base, tokens, lexicon) {
  const NUM = String.raw`-?\d[\d,]*(?:\.\d+)?`;
  let text = base.replace(/[×]/g, '*').replace(/[÷]/g, '/');
  let wordOperators = false;
  // Structural forms first: "subtract A from B" = B - A, "difference between A and B", "sum/product of A and B".
  const structural = [
    [rx(`\\bsubtract\\s+(${NUM})\\s+from\\s+(${NUM})`, 'i'), (a, b) => `${b} - ${a}`],
    [
      rx(`\\b(?:the\\s+)?difference\\s+(?:between|of)\\s+(${NUM})\\s+and\\s+(${NUM})`, 'i'),
      (a, b) => `${a} - ${b}`,
    ],
    [rx(`\\b(?:the\\s+)?sum\\s+of\\s+(${NUM})\\s+and\\s+(${NUM})`, 'i'), (a, b) => `${a} + ${b}`],
    [
      rx(`\\b(?:the\\s+)?product\\s+of\\s+(${NUM})\\s+and\\s+(${NUM})`, 'i'),
      (a, b) => `${a} * ${b}`,
    ],
    [rx(`\\badd\\s+(${NUM})\\s+(?:and|to)\\s+(${NUM})`, 'i'), (a, b) => `${a} + ${b}`],
    [rx(`\\bmultiply\\s+(${NUM})\\s+(?:by|and|with)\\s+(${NUM})`, 'i'), (a, b) => `${a} * ${b}`],
    [rx(`\\bdivide\\s+(${NUM})\\s+by\\s+(${NUM})`, 'i'), (a, b) => `${a} / ${b}`],
    [rx(`\\b(?:square\\s+root|sqrt)\\s+of\\s+(${NUM})`, 'i'), (a) => `sqrt(${a})`],
    // "18% GST on 2499", "15 percent discount on 1200", "7.5% of 84000"
    [
      rx(`(${NUM})\\s*(?:%|percent)\\s+(?:[a-z]+\\s+){0,2}(?:on|of)\\s+(${NUM})`, 'i'),
      (a, b) => `${b} * ${a} / 100`,
    ],
  ];
  for (const [re, build] of structural) {
    const m = text.match(re);
    if (m) {
      text = text.replace(m[0], ` ${build(m[1], m[2])} `);
      wordOperators = true;
    }
  }
  // Operator words between two numbers: "2023 minus 2026", "5 into 3", "12 x 4", Tanglish/Tamil words too.
  for (const [symbol, words] of Object.entries(lexicon.mathWords)) {
    for (const word of words) {
      const re = rx(`(${NUM})\\s+${escapeRegex(word).replace(/\\ /g, '\\s+')}\\s+(${NUM})`, 'gi');
      if (re.test(text)) {
        text = text.replace(re, `$1 ${symbol} $2`);
        wordOperators = true;
      }
    }
  }
  const expressions = [
    ...(text.match(
      /(?:\b(?:sqrt|abs|log|ln|sin|cos|tan|round|floor|ceil)\s*\(\s*)?[-(]*\s*\d[\d,]*(?:\.\d+)?\s*\)?(?:\s*[-+*/^%]\s*[(]*\s*(?:\b(?:sqrt|abs|log|ln|sin|cos|tan|round|floor|ceil)\s*\(\s*)?-?\d[\d,]*(?:\.\d+)?\s*\)*)+/gi,
    ) || []),
    // A single function call: "sqrt(1764)" (also what "square root of 1764" becomes).
    ...(text.match(
      /\b(?:sqrt|abs|log|ln|sin|cos|tan|round|floor|ceil)\s*\(\s*-?\d[\d,]*(?:\.\d+)?\s*\)/gi,
    ) || []),
  ];
  if (!expressions.length) return null;
  // The longest operator expression is the calculation.
  const expression = expressions
    .map((e) => e.trim())
    .filter(
      (e) =>
        /\d\s*[-+*/^%]\s*[-(]*\s*\d|\)\s*[-+*/^%]|[-+*/^%]\s*\(/.test(e) ||
        /^(?:sqrt|abs|log|ln|sin|cos|tan|round|floor|ceil)\s*\(/i.test(e),
    )
    .sort((a, b) => b.length - a.length)[0];
  if (!expression) return null;
  const value = evaluateExpression(expression);
  if (value === null) return null;
  const operators = [...new Set(expression.match(/[-+*/^%]/g) || [])];
  const lead = lexicon.mathLeads.some((phrase) =>
    ` ${tokens.join(' ')} `.startsWith(` ${phrase} `),
  );
  const asksResult = /=\s*\??\s*$|\?\s*$/.test(base.trim()) || /\b(?:equals?|result)\b/i.test(base);
  // Two 4-digit years joined only by a dash look exactly like a period ("2023-2026").
  const yearsOnly = /^\(?\s*(?:19|20)\d{2}\s*[-–—]\s*(?:19|20)\d{2}\s*\)?$/.test(expression);
  const residue = base
    .replace(expression, ' ')
    .replace(/[^\p{L}\p{M}]+/gu, ' ')
    .trim();
  return {
    expression,
    value,
    display: `${expression} = ${formatNumber(value)}`,
    operators,
    wordOperators,
    explicit: wordOperators || lead || asksResult,
    yearsOnly,
    // Nothing but the expression (and a math lead): it can be answered without a model.
    // Answerable without a model only when little else is said ("whats 18% GST on 2499"), not inside a longer
    // question that merely contains numbers ("what if sales grow 10% on 2024 levels and costs fall").
    pure: !residue || ((lead || wordOperators) && residue.split(/\s+/).length <= 4),
  };
}

// --------------------------------------------------------------------------------------------- phrases

function synonymMatches(index, entries) {
  const found = [];
  for (const { phrase, canonical } of entries) {
    for (const position of index.positions(phrase)) {
      if (found.some((f) => position >= f.position && position < f.position + f.length)) continue;
      found.push({ value: canonical, phrase, position, length: phrase.split(' ').length });
    }
  }
  return found.sort((a, b) => a.position - b.position);
}

const FORMAT_TRIGGERS = new Set([
  'to',
  'into',
  'as',
  'in',
  'a',
  'an',
  'the',
  'convert',
  'export',
  'save',
  'generate',
  'download',
  'create',
  'make',
  'give',
  'need',
  'want',
  'get',
  'produce',
  'prepare',
  'this',
  'that',
  'it',
]);
const AMBIGUOUS_FORMAT_WORDS = new Set([
  'word',
  'doc',
  'slides',
  'deck',
  'presentation',
  'image',
  'picture',
  'md',
  'png',
  'jpg',
  'jpeg',
]);

const OUTPUT_VERBS = new Set([
  'convert',
  'export',
  'save',
  'generate',
  'download',
  'create',
  'make',
  'give',
  'need',
  'want',
  'get',
  'produce',
  'prepare',
  'print',
  'send',
]);

/**
 * File formats named in the message. `target` means the format is what the user wants produced ("convert it to
 * Word", "generate PDF", "save as excel") rather than a mention of an existing file ("the PDF I uploaded").
 */
function extractFormats(tokens, index, lexicon) {
  const formats = [];
  for (const match of synonymMatches(index, lexicon.formats)) {
    const before = tokens[match.position - 1];
    const before2 = tokens[match.position - 2];
    const after = tokens[match.position + match.length];
    const ambiguous = match.length === 1 && AMBIGUOUS_FORMAT_WORDS.has(match.phrase);
    const article = ['a', 'an', 'the', 'this', 'that', 'it'].includes(before);
    // "to Word", "into an excel file", "as PDF": the format after a direction word is what is wanted.
    const directed =
      ['to', 'into', 'as', 'in'].includes(before) ||
      (article && ['to', 'into', 'as', 'in'].includes(before2));
    // "generate PDF", "make it a pdf", "create a Word report": an output verb shortly before it.
    const verbNear = tokens
      .slice(Math.max(0, match.position - 4), match.position)
      .some((t) => OUTPUT_VERBS.has(t));
    const target = directed || verbNear || ['version', 'copy', 'format', 'export'].includes(after);
    const triggered =
      target ||
      (FORMAT_TRIGGERS.has(before) && FORMAT_TRIGGERS.has(before2)) ||
      ['file', 'document', 'format', 'version', 'copy', 'report', 'sheet'].includes(after);
    if (ambiguous && !triggered) continue;
    if (!formats.some((f) => f.value === match.value))
      formats.push({
        value: match.value,
        phrase: match.phrase,
        position: match.position,
        strong: !ambiguous || triggered,
        target,
        directed,
      });
  }
  // "convert the PDF to Word": when one format is the direction's object, the others are the source.
  if (formats.some((f) => f.directed)) for (const f of formats) f.target = f.directed;
  // "make this docx a pdf": with two formats, the one behind a determiner is the file being converted.
  else if (formats.length > 1)
    for (const f of formats)
      if (['this', 'that', 'the', 'my', 'our', 'your'].includes(tokens[f.position - 1]))
        f.target = false;
  return formats;
}

function extractChartTypes(tokens, index, lexicon) {
  const wantsChart =
    lexicon.chartNouns.some((noun) => index.has(noun)) || /\bhistogram\b/.test(index.padded);
  const out = [];
  for (const match of synonymMatches(index, lexicon.chartTypes)) {
    // A bare "line", "area" or "bar" is a chart type only next to a chart noun ("line chart") or in a short
    // message that is about changing a chart ("make it bars").
    const single = match.length === 1;
    if (single && !wantsChart && tokens.length > 6) continue;
    if (!out.some((c) => c.value === match.value))
      out.push({
        value: match.value,
        phrase: match.phrase,
        position: match.position,
        weak: single && !wantsChart,
      });
  }
  return { chartTypes: out, wantsChart };
}

const DOC_KIND = {
  pdf: 'pdf',
  word: 'docx',
  'word document': 'docx',
  doc: 'docx',
  docx: 'docx',
  excel: 'xlsx',
  spreadsheet: 'xlsx',
  sheet: 'xlsx',
  workbook: 'xlsx',
  presentation: 'pptx',
  deck: 'pptx',
  slides: 'pptx',
};

function extractDocuments(original, base, tokens, index, lexicon) {
  const documents = [];
  const kindOf = (ext) =>
    ext.toLowerCase().replace(/^doc$/, 'docx').replace(/^xls$/, 'xlsx').replace(/^ppt$/, 'pptx');
  // Quoted names may contain spaces ("Board minutes.docx"); unquoted ones are one token (report_v2.pdf).
  for (const m of original.matchAll(
    /["“']([^"”'\n]{1,120}?\.(pdf|docx?|xlsx?|xlsm|csv|pptx?|txt|md|json|rtf|odt))["”']/giu,
  ))
    documents.push({ name: m[1].trim(), kind: kindOf(m[2]), reference: 'name' });
  for (const m of original.matchAll(
    /(?:^|[\s(])([\p{L}\p{N}_()\-.]+\.(pdf|docx?|xlsx?|xlsm|csv|pptx?|txt|md|json|rtf|odt))(?=$|[\s"'),;:!?”]|\.(?:\s|$))/giu,
  ))
    if (!documents.some((d) => d.name.endsWith(m[1])))
      documents.push({ name: m[1], kind: kindOf(m[2]), reference: 'name' });
  const determiners =
    '(this|that|these|those|the|my|our|your|uploaded|attached|shared|previous|earlier|last|same|above|given|sent|old)';
  const nouns = lexicon.documentNouns.map(escapeRegex).join('|');
  const re = rx(`\\b${determiners}\\s+(?:[\\p{L}\\p{N}-]+\\s+){0,2}?(${nouns})s?\\b`, 'giu');
  for (const m of base.matchAll(re)) {
    const noun = m[2].toLowerCase();
    const window = base.slice(Math.max(0, m.index - 40), m.index + m[0].length + 60);
    documents.push({
      reference: m[1].toLowerCase(),
      phrase: m[0],
      noun,
      kind: DOC_KIND[noun] || null,
      uploaded: /\b(?:upload(?:ed)?|attach(?:ed)?|shared|sent|gave you|i gave)\b/.test(window),
      earlier:
        /\b(?:earlier|previous(?:ly)?|last|before|yesterday|other chat|another chat|old)\b/.test(
          window,
        ),
    });
  }
  // "the PDF I uploaded", "the file I shared"
  for (const m of base.matchAll(
    rx(
      `\\b(${nouns})\\s+(?:that\\s+|which\\s+)?(?:i|we)\\s+(?:just\\s+)?(?:uploaded|attached|shared|sent|gave you)`,
      'giu',
    ),
  ))
    if (!documents.some((d) => d.noun === m[1].toLowerCase() && d.uploaded))
      documents.push({
        reference: 'uploaded',
        phrase: m[0],
        noun: m[1].toLowerCase(),
        kind: DOC_KIND[m[1].toLowerCase()] || null,
        uploaded: true,
        earlier: /earlier|before|previous|yesterday/.test(base),
      });
  void tokens;
  void index;
  return documents;
}

// ----------------------------------------------------------------------------------------- names

function extractProperNouns(original, lexicon) {
  const names = [];
  for (const sentence of String(original).split(/(?<=[.!?\n])\s*/)) {
    const words = [...sentence.matchAll(/[\p{L}\p{M}][\p{L}\p{M}\p{N}'’.&-]*/gu)].map((m) =>
      m[0].replace(/[.'’]+$/, ''),
    );
    let current = [];
    const flush = () => {
      while (current.length && ['of', 'and', '&', 'the'].includes(current.at(-1).toLowerCase()))
        current.pop();
      if (current.length) names.push(current.join(' '));
      current = [];
    };
    words.forEach((word, i) => {
      const lower = word.toLowerCase();
      const capital = /^\p{Lu}/u.test(word);
      const acronym = /^\p{Lu}{2,6}$/u.test(word) && !NOT_NAMES.has(lower);
      const joiner =
        current.length &&
        ['of', 'and', '&', 'the'].includes(lower) &&
        /^\p{Lu}/u.test(words[i + 1] || '');
      const startOfSentence = i === 0 && !current.length;
      const next = words[i + 1] || '';
      // "Indian software companies": a demonym in front of a lower-case noun describes, it does not name.
      const demonym =
        !current.length && /(?:ian|ese|ish|ean|can)$/i.test(word) && /^\p{Ll}/u.test(next);
      const usable =
        (capital || acronym) &&
        !/\d/.test(word) &&
        !demonym &&
        !NOT_NAMES.has(lower) &&
        !lexicon.months.includes(lower) &&
        !lexicon.languages.includes(lower) &&
        !(startOfSentence && (COMMON_SENTENCE_START.has(lower) || VERBS.has(lower))) &&
        !(word.length === 1);
      if (usable || joiner) current.push(word);
      else flush();
    });
    flush();
  }
  return [...new Set(names)];
}

/** Things named after a comparison word: "compare with infosys and wipro", "vs Zoho", "add Siemens too". */
function extractComparisonTargets(base, lexicon, properNouns = []) {
  const STOP = new Set([...lexicon.stopwords].filter((w) => !['and'].includes(w)));
  const named = new Set(
    properNouns.flatMap((n) => [n.toLowerCase(), ...n.toLowerCase().split(/\s+/)]),
  );
  const targets = [];
  // Strong cues always introduce things to compare; weak ones ("add", "include", "along with") only when what follows
  // is a name ("add SQLite too") — "add type hints" is a refinement, not a comparison.
  const re =
    /\b(?:(compare(?:d)?(?:\s+(?:it|this|that|them))?\s+(?:with|to|against)|compared\s+to|versus|vs\.?|against)|(along\s+with|together\s+with|also\s+include|add|include))\s+([^.?!;\n]{1,80})/gi;
  for (const m of base.matchAll(re)) {
    const weak = !m[1];
    const tail = m[3].split(
      /\b(?:in|for|from|to|as|on|over|by|during|between|using|into|with)\b|[,]/i,
    )[0];
    for (const part of tail.split(/\band\b|&|\//i)) {
      const words = wordTokens(part).filter((w) => !STOP.has(w) && !/^\d+$/.test(w));
      const name = words.join(' ').trim();
      if (!name || name.length > 60 || ['it', 'this', 'that', 'too', 'also'].includes(name))
        continue;
      if (weak && !words.every((w) => named.has(w) || ['too', 'also'].includes(w))) continue;
      targets.push(name.replace(/\s+(?:too|also)$/, ''));
    }
  }
  return [...new Set(targets)];
}

// ----------------------------------------------------------------------------------------- topics

/**
 * Topic phrases: runs of content words, joined across a single linking preposition ("tourist arrivals in goa",
 * "history of tea trade"). Longest phrase first. Operation words, value words and generic nouns are not topics.
 */
function extractTopics(tokens, lexicon, exclude) {
  const skip = new Set([...lexicon.stopwords, ...lexicon.nonTopicWords, ...exclude]);
  const isContent = (t) =>
    t.length > 1 &&
    !skip.has(t) &&
    !/^\d+$/.test(t) &&
    !lexicon.referenceWords.has(t) &&
    !lexicon.months.includes(t);
  const LINKS = new Set(['of', 'in', 'for', 'at', 'by', 'on', 'from']);
  const chunks = [];
  let current = [];
  let start = 0;
  tokens.forEach((token, i) => {
    if (isContent(token)) {
      if (!current.length) start = i;
      current.push(token);
      return;
    }
    // "arrivals in goa": a link word between two content words stays inside the phrase.
    if (
      current.length &&
      LINKS.has(token) &&
      isContent(tokens[i + 1] || '') &&
      !/^\d/.test(tokens[i + 1] || '')
    ) {
      current.push(token);
      return;
    }
    if (current.length) chunks.push({ text: current.join(' '), start });
    current = [];
  });
  if (current.length) chunks.push({ text: current.join(' '), start });
  return chunks
    .sort((a, b) => b.text.split(' ').length - a.text.split(' ').length || a.start - b.start)
    .map((c) => c.text)
    .filter((t, i, all) => all.indexOf(t) === i)
    .slice(0, 4);
}

// ----------------------------------------------------------------------------------------- schema

const DATE_SCHEMA = {
  type: ['object', 'null'],
  properties: {
    year: { type: 'integer', minimum: YEAR_MIN, maximum: YEAR_MAX },
    month: { type: ['integer', 'null'], minimum: 1, maximum: 12 },
    day: { type: ['integer', 'null'], minimum: 1, maximum: 31 },
  },
};
export const ENTITY_SCHEMA = {
  type: 'object',
  required: [
    'years',
    'numbers',
    'chartTypes',
    'formats',
    'documents',
    'references',
    'operations',
    'topics',
    'shape',
  ],
  properties: {
    years: { type: 'array', items: { type: 'integer', minimum: YEAR_MIN, maximum: YEAR_MAX } },
    dateRange: {
      type: ['object', 'null'],
      properties: { start: DATE_SCHEMA, end: DATE_SCHEMA, reversed: { type: 'boolean' } },
    },
    numbers: {
      type: 'array',
      items: { type: 'object', required: ['value'], properties: { value: { type: 'number' } } },
    },
    arithmetic: {
      type: ['object', 'null'],
      properties: { expression: { type: 'string' }, value: { type: 'number' } },
    },
    chartTypes: {
      type: 'array',
      items: {
        type: 'object',
        required: ['value'],
        properties: {
          value: { type: 'string', enum: ['bar', 'line', 'pie', 'area', 'scatter', 'histogram'] },
        },
      },
    },
    formats: { type: 'array', items: { type: 'object', required: ['value'] } },
    documents: { type: 'array', items: { type: 'object' } },
    references: { type: 'object' },
    operations: { type: 'array', items: { type: 'object', required: ['id', 'cue'] } },
    topics: { type: 'array', items: { type: 'string', maxLength: 200 } },
    languages: { type: 'array', items: { type: 'string' } },
    shape: { type: 'object', required: ['tokenCount', 'elliptical', 'selfContained'] },
  },
};

// ------------------------------------------------------------------------------------------- main

/**
 * @param {ReturnType<import('./normalizer.js').normalizeMessage>} normalized
 * @param {object} registry contextRegistry()
 * @param {{now?: Date}} [options]
 */
export function extractEntities(normalized, registry, { now = new Date() } = {}) {
  const lexicon = registry.lexicon();
  const { original, tokens } = normalized;
  // Lower-cased original wording with spelling corrections applied (punctuation kept for structure).
  const base = normalized.corrected ?? normalized.base;
  const index = phraseIndex(tokens);

  const dates = extractDates(base, now);
  const dateRange = extractDateRange(base, dates, now);
  const arithmetic = extractArithmetic(base, tokens, lexicon);
  const years = [...new Set(dates.map((d) => d.year).filter(isYear))];
  const numbers = [
    ...base.matchAll(
      /(?<![\w.])-?\d[\d,]*(?:\.\d+)?(?:\s*(%|percent|k|m|mn|million|billion|bn|cr|crore|lakhs?))?(?![\w])/gi,
    ),
  ]
    .map((m) => ({
      text: m[0].trim(),
      value: Number(m[0].replace(/[^\d.-]/g, '')),
      unit: m[1]?.toLowerCase() || null,
    }))
    .filter((n) => Number.isFinite(n.value));

  const { chartTypes, wantsChart } = extractChartTypes(tokens, index, lexicon);
  const visualForms = lexicon.visualForms.filter((form) => index.has(form));
  const formats = extractFormats(tokens, index, lexicon);
  const documents = extractDocuments(original, base, tokens, index, lexicon);

  const properNouns = extractProperNouns(original, lexicon).filter(
    (name) => !documents.some((d) => d.name && d.name.toLowerCase().includes(name.toLowerCase())),
  );
  const comparisonTargets = extractComparisonTargets(base, lexicon, properNouns);

  // Operations: every cue present, kept only when the entities the operation needs are there too
  // ("create a pie chart" is not an EXPORT: no file format is asked for).
  const satisfied = {
    chart_type: chartTypes.length > 0,
    visual_form: visualForms.length > 0,
    file_format: formats.some((f) => f.target),
    entities: comparisonTargets.length > 0 || properNouns.length > 0,
  };
  const operations = [];
  for (const op of Object.values(lexicon.operations)) {
    if (op.needs.length && !op.needs.some((need) => satisfied[need])) continue;
    for (const cue of op.cues) {
      const positions = index.positions(cue);
      if (positions.length) {
        operations.push({ id: op.id, cue, position: positions[0] });
        break;
      }
    }
  }
  operations.sort((a, b) => a.position - b.position || b.cue.length - a.cue.length);

  const referenceHits = tokens.filter((t) => lexicon.referenceWords.has(t));
  // "the chart", "your previous answer", "the coffee exports chart": a determiner, up to three modifiers, an output noun.
  const outputRef = lexicon.outputNouns.find((noun) =>
    rx(
      `\\b(?:the|that|this|your|my|previous|last|earlier|above|same)\\s+(?:\\w+\\s+){0,3}${escapeRegex(noun)}s?\\b`,
    ).test(index.padded),
  );
  const ordinal = index.padded.match(
    /\b(first|second|third|fourth|fifth|last|next|previous|\d+(?:st|nd|rd|th))\s+(point|item|one|step|bullet|row|option|example|part|section|chart|company)\b/,
  );
  const references = {
    anaphora: [...new Set(referenceHits)],
    // "two MORE examples", "ANOTHER one", "the REST": adds to something already given.
    additive: tokens.some((t) => lexicon.additiveWords.has(t)),
    previous: /\b(?:previous|earlier|above|before|last time|prior)\b/.test(index.padded),
    same: index.has('same') || index.has('similar'),
    again: index.has('again'),
    instead: index.has('instead'),
    output: outputRef || null,
    ordinal: ordinal ? ordinal[0] : null,
  };
  const newTopicCue = lexicon.newTopicCues.find((cue) => index.has(cue)) || null;

  const businessContext =
    /\b(?:compan(?:y|ies)|firm|corp|revenue|market|benchmark|stock|share|profit|industry|startup|brand|vendor|competitor)s?\b/i.test(
      base,
    );
  const personCue = rx(
    `\\b(?:${[...lexicon.personCues].join('|')}|name is|named|called)\\s+([\\p{Lu}][\\p{L}'’-]+)`,
    'gu',
  );
  const people = [...original.matchAll(personCue)].map((m) => m[1]);
  const companies = [];
  for (const name of [
    ...properNouns.filter((name) => {
      const parts = name.toLowerCase().split(/\s+/);
      return (
        parts.some((p) => lexicon.companySuffixes.has(p)) ||
        businessContext ||
        comparisonTargets.includes(name.toLowerCase())
      );
    }),
    ...comparisonTargets.filter((t) => !lexicon.chartNouns.includes(t)),
  ])
    if (!people.includes(name) && !companies.some((c) => c.toLowerCase() === name.toLowerCase()))
      companies.push(name);

  const languages = lexicon.languages.filter((lang) =>
    rx(
      `\\b(?:in|to|into|as)\\s+${lang}\\b|\\b${lang}\\s+(?:translation|version|language|in)\\b`,
    ).test(index.padded),
  );
  const codeContext =
    /\b(?:code|program|script|function|class|method|api|compile|syntax|bug|error|query|app|application)\b/.test(
      index.padded,
    );
  const programmingLanguages = lexicon.programmingLanguages.filter(
    (lang) =>
      index.has(lang) &&
      (codeContext ||
        !['go', 'react', 'node', 'swift', 'rust', 'ruby', 'html', 'css'].includes(lang)),
  );

  const modifiers = {
    detail:
      /\b(?:more detail(?:ed)?|in detail|elaborate|expand|longer|deeper|in depth|detailed)\b/.test(
        index.padded,
      )
        ? 'more'
        : /\b(?:shorter|concise|brief|briefly|short|summari[sz]e|tl dr|in short)\b/.test(
              index.padded,
            )
          ? 'less'
          : null,
    tone: /\b(?:formal|professional)\b/.test(index.padded)
      ? 'formal'
      : /\b(?:simple|simpler|simplify|easy|beginner)\b/.test(index.padded)
        ? 'simple'
        : null,
    limit: (() => {
      const m = index.padded.match(/\btop\s+(\d{1,3})\b/);
      return m ? Number(m[1]) : null;
    })(),
  };

  const exclude = [
    ...lexicon.chartNouns,
    ...chartTypes.flatMap((c) => c.phrase.split(' ')),
    ...formats.flatMap((f) => f.phrase.split(' ')),
    ...Object.values(lexicon.operations).flatMap((op) => op.cues.filter((c) => !c.includes(' '))),
    // The words that express this message's operation ("keep going", "same format") are not its topic.
    ...operations.flatMap((op) => op.cue.split(' ')),
    ...documents.flatMap((d) => (d.noun ? [d.noun, `${d.noun}s`] : [])),
    'document',
    'documents',
    'doc',
    'docs',
    'file',
    'files',
    'attachment',
    'upload',
    ...lexicon.outputNouns,
    ...lexicon.mathLeads.flatMap((m) => m.split(' ')),
    ...Object.values(lexicon.mathWords)
      .flat()
      .flatMap((m) => m.split(' ')),
    ...lexicon.languages,
  ];
  const topics = extractTopics(tokens, lexicon, exclude);

  // Shape of the message: how much of it stands on its own.
  const contentTokens = tokens.filter(
    (t) => !lexicon.stopwords.has(t) && !lexicon.referenceWords.has(t) && !/^\d+$/.test(t),
  );
  // Tamil and Tanglish put the question word anywhere ("summer la enna saapidalam" — what to eat in summer).
  const nonEnglish = normalized.language?.language && normalized.language.language !== 'English';
  const whAnywhere = /\b(?:who|what|when|where|which|why|how)\b/.test(normalized.canonical);
  const isQuestion =
    /\?\s*$/.test(original.trim()) ||
    QUESTION_START.test(normalized.canonical) ||
    (nonEnglish && whAnywhere);
  // A wh-question with its own content ("what causes the northern lights") is a complete clause even when its verb
  // is not in the list.
  const completeQuestion =
    (/^(?:who|what|when|where|which|whose|why|how)\b/.test(normalized.canonical) ||
      (nonEnglish && whAnywhere)) &&
    contentTokens.length >= 2;
  const verbAt = tokens.findIndex((t) => VERBS.has(t));
  const firstVerbAt = verbAt >= 0 ? verbAt : completeQuestion ? 0 : -1;
  const hasVerb = firstVerbAt >= 0;
  const startsWithContinuation = lexicon.continuationStarters.some((s) =>
    ` ${normalized.canonical} `.startsWith(` ${s} `),
  );
  const valueTokens = tokens.filter(
    (t) =>
      /^\d/.test(t) ||
      chartTypes.some((c) => c.phrase.split(' ').includes(t)) ||
      formats.some((f) => f.phrase.split(' ').includes(t)) ||
      lexicon.languages.includes(t) ||
      lexicon.months.includes(t),
  );
  // "make IT better", "convert THIS": a pronoun right after an ACTION verb is its object. After an auxiliary
  // ("is it going to rain") it is only a subject.
  const actionVerbAt = tokens.findIndex((t) => VERBS.has(t) && !AUXILIARIES.has(t));
  const objectIsReference =
    actionVerbAt >= 0 &&
    referenceHits.length > 0 &&
    tokens
      .slice(actionVerbAt + 1, actionVerbAt + 3)
      .some((t) => lexicon.referenceWords.has(t) && !['also', 'too', 'again'].includes(t));
  const elliptical =
    tokens.length > 0 &&
    !arithmetic?.explicit &&
    ((!hasVerb && contentTokens.length <= 5) ||
      (startsWithContinuation && tokens.length <= 8) ||
      (tokens.length <= 6 && valueTokens.length >= Math.ceil(tokens.length / 2)));
  const singleTargetComparison =
    comparisonTargets.length === 1 && !/\bcompare\s+(?!with|to|against|it|this|that)\w+/.test(base);
  const selfContained =
    hasVerb &&
    !elliptical &&
    !objectIsReference &&
    !singleTargetComparison &&
    !references.previous &&
    !references.output &&
    topics.length > 0;

  const entities = {
    years,
    dates: dates.map(({ index: _i, ...d }) => d),
    dateRange,
    numbers,
    arithmetic,
    chartTypes: chartTypes.map(({ value, phrase, weak }) => ({ value, phrase, weak })),
    wantsChart,
    visualForms,
    formats: formats.map(({ value, phrase, strong, target }) => ({
      value,
      phrase,
      strong,
      target,
    })),
    documents,
    references,
    newTopicCue,
    operations,
    opSatisfied: satisfied,
    properNouns,
    companies,
    people,
    comparisonTargets,
    topics,
    languages,
    programmingLanguages,
    modifiers,
    shape: {
      tokenCount: tokens.length,
      contentTokens,
      hasVerb,
      mainVerb: hasVerb ? tokens[firstVerbAt] : null,
      isQuestion,
      startsWithContinuation,
      objectIsReference,
      elliptical,
      selfContained,
      valueOnly:
        tokens.length > 0 &&
        valueTokens.length === contentTokens.length &&
        contentTokens.length > 0,
      // Greetings, thanks, acknowledgements: no task, no topic change.
      phatic:
        tokens.length > 0 &&
        tokens.length <= 6 &&
        (lexicon.phatic.has(normalized.canonical) ||
          tokens.every((t) => lexicon.phaticWords.has(t))),
    },
  };
  const check = validate(entities, ENTITY_SCHEMA);
  if (!check.valid) {
    // Never pass malformed entities on: drop the offending optional parts and record why.
    entities.invalid = check.errors.slice(0, 5);
    if (check.errors.some((e) => e.startsWith('dateRange'))) entities.dateRange = null;
    if (check.errors.some((e) => e.startsWith('arithmetic'))) entities.arithmetic = null;
  }
  return entities;
}
