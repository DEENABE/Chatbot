import test from 'node:test';
import assert from 'node:assert/strict';
import { IDLE_COLLAPSE_MS, isAppBusy, shouldCollapse } from './idlePolicy.js';

test('the idle limit is three minutes', () => {
  assert.equal(IDLE_COLLAPSE_MS, 180000);
});

test('collapses once the window has been idle for the full limit', () => {
  assert.equal(shouldCollapse({ idleMs: IDLE_COLLAPSE_MS }), true);
  assert.equal(shouldCollapse({ idleMs: IDLE_COLLAPSE_MS + 1 }), true);
});

test('does not collapse before the limit', () => {
  assert.equal(shouldCollapse({ idleMs: IDLE_COLLAPSE_MS - 1 }), false);
  assert.equal(shouldCollapse({ idleMs: 0 }), false);
});

test('never collapses while the app is busy, however long it has been idle', () => {
  assert.equal(shouldCollapse({ idleMs: IDLE_COLLAPSE_MS * 10, busy: true }), false);
});

test('isAppBusy detects all active query, coding, upload, tool and modal states', () => {
  assert.equal(isAppBusy({}), false);
  assert.equal(isAppBusy({ isGenerating: true }), true);
  assert.equal(isAppBusy({ generatingChats: { 'chat-1': {} } }), true);
  assert.equal(isAppBusy({ isCodingBusy: true }), true);
  assert.equal(isAppBusy({ isUploadingAttachments: true }), true);
  assert.equal(isAppBusy({ isUploadingDocs: true }), true);
  assert.equal(isAppBusy({ activeToolExecutions: 1 }), true);
  assert.equal(isAppBusy({ pendingConfirmations: [{}] }), true);
  assert.equal(isAppBusy({ pendingAppChoices: [{}] }), true);
  assert.equal(isAppBusy({ pendingSoftwareChoices: [{}] }), true);
  assert.equal(isAppBusy({}, { hidden: true }), true);
});
