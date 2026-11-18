import test from 'node:test';
import assert from 'node:assert/strict';
import { pollDelay, progressText, timeAgo, summaryText, FILTERS, isActive } from './taskDisplay.js';

test('polls fast only while work is active and the window is visible', () => {
  assert.equal(pollDelay({ active: 2 }), 2000);
  assert.equal(pollDelay({ active: 0 }), 10000);
  assert.equal(pollDelay({ active: 3, hidden: true }), null);
  assert.equal(pollDelay({ active: 3, failed: true }), 10000);
});

test('formats progress, time and the summary line', () => {
  assert.equal(progressText(74.6), '75%');
  assert.equal(progressText(null), '–');
  const now = Date.parse('2026-11-18T10:00:00Z');
  assert.equal(timeAgo('2026-11-18T09:59:50Z', now), 'just now');
  assert.equal(timeAgo('2026-11-18T09:55:00Z', now), '5 min ago');
  assert.equal(timeAgo('2026-11-18T07:00:00Z', now), '3 h ago');
  assert.equal(timeAgo('not a date', now), '');
  assert.equal(summaryText({ running: 2, waiting: 1, done: 4 }), '2 running · 1 needs you');
  assert.equal(summaryText({ done: 3 }), 'Nothing running');
});

test('filters split active from finished work', () => {
  const tasks = ['running', 'waiting', 'queued', 'stalled', 'done', 'failed', 'cancelled'].map(
    (status) => ({ status }),
  );
  const pick = (id) => tasks.filter(FILTERS.find((f) => f.id === id).test).map((t) => t.status);
  assert.deepEqual(pick('active'), ['running', 'waiting', 'queued', 'stalled']);
  assert.deepEqual(pick('finished'), ['done', 'failed', 'cancelled']);
  assert.equal(isActive({ status: 'stalled' }), false);
});
