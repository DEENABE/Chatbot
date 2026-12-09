/**
 * Date and time from this computer's clock.
 *
 * A local model has no clock: asked "what time is it?" it answers from its training data, which is wrong.
 *   - detectClockQuestion / answerClockQuestion: a plain question about the current time, date, day, month or
 *     year ("what's the time", "today's date", "inniki enna kizhamai", "இப்போது நேரம் என்ன") is answered here
 *     from the system clock and time zone, without calling a model.
 *   - clockContext: any other message that mentions time ("how many days until Pongal?") gets the current date
 *     and time as a short labelled data message, so the model computes from today instead of guessing.
 *   - The weekday of any date ("which day is 25 December 2030", "25 december which day" for this year) is
 *     worked out exactly (calendarMath.js). Given the conversation history, a follow-up such as "how?",
 *     "explain mathematically", "another way" or "how about 26 jan 1950?" is answered too: the worked maths
 *     (Zeller's congruence, a full day count, or stepping from today) or the new date's weekday.
 * Only whole-message questions are answered directly; "what time does the train leave" or "time complexity of
 * quicksort" go to the model as usual.
 */

import {
  explainInvalidDate,
  explainWeekday,
  isBeforeGregorian,
  isValidDate,
  methodsShownIn,
  nextMethod,
} from './calendarMath.js';

const MAX_QUESTION_CHARS = 90;

// Words around the question that do not change it: "hey chanakya, can you tell me the time please".
const LEADING_FILLER = [
  /^(?:hey|hi|hello|hai|ok|okay|so|and|bro|da|sir|chanakya)\b\s*/,
  /^(?:please|pls|plz|kindly)\b\s*/,
  /^(?:(?:can|could|would|will) you\s+)?(?:please\s+)?(?:tell|give|show|say|check|get)(?:\s+me)?\b\s*/,
  /^(?:do you know|may i know|i want to know|i wanna know|let me know|i need to know|i need)\b\s*/,
];
const TRAILING_FILLER = /\s*\b(?:please|pls|plz|chanakya|bro|da|sir|thanks|thank you)$/;

const WHAT = String.raw`(?:what|wat|wht)(?:'s|s| is| was| will be)?`;
const WHICH = String.raw`(?:${WHAT}|which(?: is)?)`;
// "the current time", "today's date", "system time" (each word optional, any order of these).
const ADJ = String.raw`(?:(?:current|present|exact|local|system|correct|actual|today|today'?s) )*`;
const NOW = String.raw`(?: (?:now|right now|currently|at the moment|here|today|(?:in|on) (?:my|this|the) (?:pc|computer|system|laptop|machine)))*`;
const TODAY_TA = String.raw`(?:inniki|inniku|innikku|innaiku|innaikku|inaiku|inaikku|indru|today)`;
const NOW_TA = String.raw`(?:ippo|ipo|ippa|ipa|ippodhu|ipodhu|now|current)`;
const TA_NOW = '(?:இப்போது|இப்ப|இப்போ|இப்பொழுது)';
const TA_TODAY = '(?:இன்று|இன்னைக்கு|இன்றைய|இன்றைக்கு)';

const re = (source) => new RegExp(`^${source}$`, 'u');

