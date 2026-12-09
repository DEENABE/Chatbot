// Date/time questions are answered from the system clock, not by a model that has none.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  answerClockQuestion,
  clockContext,
  detectClockQuestion,
  mentionsDateOrTime,
} from '../src/services/clockAnswer.js';

// Friday 4 December 2026, 3:42 PM in India.
const now = new Date('2026-12-04T10:12:00Z');
const timeZone = 'Asia/Kolkata';
const answer = (message) => answerClockQuestion(message, { now, timeZone });

test('plain time questions are answered with the clock time and zone', () => {
  for (const message of [
    'what time is it',
    'What is the time?',
    "what's the time now",
    'Hey Chanakya, can you tell me the time please',
    'current time',
    'time?',
    'what is time now',
    'show me the system time',
    'ippo time enna',
    'kya time hai',
  ]) {
    const reply = answer(message);
    assert.equal(reply?.kind, 'time', message);
    assert.equal(reply.text, "It's **3:42 PM** right now (India Standard Time, UTC+05:30).", message);
  }
});

test('date, day, month and year questions use the calendar day in the zone', () => {
  assert.equal(answer("what is today's date").text, 'Today is **Friday, 4 December 2026**.');
  assert.equal(answer('inniki date enna').text, 'Today is **Friday, 4 December 2026**.');
  assert.equal(answer('what day is it today').text, 'Today is **Friday**, 4 December 2026.');
  assert.equal(answer('inniki enna kizhamai').kind, 'day');
  assert.equal(answer('what month is it').text, "It's **December 2026**.");
  assert.equal(answer('what year is it').text, "It's **2026**.");
  assert.equal(
    answer('current date and time').text,
    "It's **3:42 PM** on **Friday, 4 December 2026** (India Standard Time, UTC+05:30).",
  );
  // 10:12 UTC is already the next day east of UTC+13:48: the zone, not UTC, decides the date.
  assert.equal(
    answerClockQuestion('what is the date', { now, timeZone: 'Pacific/Kiritimati' }).text,
    'Today is **Saturday, 5 December 2026**.',
  );
});

test('tomorrow and yesterday move by calendar days, also across a daylight-saving change', () => {
  assert.equal(answer("what is tomorrow's date").text, 'Tomorrow is **Saturday, 5 December 2026**.');
  assert.equal(answer('what day was yesterday').text, 'Yesterday was **Thursday, 3 December 2026**.');
  assert.equal(answer('naalaikku enna kizhamai').offsetDays, 1);
  // New York springs forward on 8 March 2026; 23:30 on 7 March is 04:30 UTC on the 8th.
  const beforeDst = new Date('2026-03-08T04:30:00Z');
  assert.equal(
    answerClockQuestion('what is the date tomorrow', { now: beforeDst, timeZone: 'America/New_York' })
      .text,
    'Tomorrow is **Sunday, 8 March 2026**.',
  );
});

test('Tamil questions get a Tamil answer', () => {
  const reply = answer('இப்போது நேரம் என்ன');
  assert.equal(reply.kind, 'time');
  assert.equal(reply.language, 'ta');
  assert.match(reply.text, /^இப்போது நேரம் \*\*3:42/);
  assert.equal(answer('இன்று என்ன கிழமை').kind, 'day');
  assert.equal(answer('நாளை என்ன தேதி').offsetDays, 1);
});

test('questions that only mention time are left to the model', () => {
  for (const message of [
    'what is time',
    'what time does the train leave',
    'time complexity of quicksort',
    'what is the date of independence day',
    'date night ideas',
    'what day is christmas',
    'what time is it in london',
    'set the time to 5pm',
    'how many days until new year',
    'which day is best for travel',
    'what month is diwali',
    'open the clock app',
  ])
    assert.equal(detectClockQuestion(message), null, message);
});

