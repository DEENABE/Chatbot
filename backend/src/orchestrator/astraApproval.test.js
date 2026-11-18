import test from 'node:test';
import assert from 'node:assert/strict';
import { clearAstraPlans, nextAstraDecision } from './AstraRunner.js';

// The renderer/orchestrator evidence for: open Notepad, then an approved Save As.
const snapshot = {
  success: true,
  status: 'UI_OBSERVED',
  snapshotId: 'snap-1',
  application: { name: 'Notepad', processId: 1, windowId: 2 },
  elements: [{ elementId: 'e-1', role: 'Document', label: 'Text editor', actions: [] }],
  input: { type: { allowed: true }, keys: { allowed: true } },
};
const plan = {
  app: 'notepad',
  steps: [{ op: 'save_as', path: 'C:\out\a.txt' }],
  install: false,
  task: 'open notepad and save it as C:\out\a.txt',
};
const opened = { toolName: 'desktop_open', success: true, data: snapshot };
const asked = {
  toolName: 'desktop_saveAs',
  success: false,
  data: null,
  error: null,
  needsConfirmation: true,
  confirmationId: 'conf-1',
  confirmationMessage: 'Save the current Notepad document as “C:\out\a.txt”?',
};
const saved = {
  toolName: 'desktop_saveAs',
  success: true,
  data: {
    success: true,
    status: 'FILE_SAVED',
    path: 'C:\out\a.txt',
    bytes: 27,
    verification: { status: 'verified', criterion: 'file_on_disk' },
    message: 'Saved to C:\out\a.txt (27 bytes, verified on disk).',
  },
};
const decide = (key, evidence) =>
  nextAstraDecision({ key, task: plan.task, planner: async () => plan, evidence });

test('a pending approval is reported as waiting, not as a failure', async () => {
  clearAstraPlans?.();
  const d = await decide('approval-wait', [opened, asked]);
  assert.equal(d.waiting, true);
});

test('an approved, disk-verified Save As completes the task (the earlier approval request is not a failure)', async () => {
  clearAstraPlans?.();
  const d = await decide('approval-done', [opened, asked, saved]);
  assert.notEqual(d.success, false, d.message);
  assert.doesNotMatch(String(d.message || ''), /Saving failed/);
});