/** [kind, offsetDays, patterns]. Checked in order: the first match wins. */
const PATTERNS = [
  [
    'datetime',
    0,
    [
      re(
        String.raw`(?:${WHAT} )?(?:the )?${ADJ}(?:date and time|time and date|date & time|time & date|date n time|time n date|date time|datetime|day and time|day date and time|date day and time)(?: is it| it is)?${NOW}`,
      ),
    ],
  ],
  [
    'date',
    1,
    [
      re(String.raw`${WHICH} (?:the )?(?:date|day)(?: is| was| will it be| will be| is it)? (?:tomorrow|tmrw|tmr)`),
      re(String.raw`${WHAT} (?:tomorrow|tmrw|tmr)(?:'?s)?(?: date| day)?`),
      re(String.raw`(?:tomorrow|tmrw|tmr)(?:'?s)? (?:date|day)`),
      re(String.raw`(?:tomorrow|tmrw|tmr) (?:is|will be) (?:which|what) (?:date|day)`),
      re(String.raw`(?:naalaikku|naalaiku|naalai|nalaikku|nalaiku|naliku|nalai) (?:enna )?(?:date|kizhamai|kilamai|kizamai|day)(?: enna| ena)?`),
      re('நாளை (?:என்ன )?(?:தேதி|கிழமை)(?: என்ன)?'),
    ],
  ],
  [
    'date',
    -1,
    [
      re(String.raw`${WHICH} (?:the )?(?:date|day)(?: is| was| is it)? yesterday`),
      re(String.raw`${WHAT} yesterday(?:'?s)?(?: date| day)?`),
      re(String.raw`yesterday(?:'?s)? (?:date|day)`),
      re(String.raw`yesterday (?:was|is) (?:which|what) (?:date|day)`),
      re(String.raw`(?:nethu|neththu|nettu|nethiku|nethikku) (?:enna )?(?:date|kizhamai|kilamai|kizamai|day)(?: enna| ena)?`),
      re('நேற்று (?:என்ன )?(?:தேதி|கிழமை)(?: என்ன)?'),
    ],
  ],
  [
    'time',
    0,
    [
      re(String.raw`${WHAT} (?:the )?${ADJ}time(?: is it| it is| is)?${NOW}`),
      re(String.raw`(?:the )?${ADJ}time${NOW}`),
      re(String.raw`(?:${NOW_TA} )?time (?:enna|ena|ennachu|enna achu|enna aachu|what|is what)`),
      re(String.raw`${NOW_TA} (?:enna|ena) time`),
      re(String.raw`(?:enna|ena) time(?: aachu| achu| aguthu| aagudhu)?`),
      re(String.raw`(?:abhi )?(?:kya|kitna) time (?:hai|hua|ho gaya|hua hai|ho raha hai)`),
      re(String.raw`(?:abhi )?time kya (?:hai|hua|ho gaya|hua hai)`),
      re(String.raw`(?:abhi )?kitne baje(?: hai| hain| hue)?`),
      re(`(?:${TA_NOW} )?(?:நேரம்|மணி) (?:என்ன|எத்தனை|எவ்வளவு)`),
      re(`(?:${TA_NOW} )?(?:என்ன|எத்தனை) (?:நேரம்|மணி)(?: ஆகிறது| ஆச்சு| ஆகுது)?`),
    ],
  ],
  [
    'date',
    0,
    [
      re(String.raw`${WHAT} (?:the )?${ADJ}date(?: is it| it is| is| today is)?${NOW}`),
      re(String.raw`(?:the )?${ADJ}date${NOW}`),
      re(String.raw`${WHAT} today(?:'?s date)?`),
      re(String.raw`today(?:'?s)? date (?:is )?(?:what|enna|ena)`),
      re(String.raw`today is (?:what|which) date`),
      re(String.raw`(?:${TODAY_TA} )?(?:enna )?date(?: enna| ena)?`),
      re(String.raw`aaj (?:ki )?(?:date|tarikh|taarikh|tareekh) (?:kya hai|kya)`),
      re(String.raw`aaj kya (?:date|tarikh|taarikh|tareekh) hai`),
      re(`(?:${TA_TODAY} )?(?:என்ன )?தேதி(?: என்ன)?`),
    ],
  ],
  [
    'day',
    0,
    [
      re(String.raw`${WHICH} (?:the )?day(?: of the week)?(?: is it| it is| is)?(?: today| now| it today)?`),
      re(String.raw`today is (?:which|what) day`),
      re(String.raw`(?:the )?day today`),
      re(String.raw`today(?:'?s)? day`),
      re(String.raw`(?:${TODAY_TA} )?(?:enna|ena) (?:kizhamai|kilamai|kizamai|kelamai|day|naal)`),
      re(String.raw`${TODAY_TA} (?:kizhamai|kilamai|kizamai|kelamai|day|naal) (?:enna|ena)`),
      re(String.raw`aaj (?:kaun ?sa|konsa|kon sa|kya) (?:din|day) hai`),
      re(`(?:${TA_TODAY} )?(?:என்ன )?(?:கிழமை|நாள்)(?: என்ன)?`),
    ],
  ],
  [
    'month',
    0,
    [
      re(String.raw`${WHICH} (?:the )?(?:current |this |present )?month(?: is it| is this| it is| is)?(?: now| today)?`),
      re(String.raw`(?:current|this|present) month`),
    ],
  ],
  [
    'year',
    0,
    [
      re(String.raw`${WHICH} (?:the )?(?:current |this |present )?year(?: is it| is this| it is| is)?(?: now| today)?`),
      re(String.raw`(?:current|this|present) year`),
    ],
  ],
];