test('other time-related messages get the current date and time as data for the model', () => {
  const note = clockContext('how many days until pongal?', { now, timeZone });
  assert.equal(note.day, '2026-12-04');
  assert.equal(note.message.role, 'user');
  assert.match(note.message.content, /^CURRENT DATE AND TIME/);
  assert.match(note.message.content, /Friday, 4 December 2026, 3:42 PM, India Standard Time \(UTC\+05:30\)/);
  for (const message of ['how old is someone born in 1990', 'meeting at 3pm?', 'next week plan'])
    assert.ok(mentionsDateOrTime(message), message);
  for (const message of ['I am tired', 'explain recursion', 'may I ask something', 'the last item'])
    assert.equal(clockContext(message, { now, timeZone }), null, message);
});

test('without a zone the answer uses this computer’s clock and time zone', () => {
  const clockTime = () =>
    new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', hour12: true }).format(
      new Date(),
    );
  const before = clockTime();
  const reply = answerClockQuestion('what time is it');
  const after = clockTime(); // the minute may roll over between the two readings
  assert.ok(
    reply.text.includes(`**${before}**`) || reply.text.includes(`**${after}**`),
    reply.text,
  );
  const zoneName = new Intl.DateTimeFormat('en-US', { timeZoneName: 'long' })
    .formatToParts(new Date())
    .find((part) => part.type === 'timeZoneName').value;
  assert.ok(reply.text.includes(zoneName), reply.text);
});

test('specific calendar date weekday questions are answered deterministically', () => {
  for (const message of [
    'july 20 2028 which day',
    'which day is july 20 2028',
    'What day of the week is July 20, 2028?',
    '20 july 2028 what day',
    'what day will 2028-07-20 be',
    '20/07/2028 which day',
    'july 20 2028 enna kizhamai',
    '20 july 2028 konsa din hai',
  ]) {
    const reply = answer(message);
    assert.equal(reply?.kind, 'calendar_day', message);
    assert.equal(reply.text, `20 July 2028 will be a **Thursday**.${HOW}`, message);
  }
  assert.equal(answer('what day was 15 august 1947').text, `15 August 1947 was a **Friday**.${HOW}`);
  assert.equal(answer('4 december 2026 which day').text, `4 December 2026 is today, **Friday**.${HOW}`);
  assert.equal(answer('feb 30 2028 which day').text, '**30 February 2028** is not a valid calendar date.');
  // Non-weekday questions about dates stay with the model.
  for (const message of [
    'what happened on july 20 1969',
    'how many days until july 20 2028',
    '04/05/2028 which day',
    'july 20 2028',
  ]) {
    assert.equal(detectClockQuestion(message), null, message);
  }
});

const HOW = '\n\nAsk **how?** to see the maths.';
const withHistory = (message, ...turns) =>
  answerClockQuestion(message, {
    now,
    timeZone,
    history: turns.map((content, i) => ({ role: i % 2 ? 'assistant' : 'user', content })),
  });

test('a date without a year means this year, or next or last year when the message says so', () => {
  assert.equal(answer('which day is 25 december').text, `25 December 2026 will be a **Friday**.${HOW}`);
  assert.equal(
    answer('25th december which day this year').text,
    `25 December 2026 will be a **Friday**.${HOW}`,
  );
  assert.equal(answer('what day is dec 25 next year').text, `25 December 2027 will be a **Saturday**.${HOW}`);
  assert.equal(answer('which day was 15 august last year').text, `15 August 2025 was a **Friday**.${HOW}`);
  assert.equal(answer('what day was it on 15 august 1947').text, `15 August 1947 was a **Friday**.${HOW}`);
});

