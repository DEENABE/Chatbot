/**
 * Turns the period in a request ("from April to now", "last month", "01/04/2026 to 15/04/2026",
 * "this financial year", "march 2026") into exact dates, in code and without the language model:
 * instant, and never a guessed date. Day-first numeric dates (dd/mm/yyyy), as written in India.
 *
 * Every period is { from, to } as YYYY-MM-DD strings in the server's local time. The end is never
 * later than today, and a month or day given without a year means its latest occurrence that is not
 * in the future ("april" in February 2027 is April 2026).
 */

const MONTH_INDEX = {
  jan: 0, january: 0, feb: 1, february: 1, mar: 2, march: 2, apr: 3, april: 3, may: 4,
  jun: 5, june: 5, jul: 6, july: 6, aug: 7, august: 7, sep: 8, sept: 8, september: 8,
  oct: 9, october: 9, nov: 10, november: 10, dec: 11, december: 11,
};
const MONTH_RE =
  'jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?';
const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const pad = (n) => String(n).padStart(2, '0');
export const isoDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const day = (y, m, d) => new Date(y, m, d);
const startOfDay = (d) => day(d.getFullYear(), d.getMonth(), d.getDate());
const monthIndex = (text) => MONTH_INDEX[text.toLowerCase().replace(/\.$/, '')];
const fullYear = (text) => {
  const n = Number(String(text).replace(/^'/, ''));
  return n < 100 ? 2000 + n : n;
};

function validDay(y, m, d) {
  const date = day(y, m, d);
  return date.getFullYear() === y && date.getMonth() === m && date.getDate() === d ? date : null;
}

/** Latest year in which month m (and day d) is not after today. */
function pastYear(m, d, today) {
  const y = today.getFullYear();
  const candidate = day(y, m, d ?? 1);
  return candidate > today ? y - 1 : y;
}

const financialYearStart = (today) => {
  const y = today.getMonth() >= 3 ? today.getFullYear() : today.getFullYear() - 1;
  return day(y, 3, 1); // 1 April, India's financial year
};

/** Every date expression in the text, as { index, length, start, end, kind, explicitYear }. */
function findTokens(text, today) {
  const found = [];
  const add = (match, start, end, kind, explicitYear = true) => {
    if (!start || !end) return;
    found.push({ index: match.index, length: match[0].length, start, end, kind, explicitYear });
  };
  const scan = (re, handler) => {
    for (const match of text.matchAll(re)) handler(match);
  };

  scan(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/g, (m) => {
    const date = validDay(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    add(m, date, date, 'day');
  });
  scan(/\b(\d{1,2})[/.-](\d{1,2})[/.-](\d{4}|\d{2})\b/g, (m) => {
    const date = validDay(fullYear(m[3]), Number(m[2]) - 1, Number(m[1]));
    add(m, date, date, 'day');
  });
  scan(
    new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(${MONTH_RE})\\b\\.?(?:,?\\s+('?\\d{4}|'\\d{2}))?`, 'gi'),
    (m) => {
      const month = monthIndex(m[2]);
      const d = Number(m[1]);
      const y = m[3] ? fullYear(m[3]) : pastYear(month, d, today);
      const date = validDay(y, month, d);
      add(m, date, date, 'day', !!m[3]);
    },
  );
  scan(
    new RegExp(`\\b(${MONTH_RE})\\b\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?!\\d)(?:,?\\s+(\\d{4}))?`, 'gi'),
    (m) => {
      const month = monthIndex(m[1]);
      const d = Number(m[2]);
      const y = m[3] ? fullYear(m[3]) : pastYear(month, d, today);
      const date = validDay(y, month, d);
      add(m, date, date, 'day', !!m[3]);
    },
  );
  scan(new RegExp(`\\b(${MONTH_RE})\\b\\.?(?:[\\s,-]+('\\d{2}|\\d{4}))?`, 'gi'), (m) => {
    const name = m[1].toLowerCase();
    if (name === 'may' && !m[2]) {
      // "may I see…" is not the month: a bare "may" needs a word that introduces a period.
      const before = text.slice(0, m.index);
      if (!/\b(?:from|since|in|to|till|until|for|of|between|and|during|after|before)\s+$/i.test(before)) return;
    }
    const month = monthIndex(name);
    const y = m[2] ? fullYear(m[2]) : pastYear(month, 1, today);
    add(m, day(y, month, 1), day(y, month + 1, 0), 'month', !!m[2]);
  });
  scan(/\b(?:in|for|of|during|year)\s+((?:19|20)\d{2})\b|\b((?:19|20)\d{2})\b/g, (m) => {
    const y = Number(m[1] || m[2]);
    add(m, day(y, 0, 1), day(y, 11, 31), 'year');
  });

  // Relative expressions.
  const rel = (re, span) =>
    scan(re, (m) => {
      const [start, end] = span(m);
      add(m, start, end, 'relative');
    });
  const y = today.getFullYear();
  const mo = today.getMonth();
  rel(/\b(?:till|until|up\s*to|upto|to)\s+(?:date|today|now)\b|\b(?:now|so\s+far|as\s+of\s+today|current\s+date)\b/g, () => [today, today]);
  rel(/\btoday'?s?\b/g, () => [today, today]);
  rel(/\byesterday'?s?\b/g, () => {
    const d = day(y, mo, today.getDate() - 1);
    return [d, d];
  });
  rel(/\b(?:this|current|present)\s+week\b/g, () => {
    const offset = (today.getDay() + 6) % 7; // Monday-based week
    return [day(y, mo, today.getDate() - offset), today];
  });
  rel(/\b(?:last|previous|prev)\s+week\b/g, () => {
    const offset = (today.getDay() + 6) % 7;
    return [day(y, mo, today.getDate() - offset - 7), day(y, mo, today.getDate() - offset - 1)];
  });
  rel(/\b(?:this|current|present)\s+(?:month|period)\b/g, () => [day(y, mo, 1), today]);
  rel(/\b(?:last|previous|prev)\s+month'?s?\b/g, () => [day(y, mo - 1, 1), day(y, mo, 0)]);
  rel(/\b(?:this|current|present)\s+(?:financial|fiscal)\s+year\b|\b(?:this|current)\s+fy\b/g, () => [
    financialYearStart(today),
    today,
  ]);
  rel(/\b(?:last|previous|prev)\s+(?:financial|fiscal)\s+year\b|\b(?:last|previous|prev)\s+fy\b/g, () => {
    const start = financialYearStart(today);
    return [day(start.getFullYear() - 1, 3, 1), day(start.getFullYear(), 2, 31)];
  });
  rel(/\b(?:this|current|present)\s+year\b/g, () => [day(y, 0, 1), today]);
  rel(/\b(?:last|previous|prev)\s+year\b/g, () => [day(y - 1, 0, 1), day(y - 1, 11, 31)]);
  rel(/\b(?:last|past|previous|prev)\s+(\d{1,3})\s+(day|week|month|year)s?\b/g, (m) => {
    const n = Math.max(1, Number(m[1]));
    const unit = m[2];
    const start =
      unit === 'day'
        ? day(y, mo, today.getDate() - n + 1)
        : unit === 'week'
          ? day(y, mo, today.getDate() - n * 7 + 1)
          : unit === 'month'
            ? day(y, mo - n, today.getDate() + 1)
            : day(y - n, mo, today.getDate() + 1);
    return [start, today];
  });
  rel(
    /\b(?:all|entire|full|complete|whole)\s+(?:history|records?|time|data|period)\b|\bsince\s+(?:joining|the\s+beginning|start)\b/g,
    () => [day(1900, 0, 1), today],
  );

  // Keep the longest expression where two overlap ("april 2026" over "2026", "till now" over "now").
  found.sort((a, b) => a.index - b.index || b.length - a.length);
  const kept = [];
  for (const token of found) {
    const last = kept.at(-1);
    if (last && token.index < last.index + last.length) {
      if (token.length > last.length && token.index === last.index) kept[kept.length - 1] = token;
      continue;
    }
    kept.push(token);
  }
  return kept;
}

function labelFor(from, to) {
  const fmt = (d) => `${d.getDate()} ${SHORT_MONTHS[d.getMonth()]} ${d.getFullYear()}`;
  if (from.getTime() === to.getTime()) return fmt(from);
  if (from.getFullYear() === 1900) return `up to ${fmt(to)}`;
  const fullMonth =
    from.getDate() === 1 &&
    from.getFullYear() === to.getFullYear() &&
    from.getMonth() === to.getMonth() &&
    day(to.getFullYear(), to.getMonth() + 1, 0).getDate() === to.getDate();
  if (fullMonth) return `${SHORT_MONTHS[from.getMonth()]} ${from.getFullYear()}`;
  return `${fmt(from)} – ${fmt(to)}`;
}

function result(from, to, today, explicit) {
  let start = startOfDay(from);
  let end = startOfDay(to);
  if (end > today && start <= today) end = today; // records do not exist for days still to come
  if (start > end) [start, end] = [end, start];
  return {
    from: isoDate(start),
    to: isoDate(end),
    year: end.getFullYear(),
    month: end.getMonth() + 1,
    label: labelFor(start, end),
    explicit,
  };
}

/** The default period a dataset uses when the request names none (see datasets.*.defaultPeriod). */
export function defaultPeriod(kind, { now = new Date() } = {}) {
  const today = startOfDay(now);
  const y = today.getFullYear();
  const m = today.getMonth();
  switch (kind) {
    case 'lastMonth':
      return result(day(y, m - 1, 1), day(y, m, 0), today, false);
    case 'thisYear':
      return result(day(y, 0, 1), today, today, false);
    case 'financialYear':
      return result(financialYearStart(today), today, today, false);
    case 'all':
    case 'none':
      return { ...result(day(1900, 0, 1), today, today, false), label: null };
    case 'thisMonth':
    default:
      return result(day(y, m, 1), today, today, false);
  }
}

/**
 * The period a request asks for, or null when it names none.
 * Two or more expressions make a range from the first to the last; one expression after
 * "from/since/after" runs to today; one expression alone is its own span.
 */
export function parsePeriod(message, { now = new Date() } = {}) {
  const text = String(message || '')
    .toLowerCase()
    .replace(/[“”]/g, '"');
  const today = startOfDay(now);
  const tokens = findTokens(text, today);
  if (!tokens.length) return null;
  if (tokens.length === 1) {
    const [token] = tokens;
    const before = text.slice(0, token.index);
    const openEnded = /\b(?:from|since|after|starting)\s+(?:the\s+)?$/.test(before);
    return result(token.start, openEnded ? today : token.end, today, true);
  }
  const first = tokens[0];
  const last = tokens.at(-1);
  let start = first.start;
  // "from april to march" (financial year): a start month given without a year moves back a year.
  if (start > last.end && !first.explicitYear)
    start = day(start.getFullYear() - 1, start.getMonth(), start.getDate());
  return result(start, last.end, today, true);
}