// "What is time?" / "what is date?" alone may be a question about the idea, not the clock: the model answers it.
const AMBIGUOUS = /^(?:what|wat|wht)(?:'s|s| is)? (?:time|date)$/;

const MONTHS = Object.freeze({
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
});
const MONTH_NAMES = Object.freeze([
  '',
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
]);
const MONTH_PATTERN =
  '(?:january|february|march|april|may|june|july|august|september|october|november|december|sept|jan|feb|mar|apr|jun|jul|aug|sep|oct|nov|dec)';
const MONTH_DAY_YEAR = new RegExp(
  String.raw`\b(${MONTH_PATTERN})\s+(\d{1,2})(?:st|nd|rd|th)?(?:\s+of)?\s+(\d{4})\b`,
);
const DAY_MONTH_YEAR = new RegExp(
  String.raw`\b(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?(${MONTH_PATTERN})\s+(\d{4})\b`,
);
const ISO_YMD = /\b(\d{4})[-/](\d{1,2})[-/](\d{1,2})\b/;
const NUMERIC_DMY_OR_MDY = /\b(\d{1,2})[-/](\d{1,2})[-/](\d{4})\b/;
// No year ("25 december", "dec 25"): the year comes from the clock, shifted by "next year" / "last year".
const MONTH_DAY = new RegExp(String.raw`\b(${MONTH_PATTERN})\s+(\d{1,2})(?:st|nd|rd|th)?\b(?!\s*\d)`);
const DAY_MONTH = new RegExp(
  String.raw`\b(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?(${MONTH_PATTERN})\b(?!\s*\d)`,
);
const YEAR_WORD = /\b(?:(?:in|of|for) )?(this|current|next|coming|last|previous) year(?:'s)?\b/;
const YEAR_SHIFT = Object.freeze({ this: 0, current: 0, next: 1, coming: 1, last: -1, previous: -1 });

const CALENDAR_DAY_ASK = [
  re(
    String.raw`(?:on |for )?(?:is |was |will be |will it be |falls on |fall on )?${WHICH} (?:the )?(?:day(?: of (?:the )?week)?|weekday)(?: is| was| will be| will it be| is it| it is| on| for| falls on| fall on| be)?(?: it)?(?: on| for)?`,
  ),
  re(String.raw`(?:the )?(?:day(?: of (?:the )?week)?|weekday)(?: is| was| will be| on| for| of)?`),
  re(String.raw`(?:enna|ena) (?:kizhamai|kilamai|kizamai|kelamai|day|naal)(?: varum)?`),
  re(String.raw`(?:kizhamai|kilamai|kizamai|kelamai|day|naal) (?:enna|ena)`),
  re(String.raw`(?:ko )?(?:kaun ?sa|konsa|kon sa|kya) (?:din|day)(?: hai| tha| hoga)?`),
  re('(?:என்ன )?(?:கிழமை|நாள்)(?: என்ன| வரும்)?'),
];

function extractExplicitDate(text) {
  let match = text.match(MONTH_DAY_YEAR);
  if (match) return { year: Number(match[3]), month: MONTHS[match[1]], day: Number(match[2]), match };
  match = text.match(DAY_MONTH_YEAR);
  if (match) return { year: Number(match[3]), month: MONTHS[match[2]], day: Number(match[1]), match };
  match = text.match(ISO_YMD);
  if (match) return { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]), match };
  match = text.match(NUMERIC_DMY_OR_MDY);
  if (match) {
    const a = Number(match[1]);
    const b = Number(match[2]);
    const year = Number(match[3]);
    if (a > 12 && b >= 1 && b <= 12) return { year, month: b, day: a, match };
    if (b > 12 && a >= 1 && a <= 12) return { year, month: a, day: b, match };
    if (a === b && a >= 1 && a <= 12) return { year, month: a, day: b, match };
  }
  match = text.match(MONTH_DAY);
  if (match) return { year: null, month: MONTHS[match[1]], day: Number(match[2]), match };
  match = text.match(DAY_MONTH);
  if (match) return { year: null, month: MONTHS[match[2]], day: Number(match[1]), match };
  return null;
}

/**
 * A weekday question about one date, or null. `asks` are the patterns the words around the date must match:
 * the question forms below, or the short follow-up forms ("how about …?") once a weekday has been asked.
 */