test('"how?" after a weekday answer shows the worked maths, and "another way" the other methods', () => {
  const question = 'which day is 25 december 2030';
  const first = answer(question).text;
  assert.equal(first, `25 December 2030 will be a **Wednesday**.${HOW}`);

  const how = withHistory('how?', question, first);
  assert.equal(how?.kind, 'calendar_explain');
  assert.equal(how.method, 'zeller');
  assert.match(how.text, /\*\*Why 25 December 2030 is a Wednesday\*\*/);
  assert.match(how.text, /\| \*\*Total\*\* \| 25 \+ 33 \+ 30 \+ 7 \+ 5 \+ 100 \| \*\*200\*\* \|/);
  assert.match(how.text, /200 = 7 × 28 \+ \*\*4\*\*, so \*h\* = 4/);
  assert.match(how.text, /all give \*\*Wednesday\*\*/);

  const second = withHistory('another way', question, first, 'how?', how.text);
  assert.equal(second.method, 'count');
  assert.match(second.text, /N = 741,077 \+ 359 = \*\*741,436\*\*/);
  assert.match(second.text, /741,436 = 7 × 105,919 \+ \*\*3\*\*/);

  const third = withHistory(
    'any other method',
    ...[question, first, 'how?', how.text, 'another way', second.text],
  );
  assert.equal(third.method, 'today');
  assert.match(third.text, /1,482 = 7 × 211 \+ \*\*5\*\*/);
  assert.match(third.text, /Friday → Saturday → Sunday → Monday → Tuesday → \*\*Wednesday\*\*/);
  assert.doesNotMatch(third.text, /Want another way/);
});

test('the follow-up can be worded many ways and can name the method', () => {
  const turns = ['which day is 25 december 2030', answer('which day is 25 december 2030').text];
  for (const message of [
    'how',
    'How did you calculate that?',
    'explain mathematically',
    'show me the maths',
    'why?',
    'prove it',
    'eppadi',
    'kaise',
    'எப்படி',
  ])
    assert.equal(withHistory(message, ...turns)?.method, 'zeller', message);
  assert.equal(withHistory('count the days', ...turns).method, 'count');
  assert.equal(withHistory('show it by counting days', ...turns).method, 'count');
  assert.equal(withHistory('step from today', ...turns).method, 'today');
  assert.equal(withHistory("use zeller's formula", ...turns).method, 'zeller');
  // January and February are months 13 and 14 of the previous year in Zeller's formula.
  const january = withHistory('how?', 'what day was 26 january 1950', '…');
  assert.match(january.text, /\*m\* = 13: Zeller counts January and February/);
  assert.match(january.text, /\*\*Why 26 January 1950 is a Thursday\*\*/);
});

test('"why?" after an impossible date explains the month or leap-year rule', () => {
  const feb = withHistory('why?', 'feb 30 2028 which day', '**30 February 2028** is not a valid calendar date.');
  assert.equal(feb.method, 'invalid');
  assert.match(feb.text, /February 2028 has 29 days\. 2028 is divisible by 4 and is not a century year/);
  const april = withHistory('how?', 'which day is 31 april 2027', '…');
  assert.match(april.text, /April always has 30 days/);
});

test('after a weekday answer, a short message with another date gets that date’s weekday', () => {
  const turns = ['which day is 25 december 2030', answer('which day is 25 december 2030').text];
  assert.equal(withHistory('how about 26 jan 1950?', ...turns).text, `26 January 1950 was a **Thursday**.${HOW}`);
  assert.equal(withHistory('and 15 august 1947', ...turns).text, `15 August 1947 was a **Friday**.${HOW}`);
  assert.equal(withHistory('1 january 2000', ...turns).text, `1 January 2000 was a **Saturday**.${HOW}`);
  // "how?" then refers to the newest date.
  const how = withHistory('how?', ...turns, 'how about 26 jan 1950?', '26 January 1950 was a **Thursday**.');
  assert.match(how.text, /\*\*Why 26 January 1950 is a Thursday\*\*/);
});

test('follow-ups go to the model unless a weekday question came just before', () => {
  assert.equal(answerClockQuestion('how?', { now, timeZone, history: [] }), null);
  assert.equal(withHistory('how?', 'explain recursion', 'Recursion is …'), null);
  assert.equal(withHistory('1 january 2000', 'explain recursion', 'Recursion is …'), null);
  // The conversation moved on after the weekday answer.
  assert.equal(
    withHistory('how?', 'which day is 25 december 2030', '…', 'explain recursion', 'Recursion is …'),
    null,
  );
  // Questions that only share a word with a request for the working.
  const turns = ['which day is 25 december 2030', '…'];
  for (const message of [
    'why is christmas on 25 december',
    'how many days until it',
    'how are you',
    'explain recursion',
    'what is the formula for the area of a circle',
  ])
    assert.equal(withHistory(message, ...turns), null, message);
});
