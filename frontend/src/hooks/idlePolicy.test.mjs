import test from 'node:test';
import assert from 'node:assert/strict';
import {
  IDLE_COLLAPSE_MS,
  IDLE_LOGOUT_MS,
  isAppBusy,
  shouldCollapse,
  shouldIdleLogout,
} from './idlePolicy.js';

test('IDLE_LOGOUT_MS is 5 minutes and IDLE_COLLAPSE_MS is 3 minutes', () => {
  assert.equal(IDLE_COLLAPSE_MS, 3 * 60 * 1000);
  assert.equal(IDLE_LOGOUT_MS, 5 * 60 * 1000);
});

test('isAppBusy detects running work across chat, coding, uploads, tools, media, and API calls', () => {
  assert.equal(isAppBusy({}), false);
  assert.equal(isAppBusy({ isGenerating: true }), true);
  assert.equal(isAppBusy({ generatingChats: { c1: { controller: {} } } }), true);
  assert.equal(isAppBusy({ isCodingBusy: true }), true);
  assert.equal(isAppBusy({ isUploadingAttachments: true }), true);
  assert.equal(isAppBusy({ isUploadingDocs: true }), true);
  assert.equal(isAppBusy({ uploadIndexing: { completed: 1, total: 3 } }), true);
  assert.equal(isAppBusy({ softwareOperation: { status: 'Installing' } }), true);
  assert.equal(isAppBusy({ micListening: true }), true);
  assert.equal(isAppBusy({ avatarSpeaking: true }), true);
  assert.equal(isAppBusy({ isOcrProcessing: true }), true);
  assert.equal(isAppBusy({ isScreenRecording: true }), true);
  assert.equal(isAppBusy({ activeToolExecutions: 1 }), true);
  assert.equal(isAppBusy({ activeOperations: 1 }), true);
  assert.equal(isAppBusy({ pendingConfirmations: [{ confirmationId: '1' }] }), true);
  assert.equal(isAppBusy({ pendingAppChoices: [{ choiceId: '1' }] }), true);
  assert.equal(isAppBusy({ pendingSoftwareChoices: [{ discoveryId: '1' }] }), true);
  assert.equal(isAppBusy({ ocrScreenshot: 'data:image/png;base64,...' }), true);
  assert.equal(isAppBusy({}, { hidden: true }), true);
  assert.equal(isAppBusy({}, { extraBusy: true }), true);
});

test('shouldCollapse only triggers after 3 minutes when not busy', () => {
  assert.equal(shouldCollapse({ idleMs: IDLE_COLLAPSE_MS - 1, busy: false }), false);
  assert.equal(shouldCollapse({ idleMs: IDLE_COLLAPSE_MS, busy: false }), true);
  assert.equal(shouldCollapse({ idleMs: IDLE_COLLAPSE_MS * 2, busy: true }), false);
});

test('shouldIdleLogout logs out after 5 minutes of inactivity only when nothing is running', () => {
  assert.equal(shouldIdleLogout({ idleMs: IDLE_LOGOUT_MS - 1, busy: false, signedIn: true }), false);
  assert.equal(shouldIdleLogout({ idleMs: IDLE_LOGOUT_MS, busy: false, signedIn: true }), true);
  // Keep login while something is running, even past 5 minutes.
  assert.equal(shouldIdleLogout({ idleMs: IDLE_LOGOUT_MS * 3, busy: true, signedIn: true }), false);
  // Logged-out users do not trigger logout.
  assert.equal(shouldIdleLogout({ idleMs: IDLE_LOGOUT_MS * 2, busy: false, signedIn: false }), false);
});