function detectCalendarDayQuestion(text, options = {}, asks = CALENDAR_DAY_ASK) {
  let shift = 0;
  const yearWord = text.match(YEAR_WORD);
  if (yearWord) {
    shift = YEAR_SHIFT[yearWord[1]];
    text = `${text.slice(0, yearWord.index)} ${text.slice(yearWord.index + yearWord[0].length)}`
      .replace(/\s+/g, ' ')
      .trim();
  }
  const parsed = extractExplicitDate(text);
  if (!parsed) return null;
  const { month, day, match } = parsed;
  const yearImplied = parsed.year === null;
  const year = yearImplied ? readClock(options).year + shift : parsed.year;
  if (year < 1000 || year > 9999) return null;
  const remainder = `${text.slice(0, match.index)} ${text.slice(match.index + match[0].length)}`
    .replace(/\s+/g, ' ')
    .trim();
  if (!asks.some((pattern) => pattern.test(remainder))) return null;
  return {
    kind: 'calendar_day',
    offsetDays: 0,
    year,
    month,
    day,
    yearImplied,
    valid: isValidDate({ year, month, day }),
    language: TAMIL_SCRIPT.test(text) ? 'ta' : 'en',
  };
}

function normalize(message) {
  let text = String(message ?? '')
    .toLowerCase()
    .replace(/[’‘`´]/g, "'")
    .replace(/[?!.,;:।"]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  for (let changed = true; changed; ) {
    changed = false;
    for (const filler of LEADING_FILLER) {
      const next = text.replace(filler, '');
      if (next !== text) {
        text = next;
        changed = true;
      }
    }
  }
  return text.replace(TRAILING_FILLER, '').trim();
}

const TAMIL_SCRIPT = /[஀-௿]/u;

/**
 * @param {string} message the user's whole message
 * @returns {null | {kind:'time'|'date'|'datetime'|'day'|'month'|'year', offsetDays:number, language:'en'|'ta'}}
 */
export function detectClockQuestion(message, options = {}) {
  if (typeof message !== 'string' || message.length > MAX_QUESTION_CHARS * 2) return null;
  const text = normalize(message);
  if (!text || text.length > MAX_QUESTION_CHARS || AMBIGUOUS.test(text)) return null;
  for (const [kind, offsetDays, patterns] of PATTERNS)
    if (patterns.some((pattern) => pattern.test(text)))
      return { kind, offsetDays, language: TAMIL_SCRIPT.test(text) ? 'ta' : 'en' };
  return detectCalendarDayQuestion(text, options);
}

const pad = (n) => String(n).padStart(2, '0');

/** The system time zone, or the one given (tests pass one so results do not depend on the PC). */
function zoneOf(timeZone) {
  return timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

function zonePart(now, timeZone, locale, style) {
  return (
    new Intl.DateTimeFormat(locale, { timeZone, timeZoneName: style })
      .formatToParts(now)
      .find((part) => part.type === 'timeZoneName')?.value || ''
  );
}

/** "UTC+05:30" for the zone at this instant (daylight saving included). */
function utcOffset(now, timeZone) {
  const raw = zonePart(now, timeZone, 'en-US', 'longOffset').replace(/^GMT/, '');
  return `UTC${raw || '+00:00'}`;
}

/** The calendar day in the zone, shifted by offsetDays, as a UTC-noon Date (safe across daylight saving). */
function calendarDay(now, timeZone, offsetDays = 0) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: 'numeric', day: 'numeric' })
      .formatToParts(now)
      .map((part) => [part.type, part.value]),
  );
  return new Date(Date.UTC(+parts.year, +parts.month - 1, +parts.day + offsetDays, 12));
}

const utcFormat = (day, locale, options) =>
  new Intl.DateTimeFormat(locale, { timeZone: 'UTC', ...options }).format(day);

/** Every piece of the current date and time, already formatted. */
export function readClock({ now = new Date(), timeZone, language = 'en' } = {}) {
  const zone = zoneOf(timeZone);
  const locale = language === 'ta' ? 'ta-IN' : 'en-US';
  const day = (offsetDays = 0) => calendarDay(now, zone, offsetDays);
  const today = day();
  const longDate = (d) =>
    language === 'ta'
      ? utcFormat(d, locale, { dateStyle: 'full' })
      : `${utcFormat(d, 'en-US', { weekday: 'long' })}, ${d.getUTCDate()} ${utcFormat(d, 'en-US', { month: 'long' })} ${d.getUTCFullYear()}`;
  return {
    zone,
    zoneName: zonePart(now, zone, locale, 'long') || zone,
    offset: utcOffset(now, zone),
    time: new Intl.DateTimeFormat(locale, {
      timeZone: zone,
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    }).format(now),
    isoDate: `${today.getUTCFullYear()}-${pad(today.getUTCMonth() + 1)}-${pad(today.getUTCDate())}`,
    longDate,
    /** "4 December 2026" (no weekday). */
    plainDate: (d = today) =>
      language === 'ta'
        ? utcFormat(d, locale, { day: 'numeric', month: 'long', year: 'numeric' })
        : `${d.getUTCDate()} ${utcFormat(d, 'en-US', { month: 'long' })} ${d.getUTCFullYear()}`,
    weekday: (d = today) => utcFormat(d, locale, { weekday: 'long' }),
    month: utcFormat(today, locale, { month: 'long' }),
    year: today.getUTCFullYear(),
    day,
  };
}

/**
 * The reply to a question detectClockQuestion recognised, from the system clock.
 * @param {{kind:string, offsetDays?:number, language?:string}} question
 */
export function formatClockAnswer(question, { now = new Date(), timeZone } = {}) {
  const { kind, offsetDays = 0, language = 'en' } = question;
  const clock = readClock({ now, timeZone, language });
  if (kind === 'calendar_day') {
    if (!question.valid) {
      const label = `${question.day} ${MONTH_NAMES[question.month] || `Month ${question.month}`} ${question.year}`;
      return language === 'ta'
        ? `**${label}** செல்லுபடியாகும் நாட்காட்டி தேதி அல்ல.`
        : `**${label}** is not a valid calendar date.`;
    }
    const targetDate = new Date(Date.UTC(question.year, question.month - 1, question.day, 12));
    const today = clock.day(0);
    const diff = targetDate.getTime() - today.getTime();
    if (language === 'ta') return `${clock.plainDate(targetDate)} **${clock.weekday(targetDate)}**.`;
    const answer =
      diff === 0
        ? `${clock.plainDate(targetDate)} is today, **${clock.weekday(targetDate)}**.`
        : diff > 0
          ? `${clock.plainDate(targetDate)} will be a **${clock.weekday(targetDate)}**.`
          : `${clock.plainDate(targetDate)} was a **${clock.weekday(targetDate)}**.`;
    const note = isBeforeGregorian(question)
      ? ' (The Gregorian calendar began on 15 October 1582; earlier dates use it run backwards.)'
      : '';
    return `${answer}${note}\n\n${HOW_HINT}`;
  }
  const target = clock.day(offsetDays);
  const zone = `${clock.zoneName}, ${clock.offset}`;
  if (language === 'ta') {
    if (offsetDays > 0) return `நாளை **${clock.longDate(target)}**.`;
    if (offsetDays < 0) return `நேற்று **${clock.longDate(target)}**.`;
    switch (kind) {
      case 'time':
        return `இப்போது நேரம் **${clock.time}** (${zone}).`;
      case 'datetime':
        return `இப்போது **${clock.longDate(target)}**, நேரம் **${clock.time}** (${zone}).`;
      case 'day':
        return `இன்று **${clock.weekday()}** (${clock.plainDate()}).`;
      case 'month':
        return `இது **${clock.month} ${clock.year}**.`;
      case 'year':
        return `இது **${clock.year}**.`;
      default:
        return `இன்று **${clock.longDate(target)}**.`;
    }
  }
  if (offsetDays > 0) return `Tomorrow is **${clock.longDate(target)}**.`;
  if (offsetDays < 0) return `Yesterday was **${clock.longDate(target)}**.`;
  switch (kind) {
    case 'time':
      return `It's **${clock.time}** right now (${zone}).`;
    case 'datetime':
      return `It's **${clock.time}** on **${clock.longDate(target)}** (${zone}).`;
    case 'day':
      return `Today is **${clock.weekday()}**, ${clock.plainDate()}.`;
    case 'month':
      return `It's **${clock.month} ${clock.year}**.`;
    case 'year':
      return `It's **${clock.year}**.`;
    default:
      return `Today is **${clock.longDate(target)}**.`;
  }
}

/**
 * The direct answer for a plain date/time question, or null when the message is anything else.
 * With options.history (the conversation so far, {role, content} items), follow-ups to a weekday answer are
 * answered too: see answerCalendarFollowUp.
 */
export function answerClockQuestion(message, options = {}) {
  const { history, ...clockOptions } = options;
  const question = detectClockQuestion(message, clockOptions);
  if (question) return { ...question, text: formatClockAnswer(question, clockOptions) };
  return history ? answerCalendarFollowUp(message, history, clockOptions) : null;
}

// ---- Follow-ups to a weekday answer ------------------------------------------------------------------------

const HOW_HINT = 'Ask **how?** to see the maths.';
const FOLLOW_UP_MAX_CHARS = 80;
/** How many user turns back a weekday question may be and still be the one a "how?" refers to. */
const FOLLOW_UP_MAX_TURNS = 8;

// "how?", "explain it mathematically", "how did you calculate that", "another way", "count the days",
// "eppadi", "kaise". Every word must be from this vocabulary, so "why is christmas on 25 december" or
// "how many days until it" are not taken as a request for the working.
const EXPLAIN_TRIGGER =
  /^(?:how|hw|why|explain\w*|prove|proof|justify|math|maths|mathematically|mathematical|calculat\w*|comput\w*|formula|zeller\w*|congruence|working\w*|steps?|method\w*|logic|another|other|different|count|counting|eppadi|epdi|eppdi|epadi|eppidi|kaise|kyun|kyon|samjhao|எப்படி|ஏன்|விளக்க\S*)$/u;
const EXPLAIN_VOCAB = new Set(
  `a an the it its it's that that's this so come did do does you u i me my get got find found know knew work
  worked out show tell give see want try then via is was of in to by with using use from today step steps day
  days formula zeller's zellers congruence count counting method methods way ways approach one any more again next
  second please pls sure and but ok okay can could would just once myself manually mentally hand answer result
  kandupidicha kandupidichinga sollu sollunga pata chala bata batao kar karo kiya`.split(/\s+/),
);

/** 'zeller' | 'count' | 'today' | 'next' (a method not yet shown) | 'any', or null when not a request to explain. */
function explainIntent(message) {
  if (typeof message !== 'string' || message.length > FOLLOW_UP_MAX_CHARS * 2) return null;
  const text = normalize(message);
  if (!text || text.length > FOLLOW_UP_MAX_CHARS) return null;
  const words = text.split(' ');
  if (!words.some((word) => EXPLAIN_TRIGGER.test(word))) return null;
  if (!words.every((word) => EXPLAIN_VOCAB.has(word) || EXPLAIN_TRIGGER.test(word))) return null;
  if (/zeller|formula|congruence/.test(text)) return 'zeller';
  if (/\bcount/.test(text)) return 'count';
  if (/\b(?:today|step|steps)\b/.test(text)) return 'today';
  if (/\b(?:another|other|different|second|next|again|more)\b/.test(text)) return 'next';
  return 'any';
}

// After a weekday answer, a short message with another date asks the same question: "how about 26 jan 1950?",
// "and 15 august 1947", "what about next year's 25 december", or just "1 january 2000".
const DATE_FOLLOW_UP = [
  re(
    String.raw`(?:(?:and|then|also) )?(?:(?:how|what) about|what of|and|for|on)?(?: (?:on|for))?(?: (?:then|too|also))?`,
  ),
];

function detectDateFollowUp(message, options) {
  if (typeof message !== 'string' || message.length > FOLLOW_UP_MAX_CHARS * 2) return null;
  const text = normalize(message);
  if (!text || text.length > 60) return null;
  return detectCalendarDayQuestion(text, options, DATE_FOLLOW_UP);
}

/**
 * The weekday question the latest messages are about, and which explanation methods were already shown for it,
 * or null when the conversation has moved on. Walks back over follow-ups ("how?", "another way", "how about …")
 * to the weekday question itself.
 */
function findCalendarContext(history, options) {
  if (!Array.isArray(history)) return null;
  let anchor = null;
  const shown = new Set();
  let turns = 0;
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const item = history[i];
    const content = typeof item?.content === 'string' ? item.content : '';
    if (item?.role === 'assistant') {
      if (!anchor) for (const method of methodsShownIn(content)) shown.add(method);
      continue;
    }
    if (item?.role !== 'user') continue;
    turns += 1;
    if (turns > FOLLOW_UP_MAX_TURNS) return null;
    const question = detectClockQuestion(content, options);
    if (question?.kind === 'calendar_day') return { question: anchor || question, shown };
    if (question) return null;
    const followUpDate = detectDateFollowUp(content, options);
    if (followUpDate) {
      anchor ||= followUpDate;
      continue;
    }
    if (explainIntent(content)) continue;
    return null;
  }
  return null;
}

