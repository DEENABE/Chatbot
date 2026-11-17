import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Isolate default storage before config.js is loaded.
const appData = fs.mkdtempSync(path.join(os.tmpdir(), 'w1-appdata-'));
process.env.APP_DATA_PATH = appData;
const { runOrchestrator } = await import('../AgentOrchestrator.js');
const { attachSessionBlackboard } = await import('./SessionBlackboard.js');
const { createBlackboardStore } = await import('./BlackboardStore.js');
const { createAgentState, transition } = await import('../AgentState.js');

const TASK = 'check system health report';

function memoryCheckpoints() {
  const saved = new Map();
  const save = (value) => saved.set(value.state.sessionId, JSON.parse(JSON.stringify(value)));
  save.load = (id) => saved.get(id);
  return save;
}

function stubs(overrides = {}) {
  const logged = [];
  return {
    logged,
    deps: {
      save: memoryCheckpoints(),
      createLogger: () => ({ log: (type, payload) => logged.push({ type, payload }) }),
      routeTask: async () => ({ mode: 'agentic', taskType: 'system_diagnostics', via: 'keyword' }),
      createOrchestratorPlan: async () => ({
        steps: [{ tool: 'system', action: 'healthReport', params: {}, description: 'Read health' }],
      }),
      executeStep: async (step) => ({
        success: true,
        toolCallId: step.toolCallId,
        data: { serial: 'SECRET-SERIAL-123', cpu: 12 },
      }),
      verifyOutcome: async () => ({
        success: true,
        summary: 'System looks healthy.',
        recommendation: '',
      }),
      ...overrides,
    },
  };
}

test('W1: an orchestrator run keeps a persisted blackboard in step with AgentState', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w1-bb-'));
  const store = createBlackboardStore(dir);
  const { deps } = stubs({ blackboardStore: store });
  const result = await runOrchestrator({ task: TASK, userId: 'user-1', dependencies: deps });
  assert.equal(result.success, true, JSON.stringify(result));

  const board = store.load(result.sessionId, 'user-1');
  assert.equal(board.taskId, result.sessionId);
  assert.equal(board.status.phase, 'done');
  assert.equal(board.status.verification, 'verified');
  assert.equal(board.status.completedSteps, 1);
  assert.equal(board.sections.requests[0].data.task, TASK);
  assert.deepEqual(board.sections.notes[0].data, {
    routedTo: 'system_diagnostics',
    mode: 'agentic',
    via: 'keyword',
  });
  assert.deepEqual(
    { ...board.sections.trajectories[0].data },
    {
      stepIndex: 0,
      tool: 'system',
      action: 'healthReport',
      success: true,
      needsConfirmation: false,
      code: null,
    },
  );
  assert.equal(board.sections.results[0].data.summary, 'System looks healthy.');
  assert.equal(board.focus.agent, 'HostAgent');
  // Projection only: tool data never reaches the board file.
  assert.doesNotMatch(
    fs.readFileSync(path.join(dir, `${result.sessionId}.json`), 'utf8'),
    /SECRET-SERIAL/,
  );
  assert.throws(
    () => store.load(result.sessionId, 'someone-else'),
    (e) => e.status === 404,
  );
});

test('W1: a failed run is recorded under errors', async () => {
  const store = createBlackboardStore(fs.mkdtempSync(path.join(os.tmpdir(), 'w1-bb-')));
  const { deps } = stubs({
    blackboardStore: store,
    createOrchestratorPlan: async () => ({ steps: [] }),
  });
  const result = await runOrchestrator({ task: TASK, userId: 'user-2', dependencies: deps });
  assert.equal(result.success, false);
  const board = store.load(result.sessionId, 'user-2');
  assert.equal(board.status.phase, 'error');
  assert.equal(board.status.verification, 'failed');
  assert.equal(board.sections.errors[0].data.summary, 'Empty plan.');
});

test('W1: blackboard is fail-open — a broken store never changes the run', async () => {
  const broken = {
    save: () => {
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    },
    load: () => {
      throw new Error('x');
    },
  };
  const { deps, logged } = stubs({ blackboardStore: broken });
  const result = await runOrchestrator({ task: TASK, userId: 'user-3', dependencies: deps });
  assert.equal(result.success, true);
  const errors = logged.filter((e) => e.type === 'blackboard_error');
  assert.equal(errors.length, 1, 'reported once, then disabled');
  assert.equal(errors[0].payload.code, 'ENOSPC');
});

test('W1: anonymous runs and runs with a caller-supplied checkpoint store write no blackboard', async () => {
  const store = createBlackboardStore(fs.mkdtempSync(path.join(os.tmpdir(), 'w1-bb-')));
  let writes = 0;
  const counting = { save: (b) => (writes++, store.save(b)), load: store.load };
  const anon = await runOrchestrator({
    task: TASK,
    dependencies: stubs({ blackboardStore: counting }).deps,
  });
  assert.equal(anon.success, true);
  assert.equal(writes, 0);
  // save overridden, no blackboardStore given → the default on-disk store is not used.
  const inMemory = await runOrchestrator({
    task: TASK,
    userId: 'user-4',
    dependencies: stubs().deps,
  });
  assert.equal(inMemory.success, true);
  assert.equal(fs.existsSync(path.join(appData, 'storage', 'agent-blackboards')), false);
});

test('W1: resume reuses the session board instead of starting a new one', () => {
  const store = createBlackboardStore(fs.mkdtempSync(path.join(os.tmpdir(), 'w1-bb-')));
  let state = createAgentState('open notepad', { ownerId: 'user-5' });
  const first = attachSessionBlackboard({ store, getState: () => state, task: state.task });
  first.observe({
    type: 'router_decision',
    payload: { taskType: 'open_application', mode: 'agentic', via: 'keyword' },
  });
  state = transition(state, 'plan');
  let current = null;
  const resumed = attachSessionBlackboard({ store, getState: () => current, resume: true });
  resumed.observe({ type: 'noop' }); // controller not built yet: must not disable the board
  current = state;
  resumed.observe({ type: 'state_transition', payload: {} });
  const board = store.load(state.sessionId, 'user-5');
  assert.equal(board.sections.requests.length, 1, 'original request kept, not duplicated');
  assert.equal(board.sections.notes[0].data.routedTo, 'open_application');
  assert.equal(board.status.phase, 'plan');
});
