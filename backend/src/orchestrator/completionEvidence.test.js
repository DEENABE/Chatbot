import test from 'node:test';
import assert from 'node:assert/strict';
import { nextDesktopDecision, evidenceElementId } from './GenericAppPlanner.js';

// Reproduces the real failing run "open vlc and open the Media menu" (docs/ufo2-debug/ROOT_CAUSE_ANALYSIS.md, Run A).
const safe = (operation) => ({ operation, permission: 'SAFE_WRITE', allowed: true });
const el = (id, role, label, ops = ['invoke']) => ({
  elementId: id,
  role,
  label,
  enabled: true,
  actions: ops.map(safe),
});
const base = [
  el('id-title', 'TitleBar', 'VLC media player', []),
  el('id-media', 'MenuItem', 'Media Alt+M', ['invoke', 'expand']),
  el('id-playback', 'MenuItem', 'Playback Alt+l', ['invoke', 'expand']),
];
const snapshot = (id, elements) => ({
  status: 'UI_OBSERVED',
  snapshotId: id,
  application: { name: 'VLC media player' },
  inspectionStatus: 'available',
  elements,
  input: { keys: { allowed: true }, type: { allowed: false } },
});
const before = snapshot('snap-1', base);
const after = snapshot('snap-2', [
  ...base,
  el('id-open-file', 'MenuItem', 'Open File... Ctrl+O'),
  el('id-quit', 'MenuItem', 'Quit Ctrl+Q'),
]);
const opened = { toolName: 'desktop_open', success: true, data: before };
const clicked = (snap) => ({
  toolName: 'desktop_click',
  success: true,
  data: {
    success: true,
    status: 'UI_ACTION_VERIFIED',
    operation: 'invoke',
    targetLabel: 'Media Alt+M',
    snapshot: snap,
  },
});
const intent = { query: 'vlc', goal: 'open the Media menu', task: 'open the Media menu' };
const task = 'open the Media menu';

/** One stub plays the planner model (proposals) and the independent reviewer (distinguished by its system prompt). */
function stubs(proposals, reviewerSays = { success: true, reason: 'menu items visible' }) {
  const seen = { reviewed: [], prompts: [] };
  const queue = [...proposals];
  const complete = async (request) => {
    if (/^Verify a Windows task/.test(request.system)) {
      seen.reviewed.push(JSON.parse(request.prompt));
      return reviewerSays;
    }
    seen.prompts.push(request.prompt);
    return queue.shift();
  };
  return { complete, seen };
}

test('Run A: completion citing the control by name reaches the reviewer and native verify', async () => {
  const { complete, seen } = stubs([
    { kind: 'complete', evidenceIds: ['invoke “Media Alt+M”'], summary: 'Opened the Media menu.', primitive: true },
  ]);
  const d = await nextDesktopDecision({ task, intent, evidence: [opened, clicked(after)], complete });
  assert.deepEqual(d.call, {
    tool: 'desktop',
    action: 'verify',
    params: { snapshotId: 'snap-2', goal: task, evidenceIds: ['id-media'] },
  });
  assert.equal(seen.reviewed.length, 1, 'the independent reviewer still decides');
  assert.match(JSON.stringify(seen.reviewed[0].evidence), /Media Alt\+M/);
});

test('the reviewer can still refuse; unknown or ambiguous names are never guessed', async () => {
  const refused = stubs(
    [{ kind: 'complete', evidenceIds: ['Media Alt+M'], summary: 'done', primitive: true }],
    { success: false, reason: 'not proven' },
  );
  const r1 = await nextDesktopDecision({ task, intent, evidence: [opened, clicked(after)], complete: refused.complete });
  assert.equal(r1.success, false);
  assert.equal(r1.status, 'NO_PERMITTED_ACTION');

  const twin = snapshot('snap-3', [...after.elements, el('id-media-2', 'MenuItem', 'Media Alt+M')]);
  assert.equal(evidenceElementId(twin, 'invoke “Media Alt+M”'), null, 'two elements with that label');
  assert.equal(evidenceElementId(after, 'opened the menu'), null, 'no element with that label');
  assert.equal(evidenceElementId(after, 'e1'), 'id-media', 'eN ids keep working');

  const bad = stubs([
    { kind: 'complete', evidenceIds: ['the menu is open'], summary: 'done', primitive: true },
    { kind: 'complete', evidenceIds: ['the menu is open'], summary: 'done', primitive: true },
    { kind: 'complete', evidenceIds: ['the menu is open'], summary: 'done', primitive: true },
  ]);
  const r2 = await nextDesktopDecision({ task, intent, evidence: [opened, clicked(after)], complete: bad.complete });
  assert.equal(r2.status, 'NO_PERMITTED_ACTION');
  assert.match(r2.message, /such as e1 \(“Media Alt\+M”\)/, 'retry names valid ids');
  assert.match(bad.seen.prompts[1], /REJECTED_PROPOSALS/);
});

test('Run B: a third identical activation of a toggling menu is refused, plain buttons are not', async () => {
  const again = { kind: 'click', elementId: 'e1', primitive: true };
  const { complete } = stubs([again, again, again]);
  const loop = await nextDesktopDecision({
    task,
    intent,
    evidence: [opened, clicked(after), clicked(before)],
    complete,
  });
  assert.equal(loop.status, 'NO_PERMITTED_ACTION');
  assert.match(loop.message, /already done twice and verified/);

  const digits = snapshot('calc', [el('id-two', 'Button', 'Two')]);
  const pressed = {
    toolName: 'desktop_click',
    success: true,
    data: { success: true, status: 'UI_ACTION_VERIFIED', operation: 'invoke', targetLabel: 'Two', snapshot: digits },
  };
  const calc = stubs([{ kind: 'click', elementId: 'e0', primitive: true }]);
  const d = await nextDesktopDecision({
    task: 'type 222',
    intent: { query: 'calculator', goal: 'type 222', task: 'type 222' },
    evidence: [{ toolName: 'desktop_open', success: true, data: digits }, pressed, pressed],
    complete: calc.complete,
  });
  assert.equal(d.call?.action, 'click', 'a third press of a plain button is allowed');
});