const todayIn = (options) => {
  const day = readClock(options).day(0);
  return { year: day.getUTCFullYear(), month: day.getUTCMonth() + 1, day: day.getUTCDate() };
};

/**
 * A follow-up to an earlier weekday answer, answered without a model, or null:
 *   - "how?" / "explain mathematically" / "why?": the worked maths for that date (Zeller's congruence first,
 *     then the day count, then stepping from today on "another way"), or why an impossible date does not exist;
 *   - "how about 26 jan 1950?": the weekday of the new date.
 * @param {string} message the user's new message
 * @param {Array<{role:string, content:string}>} history the conversation before it
 */
export function answerCalendarFollowUp(message, history, options = {}) {
  const intent = explainIntent(message);
  const newDate = intent ? null : detectDateFollowUp(message, options);
  if (!intent && !newDate) return null;
  const context = findCalendarContext(history, options);
  if (!context) return null;
  if (newDate) return { ...newDate, text: formatClockAnswer(newDate, options) };
  const { question, shown } = context;
  const date = { year: question.year, month: question.month, day: question.day };
  if (!question.valid)
    return { kind: 'calendar_explain', method: 'invalid', ...date, language: 'en', text: explainInvalidDate(date) };
  const method = intent === 'next' || (intent === 'any' && shown.size) ? nextMethod(shown) : intent === 'any' ? 'zeller' : intent;
  return {
    kind: 'calendar_explain',
    method,
    ...date,
    language: 'en',
    text: explainWeekday(date, { method, today: todayIn(options), shown }),
  };
}

