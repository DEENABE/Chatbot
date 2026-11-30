import test from 'node:test';
import assert from 'node:assert/strict';
import { CodingModelAdapter, compactTaskState } from './CodingModelAdapter.js';
import { InferenceGate } from '../services/inferenceGate.js';
import { getCachedHardwareProfile } from '../services/gpuProfile.js';
import { CODING_TOOLS } from './contracts.js';
import { codingGuidance } from './CodingGuidance.js';

const hardware = getCachedHardwareProfile({
  totalMemory: 32 * 1024 ** 3,
  freeMemory: 16 * 1024 ** 3,
  adapters: [{ name: 'RTX 3050', vramMiB: 6144, memoryVerified: true }],
  env: {},
  residency: [],
});
const installed = {
  id: 'qwen2.5-coder:14b',
  local: true,
  capabilities: ['completion', 'tools'],
  capabilityVerified: true,
  contextWindow: 32768,
};

test('server task state with no-progress feedback is compacted, never dropped, on an 8K context', async () => {
  let sent;
  const adapter = new CodingModelAdapter({
    discover: async () => ({ connected: true, models: [installed] }),
    freeMemory: () => 16 * 1024 ** 3,
    hardwareProfile: () => hardware,
    gate: new InferenceGate(),
    fetch: async (_url, init) => {
      sent = JSON.parse(init.body);
      return new Response(
        JSON.stringify({
          model: installed.id,
          done: true,
          message: { content: JSON.stringify({ kind: 'finish', summary: 'ok' }) },
        }),
        { status: 200 },
      );
    },
  });
  const goal = 'Create a login page with React and an Express API';
  const bulkyState = {
    authority: 'server-observed-task-state',
    changedFiles: Array.from({ length: 40 }, (_, i) => ({
      path: `src/components/Generated${i}.jsx`,
      version: 'a'.repeat(64),
      deleted: false,
    })),
    requiredValidations: ['build'],
    validation: [],
    projectScaffold: 'x'.repeat(600),
    noProgress: 'You already ran fs.read with these exact parameters. Do not repeat it.',
  };
  const history = [
    { tool: 'fs.read', success: true, data: { path: 'src/App.jsx', content: 'y'.repeat(2500) } },
    bulkyState,
    { executionPolicy: { commands: true, downloads: true } },
  ];
  await adapter.next({
    model: installed.id,
    task: goal,
    history,
    tools: CODING_TOOLS,
    guidance: codingGuidance('React Vite website'),
    contextWindow: 8192,
  });
  const user = JSON.parse(sent.messages.at(-1).content);
  const state = user.observations.find((o) => o.authority === 'server-observed-task-state');
  assert.ok(state, 'state entry must reach the model');
  assert.match(state.noProgress, /Do not repeat it/);
});

test('compactTaskState keeps feedback and drops bulky context', () => {
  const compact = compactTaskState({
    authority: 'server-observed-task-state',
    noProgress: 'n'.repeat(2000),
    failureAnalysis: { rootCause: 'r', action: 'fix_code', instructions: ['a', 'b', 'c', 'd'] },
    changedFiles: [{ path: 'a.js', version: 'v' }],
    validation: [1, 2, 3, 4, 5, 6],
    projectScaffold: 'long note',
  });
  assert.equal(compact.noProgress.length, 600);
  assert.deepEqual(compact.failureAnalysis.instructions, ['a', 'b', 'c']);
  assert.deepEqual(compact.changedFiles, ['a.js']);
  assert.deepEqual(compact.validation, [3, 4, 5, 6]);
  assert.match(compact.projectScaffold, /edit src\/App\.jsx/);
});
