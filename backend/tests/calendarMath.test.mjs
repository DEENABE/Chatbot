// Weekdays are worked out with whole-number arithmetic and checked against the system calendar.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  dayNumber,
  explainWeekday,
  isLeapYear,
  isValidDate,
  monthLength,
  weekdayIndex,
  weekdayName,
  zeller,
} from '../src/services/calendarMath.js';

function systemWeekday({ year, month, day }) {
  const probe = new Date(Date.UTC(2000, 0, 1, 12));
  probe.setUTCFullYear(year, month - 1, day);
  return probe.getUTCDay();
}
const zellerWeekday = (date) => (zeller(date).h + 6) % 7;

test('every day of a full 400-year cycle matches the system calendar, by both methods', () => {
  let previous = dayNumber({ year: 1999, month: 12, day: 31 });
  for (let year = 2000; year < 2400; year += 1)
    for (let month = 1; month <= 12; month += 1)
      for (let day = 1; day <= monthLength(year, month); day += 1) {
        const date = { year, month, day };
        const expected = systemWeekday(date);
        assert.equal(weekdayIndex(date), expected, `${year}-${month}-${day}`);
        assert.equal(zellerWeekday(date), expected, `${year}-${month}-${day} (Zeller)`);
        assert.equal(dayNumber(date), previous + 1, `${year}-${month}-${day} follows the day before`);
        previous += 1;
      }
});

test('month edges of every year from 1 to 9999 match the system calendar', () => {
  for (let year = 1; year <= 9999; year += 1)
    for (const [month, day] of [
      [1, 1],
      [2, monthLength(year, 2)],
      [3, 1],
      [12, 31],
    ]) {
      const date = { year, month, day };
      assert.equal(weekdayIndex(date), systemWeekday(date), `${year}-${month}-${day}`);
      assert.equal(zellerWeekday(date), systemWeekday(date), `${year}-${month}-${day} (Zeller)`);
    }
});

test('known dates and calendar rules', () => {
  assert.equal(weekdayName({ year: 1, month: 1, day: 1 }), 'Monday');
  assert.equal(weekdayName({ year: 2000, month: 1, day: 1 }), 'Saturday');
  assert.equal(weekdayName({ year: 1950, month: 1, day: 26 }), 'Thursday');
  assert.equal(weekdayName({ year: 1947, month: 8, day: 15 }), 'Friday');
  assert.deepEqual([2000, 2024, 1900, 2100, 2026].map(isLeapYear), [true, true, false, false, false]);
  assert.equal(isValidDate({ year: 2028, month: 2, day: 29 }), true);
  assert.equal(isValidDate({ year: 2026, month: 2, day: 29 }), false);
  assert.equal(isValidDate({ year: 2026, month: 4, day: 31 }), false);
  assert.equal(isValidDate({ year: 10000, month: 1, day: 1 }), false);
});

test('explanations carry the real numbers for the date', () => {
  const date = { year: 2026, month: 12, day: 25 };
  const today = { year: 2026, month: 12, day: 8 };
  const zellerText = explainWeekday(date, { method: 'zeller', today });
  assert.match(zellerText, /195 = 7 × 27 \+ \*\*6\*\*, so \*h\* = 6/);
  assert.match(zellerText, /Want another way\? Ask \*\*count the days\*\* or \*\*step from today\*\*/);
  const countText = explainWeekday(date, { method: 'count', today });
  assert.match(countText, /Leap days: ⌊2025 \/ 4⌋ − ⌊2025 \/ 100⌋ \+ ⌊2025 \/ 400⌋ = 506 − 20 \+ 5 = 491/);
  assert.match(countText, /739,975 = 7 × 105,710 \+ \*\*5\*\*/);
  const todayText = explainWeekday(date, { method: 'today', today });
  assert.match(todayText, /17 = 7 × 2 \+ \*\*3\*\*/);
  assert.match(todayText, /Tuesday → Wednesday → Thursday → \*\*Friday\*\*/);
  const old = explainWeekday({ year: 1066, month: 10, day: 14 }, { method: 'zeller', today });
  assert.match(old, /before the Gregorian calendar began on 15 October 1582/);
});
