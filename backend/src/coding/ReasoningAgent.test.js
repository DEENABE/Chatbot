import test from 'node:test';
import assert from 'node:assert/strict';
import { InferenceGate } from '../services/inferenceGate.js';
import {
  ReasoningAgent,
  normalizeAnalysis,
  normalizePlan,
  normalizeReview,
  tail,
} from './ReasoningAgent.js';

const reply = (content, extra = {}) => ({
  ok: true,
  status: 200,
  text: async () =>
    JSON.stringify({ model: 'qwen3:8b', done: true, message: { content }, ...extra }),
});
const agent = (fetch, extra = {}) =>
  new ReasoningAgent({
    fetch,
    gate: new InferenceGate(),
    hardware: () => ({ gpus: [{ vramMiB: 6144, memoryVerified: true }] }),
    freeMemory: () => 16 * 1024 ** 3,
    listLoaded: async () => [],
    unload: async () => {},
    ...extra,
  });

test('plans are normalised: unsafe paths dropped, enums enforced, sizes bounded', () => {
  const plan = normalizePlan({
    summary: 'x'.repeat(2000),
    taskType: 'hack',
    steps: Array.from({ length: 20 }, (_, i) => `step ${i}`),
    files: [
      { path: 'src/a.js', action: 'create' },
      { path: '../outside.js', action: 'modify' },
      { path: 'C:\\Windows\\x.dll', action: 'delete' },
      { path: '/etc/passwd', action: 'read' },
    ],
    checks: ['tests', 'format-disk', 'build'],
  });
  assert.equal(plan.summary.length, 600);
  assert.equal(plan.taskType, 'feature');
  assert.equal(plan.steps.length, 10);
  assert.deepEqual(
    plan.files.map((f) => f.path),
    ['src/a.js'],
  );
  assert.deepEqual(plan.checks, ['tests', 'build']);
});

test('review verdict needs a blocking issue; analysis enums fall back safely', () => {
  assert.equal(
    normalizeReview({ verdict: 'request_changes', issues: [{ severity: 'minor', message: 'nit' }] })
      .verdict,
    'approve',
  );
  assert.equal(
    normalizeReview({
      verdict: 'request_changes',
      issues: [{ severity: 'blocker', message: 'broken import', path: 'src/a.js' }],
    }).verdict,
    'request_changes',
  );
  const a = normalizeAnalysis({ action: 'rm -rf', category: 'x', confidence: 7 });
  assert.equal(a.action, 'fix_code');
  assert.equal(a.category, 'unknown');
  assert.equal(a.confidence, 1);
  assert.equal(tail('abcdef', 3), '…def');
});

test('failure analysis calls the local reasoner with real output and a JSON schema', async () => {
  let body;
  const reasoner = agent(async (url, init) => {
    assert.equal(url, 'http://127.0.0.1:11434/api/chat');
    body = JSON.parse(init.body);
    return reply(
      JSON.stringify({
        rootCause: 'add() returns a string',
        category: 'test_failure',
        action: 'fix_code',
        confidence: 0.8,
        instructions: ['Return a number from add() in src/math.js'],
        files: ['src/math.js'],
      }),
    );
  });
  const { analysis, metrics } = await reasoner.analyseFailure({
    model: 'qwen3:8b',
    goal: 'Fix add',
    failure: {
      command: 'npm test',
      exitCode: 1,
      stdout: '',
      stderr: 'AssertionError: expected 3 got "12"',
    },
    iteration: 1,
    maxIterations: 3,
  });
  assert.equal(body.model, 'qwen3:8b');
  assert.equal(body.stream, false);
  assert.equal(body.think, false);
  assert.equal(body.format.required.includes('action'), true);
  assert.match(body.messages[1].content, /expected 3 got/);
  assert.match(body.messages[1].content, /"exitCode":1/);
  assert.equal(analysis.category, 'test_failure');
  assert.deepEqual(analysis.files, ['src/math.js']);
  assert.equal(metrics.model, 'qwen3:8b');
});

test('invalid JSON is retried once, then reported as a reasoner failure', async () => {
  let calls = 0;
  const ok = agent(async () =>
    ++calls === 1
      ? reply('Sure! Here is the plan')
      : reply('<think>hmm</think>{"summary":"s","taskType":"bugfix","steps":["a"]}'),
  );
  const { plan } = await ok.plan({ model: 'qwen3:8b', goal: 'fix it', scan: null });
  assert.equal(calls, 2);
  assert.equal(plan.taskType, 'bugfix');
  const bad = agent(async () => reply('not json'));
  await assert.rejects(
    bad.plan({ model: 'qwen3:8b', goal: 'fix it', scan: null }),
    (e) => e.code === 'REASONER_OUTPUT_INVALID',
  );
  const down = agent(async () => ({ ok: false, status: 404, text: async () => '' }));
  await assert.rejects(
    down.plan({ model: 'qwen3:8b', goal: 'x' }),
    (e) => e.code === 'REASONER_UNAVAILABLE',
  );
});

test('on a 6 GB GPU the loaded coder is unloaded before the reasoner runs', async () => {
  const unloaded = [];
  const reasoner = agent(async () => reply('{"verdict":"approve","issues":[]}'), {
    listLoaded: async () => [{ name: 'qwen2.5-coder:14b' }],
    unload: async (name) => unloaded.push(name),
  });
  const { review, metrics } = await reasoner.review({
    model: 'qwen3:8b',
    counterpart: 'qwen2.5-coder:14b',
    goal: 'x',
    diffs: [],
  });
  assert.equal(review.verdict, 'approve');
  assert.deepEqual(unloaded, ['qwen2.5-coder:14b']);
  assert.deepEqual(metrics.freed, ['qwen2.5-coder:14b']);
  const big = agent(async () => reply('{"verdict":"approve","issues":[]}'), {
    hardware: () => ({ gpus: [{ vramMiB: 24576, memoryVerified: true }] }),
    listLoaded: async () => [{ name: 'qwen2.5-coder:14b' }],
    unload: async (name) => unloaded.push(`big:${name}`),
  });
  await big.review({ model: 'qwen3:8b', counterpart: 'qwen2.5-coder:14b', goal: 'x', diffs: [] });
  assert.equal(unloaded.length, 1);
});