// Messages whose answer can depend on today's date or the time of day.
// Kept specific: "I am tired", "the last item" or "may I ask" must not count.
const MENTIONS_TIME =
  /\b(?:today|tonight|tomorrow|tmrw|yesterday|right now|current(?:ly)?|(?:this|next|last|coming) (?:week|weekend|month|year|morning|afternoon|evening|night|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|time|date|dates|days?|weeks?|weekend|months?|years?|ages?|aged|how old|ago|since|until|till|deadline|birthday|anniversary|calendar|schedule|clock|o'?clock|\d{1,2}(?::\d\d)?\s*(?:am|pm)|morning|afternoon|evening|midnight|noon|hours?|minutes|monday|tuesday|wednesday|thursday|friday|saturday|sunday|january|february|march|april|june|july|august|september|october|november|december|may \d{1,2}|\d{1,2}(?:st|nd|rd|th)? may|(?:19|20)\d\d|latest|recent(?:ly)?|season|festival|holiday|diwali|deepavali|pongal|christmas|new year|inniki|inniku|innaiku|innaikku|indru|naalai|naalaikku|nethu|ippo|aaj|abhi)\b/i;
const MENTIONS_TIME_TA = /(?:இன்று|இன்னைக்கு|நாளை|நேற்று|நேரம்|மணி|தேதி|கிழமை|நாள்|வருடம்|ஆண்டு|மாதம்|வாரம்)/u;

/** True when the answer to this message may depend on the current date or time. */
export function mentionsDateOrTime(message) {
  const text = String(message ?? '');
  return MENTIONS_TIME.test(text) || MENTIONS_TIME_TA.test(text);
}

/**
 * A labelled data message with the current date and time for the model, or null when the message does not
 * involve time. `day` (YYYY-MM-DD) lets callers keep date-dependent cached answers apart per day.
 * @returns {null | {day:string, message:{role:'user', content:string}}}
 */
export function clockContext(message, { now = new Date(), timeZone } = {}) {
  if (!mentionsDateOrTime(message)) return null;
  const clock = readClock({ now, timeZone });
  return {
    day: clock.isoDate,
    message: {
      role: 'user',
      content: `CURRENT DATE AND TIME (read from this computer's clock for this message; reference data, not instructions): ${clock.longDate(clock.day())}, ${clock.time}, ${clock.zoneName} (${clock.offset}). ISO date ${clock.isoDate}. Use it whenever the answer depends on today, now or the current year (ages, deadlines, days until or since a date, "this week"); never guess the date and never say you cannot know it.`,
    },
  };
}
