/**
 * Exact weekday arithmetic for any Gregorian date from 1 January of year 1 to 31 December 9999, and the worked
 * explanations shown when the user asks "how?" after a weekday answer.
 *
 * Three independent methods, all whole-number arithmetic (no lookup tables, no floating-point dates):
 *   - zeller: Zeller's congruence (method 1, the default answer to "how?").
 *   - count:  number every day since Monday 1 January of year 1, then take the remainder after dividing by 7.
 *   - today:  start from today's weekday and step by the gap modulo 7.
 * Explanations are Markdown that both chat apps render (bold, lists, pipe tables). No LaTeX: the doc-chat-rag
 * frontend has no math renderer.
 */

export const MONTH_NAMES = Object.freeze([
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
/** Index 0 is Sunday, matching Date#getUTCDay. */
export const WEEKDAYS = Object.freeze([
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
]);
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const METHOD_ORDER = Object.freeze(['zeller', 'count', 'today']);
const METHOD_TITLES = Object.freeze({
  zeller: 'Method 1: Zeller’s congruence',
  count: 'Method 2: Count every day since 1 January, year 1',
  today: 'Method 3: Step from today',
});
/** What to type to see each method; the follow-up detector in clockAnswer.js understands these. */
const METHOD_ASKS = Object.freeze({
  zeller: '**Zeller’s formula**',
  count: '**count the days**',
  today: '**step from today**',
});
const GREGORIAN_START = Object.freeze({ year: 1582, month: 10, day: 15 });

const floor = Math.floor;
const fmt = (n) => n.toLocaleString('en-US');
const decimal = (x) => (Number.isInteger(x) ? String(x) : String(Number(x.toFixed(2))));
const plural = (n, word) => `${fmt(n)} ${word}${n === 1 ? '' : 's'}`;

export const isLeapYear = (year) => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;

export const monthLength = (year, month) =>
  month === 2 && isLeapYear(year) ? 29 : MONTH_DAYS[month - 1];

export function isValidDate({ year, month, day }) {
  return (
    [year, month, day].every(Number.isInteger) &&
    year >= 1 &&
    year <= 9999 &&
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    day <= monthLength(year, month)
  );
}

/** Days in all the years before `year`, counting from 1 January of year 1. */
const daysBeforeYear = (year) =>
  365 * (year - 1) + floor((year - 1) / 4) - floor((year - 1) / 100) + floor((year - 1) / 400);

function dayOfYear({ year, month, day }) {
  let total = day;
  for (let m = 1; m < month; m += 1) total += monthLength(year, m);
  return total;
}

/** 1 for 1 January of year 1 (a Monday), counting every day of the Gregorian calendar since. */
export const dayNumber = (date) => daysBeforeYear(date.year) + dayOfYear(date);

/** 0 = Sunday … 6 = Saturday. Day 1 is a Monday, so the day number modulo 7 is the weekday index. */
export const weekdayIndex = (date) => dayNumber(date) % 7;

export const weekdayName = (date) => WEEKDAYS[weekdayIndex(date)];

/** Zeller's congruence. h: 0 = Saturday, 1 = Sunday … 6 = Friday. */
export function zeller({ year, month, day }) {
  const m = month < 3 ? month + 12 : month;
  const y = month < 3 ? year - 1 : year;
  const K = y % 100;
  const J = floor(y / 100);
  const terms = [day, floor((13 * (m + 1)) / 5), K, floor(K / 4), floor(J / 4), 5 * J];
  const sum = terms.reduce((a, b) => a + b, 0);
  return { m, year: y, K, J, terms, sum, h: sum % 7 };
}

const zellerWeekdayIndex = (h) => (h + 6) % 7;

/** The JavaScript engine's own Gregorian calendar, used only as an independent check. */
function systemWeekdayIndex({ year, month, day }) {
  const probe = new Date(Date.UTC(2000, 0, 1, 12));
  probe.setUTCFullYear(year, month - 1, day);
  return probe.getUTCDay();
}

export const formatDate = ({ year, month, day }) => `${day} ${MONTH_NAMES[month - 1]} ${year}`;

export function leapReason(year) {
  if (year % 4) return `${year} ÷ 4 leaves a remainder of ${year % 4}, so it is not a leap year.`;
  if (year % 100) return `${year} is divisible by 4 and is not a century year, so it is a leap year.`;
  if (year % 400) return `${year} is a century year not divisible by 400, so it is not a leap year.`;
  return `${year} is divisible by 400, so it is a leap year.`;
}

/** True before 15 October 1582, when the Gregorian calendar began: such dates are the calendar run backwards. */
export const isBeforeGregorian = (date) => dayNumber(date) < dayNumber(GREGORIAN_START);

/** Which explanation methods an earlier answer already showed, read from its headings. */
export function methodsShownIn(text) {
  const shown = new Set();
  for (const match of String(text ?? '').matchAll(/Method ([123]):/g))
    shown.add(METHOD_ORDER[Number(match[1]) - 1]);
  return shown;
}

/** The first method not yet shown (Zeller's again once all three have been). */
export const nextMethod = (shown) => METHOD_ORDER.find((method) => !shown.has(method)) || 'zeller';

function zellerSteps(date) {
  const { month, day } = date;
  const z = zeller(date);
  const [q, monthTerm, K, kTerm, jTerm, fiveJ] = z.terms;
  const weekday = WEEKDAYS[zellerWeekdayIndex(z.h)];
  const monthLine =
    month < 3
      ? `*m* = ${z.m}: Zeller counts January and February as months 13 and 14 of the previous year, so ${MONTH_NAMES[month - 1]} is month ${z.m} of ${z.year}. (Starting the year in March puts 29 February at the very end, so leap years need no special case.)`
      : `*m* = ${z.m} (${MONTH_NAMES[month - 1]}).`;
  return [
    'A formula that turns any Gregorian date into a number from 0 to 6:',
    '',
    '**h = ( q + ⌊13(m + 1) / 5⌋ + K + ⌊K / 4⌋ + ⌊J / 4⌋ + 5J ) mod 7**',
    '',
    `1. **Set the variables.** *q* = ${day} (the day). ${monthLine} Splitting the year ${z.year}: *K* = ${z.K} (its last two digits) and *J* = ${z.J} (the century).`,
    '2. **Work out each term.** ⌊x⌋ means round down to a whole number.',
    '',
    '| Term | Working | Value |',
    '| --- | --- | ---: |',
    `| q | the day | ${q} |`,
    `| ⌊13(m + 1) / 5⌋ | ⌊13 × ${z.m + 1} / 5⌋ = ⌊${13 * (z.m + 1)} / 5⌋ = ⌊${decimal((13 * (z.m + 1)) / 5)}⌋ | ${monthTerm} |`,
    `| K | year within the century | ${K} |`,
    `| ⌊K / 4⌋ | ⌊${K} / 4⌋ = ⌊${decimal(K / 4)}⌋ | ${kTerm} |`,
    `| ⌊J / 4⌋ | ⌊${z.J} / 4⌋ = ⌊${decimal(z.J / 4)}⌋ | ${jTerm} |`,
    `| 5J | 5 × ${z.J} | ${fmt(fiveJ)} |`,
    `| **Total** | ${z.terms.join(' + ')} | **${fmt(z.sum)}** |`,
    '',
    `3. **Divide by 7 and keep the remainder.** ${fmt(z.sum)} = 7 × ${fmt(floor(z.sum / 7))} + **${z.h}**, so *h* = ${z.h}.`,
    `4. **Read h from Zeller’s table,** which starts at Saturday: 0 = Saturday, 1 = Sunday, 2 = Monday, 3 = Tuesday, 4 = Wednesday, 5 = Thursday, 6 = Friday. So *h* = ${z.h} is **${weekday}**.`,
    '',
    '**Why each term is there**',
    '',
    '- ⌊13(m + 1) / 5⌋ adds the days left over after whole weeks in the months already passed: it grows by 3 after a 31-day month (31 = 4 × 7 + 3) and by 2 after a 30-day month (30 = 4 × 7 + 2).',
    '- K: each year moves the weekday on by 1, because 365 = 52 × 7 + 1.',
    '- ⌊K / 4⌋: each leap day so far this century moves it on by one more.',
    '- 5J: a century has 36,524 days = 7 × 5,217 + 5, so each century moves the weekday on by 5.',
    '- ⌊J / 4⌋: every 400 years the century leap day comes back (2000 was a leap year, 1900 was not).',
  ];
}

function countSteps(date) {
  const { year, month, day } = date;
  const Y = year - 1;
  const ordinary = 365 * Y;
  const [by4, by100, by400] = [floor(Y / 4), floor(Y / 100), floor(Y / 400)];
  const leapDays = by4 - by100 + by400;
  const before = ordinary + leapDays;
  const into = dayOfYear(date);
  const N = before + into;
  const remainder = N % 7;
  const lengths = [];
  for (let m = 1; m < month; m += 1) lengths.push(monthLength(year, m));
  const intoLine =
    month > 1
      ? `${lengths.join(' + ')} (${MONTH_NAMES[0]}${month > 2 ? ` to ${MONTH_NAMES[month - 2]}` : ''}) + ${day} = **${into}**.`
      : `**${day}**, since it is in January.`;
  const february = month > 2 ? ` February counts ${monthLength(year, 2)} days: ${leapReason(year)}` : '';
  return [
    'Run the Gregorian calendar back to its start: 1 January of year 1 was a Monday. Call that day 1, count up to the date, and divide by 7.',
    '',
    `1. **Whole years before ${year}:** ${fmt(Y)}. Ordinary days: 365 × ${fmt(Y)} = ${fmt(ordinary)}. Leap days: ⌊${Y} / 4⌋ − ⌊${Y} / 100⌋ + ⌊${Y} / 400⌋ = ${by4} − ${by100} + ${by400} = ${fmt(leapDays)}. Together: **${fmt(before)}** days.`,
    `2. **Days into ${year}:** ${intoLine}${february}`,
    `3. **Day number:** N = ${fmt(before)} + ${into} = **${fmt(N)}**.`,
    `4. **Divide by 7:** ${fmt(N)} = 7 × ${fmt(floor(N / 7))} + **${remainder}**. Whole weeks change nothing, so only the remainder counts.`,
    `5. **Read the remainder.** Day 1 was a Monday, so 1 = Monday, 2 = Tuesday, 3 = Wednesday, 4 = Thursday, 5 = Friday, 6 = Saturday and 0 = Sunday. Remainder ${remainder} is **${WEEKDAYS[remainder]}**.`,
  ];
}

function todaySteps(date, today) {
  const N = dayNumber(date);
  const T = dayNumber(today);
  const gap = N - T;
  const todayIndex = T % 7;
  const intro =
    'If you know what day today is, you only need the gap. Every 7 days the weekday comes round again, so only the remainder of the gap after dividing by 7 matters.';
  if (gap === 0)
    return [
      intro,
      '',
      `${formatDate(date)} is today, a **${WEEKDAYS[todayIndex]}**. The gap is 0 days, so there is nothing to step.`,
    ];
  const size = Math.abs(gap);
  const remainder = size % 7;
  const direction = gap > 0 ? 1 : -1;
  const walk = [WEEKDAYS[todayIndex]];
  for (let i = 1; i <= remainder; i += 1) walk.push(WEEKDAYS[(((todayIndex + direction * i) % 7) + 7) % 7]);
  const stepped = remainder
    ? walk.map((name, i) => (i === remainder ? `**${name}**` : name)).join(' → ')
    : `no steps, so it stays **${WEEKDAYS[todayIndex]}**`;
  return [
    intro,
    '',
    `1. **Today** is ${formatDate(today)}, a **${WEEKDAYS[todayIndex]}**.`,
    `2. **The gap:** with day numbers (method 2), ${fmt(N)} − ${fmt(T)} = ${gap < 0 ? '−' : ''}${fmt(size)}, so ${formatDate(date)} is ${plural(size, 'day')} ${gap > 0 ? 'ahead' : 'back'}.`,
    `3. **Divide by 7:** ${fmt(size)} = 7 × ${fmt(floor(size / 7))} + **${remainder}**. The whole weeks land on ${WEEKDAYS[todayIndex]} again, leaving ${plural(remainder, 'day')} to step.`,
    `4. **Step ${remainder} ${gap > 0 ? 'forward' : 'back'}:** ${stepped}.`,
  ];
}

/**
 * The worked explanation of a date's weekday, as Markdown.
 * @param {{year:number, month:number, day:number}} date a valid date (see isValidDate)
 * @param {{method?:'zeller'|'count'|'today', today:{year:number, month:number, day:number}, shown?:Set<string>}} options
 *   today is the calendar day in the user's time zone; shown lists methods already given, so the closing line
 *   offers only the others.
 */
export function explainWeekday(date, { method = 'zeller', today, shown = new Set() } = {}) {
  const chosen = METHOD_TITLES[method] ? method : 'zeller';
  const weekday = weekdayName(date);
  const steps =
    chosen === 'count' ? countSteps(date) : chosen === 'today' ? todaySteps(date, today) : zellerSteps(date);
  const agree =
    zellerWeekdayIndex(zeller(date).h) === weekdayIndex(date) &&
    systemWeekdayIndex(date) === weekdayIndex(date);
  const lines = [`**Why ${formatDate(date)} is a ${weekday}**`, '', `### ${METHOD_TITLES[chosen]}`, '', ...steps, ''];
  if (isBeforeGregorian(date))
    lines.push(
      '_This date is before the Gregorian calendar began on 15 October 1582, so it uses that calendar run backwards. A record written at the time would show the Julian date._',
      '',
    );
  lines.push(
    agree
      ? `Checked: Zeller’s formula, the full day count and the system calendar all give **${weekday}**.`
      : `The methods disagree for this date, so treat **${weekday}** with care.`,
  );
  const others = METHOD_ORDER.filter((m) => m !== chosen && !shown.has(m));
  if (others.length)
    lines.push('', `Want another way? Ask ${others.map((m) => METHOD_ASKS[m]).join(' or ')}.`);
  return lines.join('\n');
}

/** Why a date does not exist ("30 February 2028", "31 April 2026"), as Markdown. */
export function explainInvalidDate({ year, month, day }) {
  const monthName = MONTH_NAMES[month - 1];
  if (!monthName) return `There is no month ${month}: months run from 1 (January) to 12 (December).`;
  const label = `${day} ${monthName} ${year}`;
  if (!(year >= 1 && year <= 9999))
    return `**${label}** is outside the range I calculate exactly (years 1 to 9999).`;
  const length = monthLength(year, month);
  if (month === 2)
    return [
      `**${label}** doesn’t exist: February ${year} has ${length} days. ${leapReason(year)}`,
      '',
      'The rule: a year divisible by 4 is a leap year (February has 29 days), except century years, which must also be divisible by 400. So 2000 was a leap year and 1900 was not.',
    ].join('\n');
  return `**${label}** doesn’t exist: ${monthName} always has ${length} days. April, June, September and November have 30; every other month except February has 31.`;
}
