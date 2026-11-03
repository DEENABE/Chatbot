import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { CodingTaskRepository } from './CodingTaskRepository.js';
import { fileVersion } from './WorkspaceFiles.js';

const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'chanakya-multimodel-'));
process.env.APP_DATA_PATH = temporary;
// Imported only after APP_DATA_PATH points at a temporary folder: never the real app database.
const { CodingAgentService } = await import('./CodingAgentService.js');
const { MultiModelPipeline, heuristicAnalysis } = await import('./MultiModelPipeline.js');
const { db: applicationDb } = await import('../services/db.js');
after(async () => {
  applicationDb.close();
  await fs.rm(temporary, { recursive: true, force: true });
});

const installed = [
  {
    id: 'qwen2.5-coder:14b',
    family: 'qwen2',
    parameterSize: '14.8B',
    capabilities: ['completion', 'tools'],
    local: true,
  },
  {
    id: 'qwen3:8b',
    family: 'qwen3',
    parameterSize: '8.2B',
    capabilities: ['completion', 'tools', 'thinking'],
    local: true,
  },
];

async function settled(service, task) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const saved = service.get('owner', task.id);
    if (saved.status !== 'running') return saved;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  service.cancel('owner', task.id);
  assert.fail('Coding task did not settle');
}

function fixture(t, { proposals, reasoner, models = installed, testResults = [], pipeline = {} }) {
  const database = new Database(':memory:');
  t.after(() => database.close());
  const files = new Map([['package.json', '{"scripts":{"test":"node --test"}}']]);
  const coderCalls = [];
  const reasonerCalls = [];
  const repository = new CodingTaskRepository(database);
  repository.grant('owner', 'project', 'binding', true);
  const wrap = (kind, fn) => async (input) => {
    reasonerCalls.push({ kind, input });
    return fn(input);
  };
  const service = new CodingAgentService({
    repository,
    model: {
      next: async (input) => {
        coderCalls.push(input);
        const proposal = proposals.shift();
        assert.ok(proposal, 'Coder must not be called beyond its planned observations');
        return { proposal };
      },
    },
    pipeline: new MultiModelPipeline({
      discover: async () => ({ connected: true, models }),
      reasoner: {
        plan: wrap('plan', reasoner.plan),
        analyseFailure: wrap('analyse', reasoner.analyseFailure),
        review: wrap('review', reasoner.review),
      },
      ...pipeline,
    }),
  });
  const guard = {
    inspect: async () => ({ available: true }),
    checkpoint: async () => ({ checkpointId: 'checkpoint' }),
    list: async () => ({
      entries: [...files.keys()].map((p) => ({ path: p, type: 'file' })),
    }),
    read: async ({ path: p }) => {
      if (!files.has(p)) throw Object.assign(new Error('Missing'), { code: 'FILE_NOT_FOUND' });
      return { path: p, content: files.get(p), version: fileVersion(files.get(p)) };
    },
    write: async ({ path: p, content }) => {
      files.set(p, content);
      return { path: p, changed: true, version: fileVersion(content), diff: `+${content}` };
    },
  };
  service.context = async (userId, workspaceId, { taskId, signal } = {}) => ({
    userId,
    workspaceId,
    taskId,
    signal,
    root: temporary,
    binding: 'binding',
    currentBinding: 'binding',
    files: guard,
  });
  repository.setExecutionPolicy('owner', 'project', 'binding', {
    commands: true,
    downloads: false,
  });
  const commands = [];
  service.engine.runtime = {
    inspect: async () => ({ node: { available: true } }),
    preview: async (_tool, params) => ({
      command: [params.executable, ...params.args].join(' '),
      message: 'Runs locally',
      observedFiles: [],
    }),
    run: async (_tool, params) => {
      commands.push([params.executable, ...params.args].join(' '));
      return testResults.shift() || { exitCode: 0, stdout: 'ok', stderr: '' };
    },
  };
  // Manual mode: every command needs the user's approval; the test plays the user.
  const runToEnd = async (task) => {
    for (let i = 0; i < 12; i++) {
      task = await settled(service, task);
      if (task.status !== 'waiting_approval') return task;
      await service.approve('owner', task.id, task.approvals[0].approvalId, true);
    }
    return task;
  };
  return { service, files, coderCalls, reasonerCalls, commands, runToEnd };
}

const write = (p, content) => ({
  kind: 'tool',
  tool: 'fs.write',
  params: { path: p, content, expectedVersion: 'new' },
});
const npmTest = { kind: 'tool', tool: 'tests.run', params: { executable: 'npm', args: ['test'] } };

test('plan → implement → failing test → Qwen3 analysis → correction → pass → review → verified', async (t) => {
  const { service, files, coderCalls, reasonerCalls, commands, runToEnd } = fixture(t, {
    reasoner: {
      plan: async () => ({
        plan: {
          summary: 'Add math helper with tests',
          taskType: 'feature',
          steps: ['Create math.js', 'Create math.test.js', 'Run npm test'],
          files: [{ path: 'math.js', action: 'create', purpose: 'helper' }],
          tests: ['add(1,2) is 3'],
          checks: ['tests'],
          risks: [],
          acceptance: ['npm test passes'],
        },
        metrics: { model: 'qwen3:8b', kind: 'plan' },
      }),
      analyseFailure: async () => ({
        analysis: {
          rootCause: 'add concatenates strings',
          category: 'test_failure',
          action: 'fix_code',
          confidence: 0.9,
          instructions: ['Use Number() in add()'],
          files: ['math.js'],
        },
        metrics: { model: 'qwen3:8b', kind: 'analyse' },
      }),
      review: async () => ({
        review: { verdict: 'approve', issues: [], instructions: [] },
        metrics: { model: 'qwen3:8b', kind: 'review' },
      }),
    },
    testResults: [
      { exitCode: 1, stdout: '', stderr: 'AssertionError: expected 3, got "12"' },
      { exitCode: 0, stdout: '# pass 1', stderr: '' },
    ],
    proposals: [
      write('math.js', 'export const add = (a, b) => a + b;'),
      npmTest,
      {
        kind: 'tool',
        tool: 'fs.write',
        params: {
          path: 'math.js',
          content: 'export const add = (a, b) => Number(a) + Number(b);',
          expectedVersion: fileVersion('export const add = (a, b) => a + b;'),
        },
      },
      npmTest,
      { kind: 'finish', summary: 'Fixed and tested' },
    ],
  });
  const task = await runToEnd(
    await service.start('owner', {
      workspaceId: 'project',
      model: 'qwen2.5-coder:14b',
      task: 'Add an add() helper in math.js and run the tests',
    }),
  );
  assert.equal(task.status, 'done', task.summary);
  assert.deepEqual(
    reasonerCalls.map((c) => c.kind),
    ['plan', 'analyse', 'review'],
  );
  // Reasoner is routed from installed models; coder is the user's selection.
  assert.equal(reasonerCalls[0].input.model, 'qwen3:8b');
  assert.equal(reasonerCalls[0].input.counterpart, 'qwen2.5-coder:14b');
  assert.equal(task.pipeline.mode, 'dual');
  assert.equal(task.pipeline.reasoner, 'qwen3:8b');
  assert.deepEqual(task.plan, ['Create math.js', 'Create math.test.js', 'Run npm test']);
  // The real stderr and exit code reached the analyst.
  const failure = reasonerCalls[1].input.failure;
  assert.equal(failure.exitCode, 1);
  assert.match(failure.stderr, /expected 3/);
  // The coder saw the plan first and the analysis after the failure.
  const lastState = (call) =>
    call.history.find((h) => h.authority === 'server-observed-task-state');
  assert.match(coderCalls[0].task, /Plan from qwen3:8b \(follow in order\):\n1\. Create math\.js/);
  assert.equal(
    lastState(coderCalls[0]).plannerPlan,
    undefined,
    'plan is not duplicated in history',
  );
  assert.match(lastState(coderCalls[2]).failureAnalysis.instructions[0], /Number\(\) in add/);
  assert.equal(lastState(coderCalls[2]).failureAnalysis.attempt, '1/3');
  assert.deepEqual(commands, ['npm test', 'npm test']);
  assert.match(files.get('math.js'), /Number\(a\)/);
  assert.equal(task.pipeline.corrections, 1);
  assert.equal(task.pipeline.reviews[0].verdict, 'approve');
  const stage = (id) => task.pipeline.stages.find((s) => s.id === id).status;
  for (const id of ['scan', 'classify', 'plan', 'implement', 'review', 'analyse', 'verify'])
    assert.equal(stage(id), 'done', id);
  assert.match(task.summary, /Planned by qwen3:8b, implemented by qwen2\.5-coder:14b/);
  assert.match(task.summary, /1 correction/);
});

test('correction loop is bounded: repeated failures stop with CORRECTION_LIMIT, never "done"', async (t) => {
  const failing = { exitCode: 1, stdout: '', stderr: 'Error: still broken' };
  const { service, runToEnd, reasonerCalls } = fixture(t, {
    pipeline: { maxCorrections: 2 },
    reasoner: {
      plan: async () => ({
        plan: {
          summary: 's',
          taskType: 'bugfix',
          steps: ['fix'],
          files: [],
          tests: [],
          checks: [],
          risks: [],
          acceptance: [],
        },
        metrics: {},
      }),
      analyseFailure: async () => ({
        analysis: {
          rootCause: 'broken',
          category: 'logic',
          action: 'fix_code',
          confidence: 0.5,
          instructions: ['try again'],
          files: [],
        },
        metrics: {},
      }),
      review: async () => assert.fail('No review without a passing finish'),
    },
    testResults: [failing, failing, failing],
    proposals: [
      write('a.js', 'x'),
      npmTest,
      write('b.js', 'y'),
      npmTest,
      write('c.js', 'z'),
      npmTest,
    ],
  });
  const task = await runToEnd(
    await service.start('owner', {
      workspaceId: 'project',
      model: 'qwen2.5-coder:14b',
      task: 'Fix the failing test in this project',
    }),
  );
  assert.equal(task.status, 'blocked');
  assert.equal(task.error.code, 'CORRECTION_LIMIT');
  assert.match(task.summary, /Stopped after 2 correction attempts/);
  assert.equal(reasonerCalls.filter((c) => c.kind === 'analyse').length, 2);
});

test('missing Qwen3 degrades to single-model with rule-based failure analysis', async (t) => {
  const { service, runToEnd, reasonerCalls, coderCalls } = fixture(t, {
    models: [installed[0]],
    reasoner: {
      plan: async () => assert.fail('no reasoner installed'),
      analyseFailure: async () => assert.fail('no reasoner installed'),
      review: async () => assert.fail('no reasoner installed'),
    },
    testResults: [
      { exitCode: 1, stdout: '', stderr: "Error: Cannot find module './util.js'" },
      { exitCode: 0, stdout: 'ok', stderr: '' },
    ],
    proposals: [
      write('a.js', 'import "./util.js"'),
      npmTest,
      write('util.js', 'export {}'),
      npmTest,
      { kind: 'finish', summary: 'done' },
    ],
  });
  const task = await runToEnd(
    await service.start('owner', {
      workspaceId: 'project',
      model: 'qwen2.5-coder:14b',
      task: 'Create a.js and run the tests',
    }),
  );
  assert.equal(task.status, 'done', task.summary);
  assert.equal(reasonerCalls.length, 0);
  assert.equal(task.pipeline.mode, 'single');
  assert.match(task.pipeline.notes.map((n) => n.message).join(' '), /ollama pull qwen3:8b/);
  const state = coderCalls[2].history.find((h) => h.authority === 'server-observed-task-state');
  assert.equal(state.failureAnalysis.action, 'fix_code');
  assert.match(task.summary, /Single-model run/);
});

test('a reasoner crash never blocks the coder; review can send the coder back once', async (t) => {
  let reviews = 0;
  const { service, runToEnd, coderCalls } = fixture(t, {
    reasoner: {
      plan: async () => {
        throw Object.assign(new Error('timeout'), { code: 'REASONER_FAILED' });
      },
      analyseFailure: async () => assert.fail('no failures'),
      review: async () => assert.fail('degraded to single after plan failure'),
    },
    proposals: [write('a.js', 'x'), { kind: 'finish', summary: 'done' }],
  });
  const task = await runToEnd(
    await service.start('owner', {
      workspaceId: 'project',
      model: 'qwen2.5-coder:14b',
      task: 'Create a.js. Do not run tests.',
    }),
  );
  assert.equal(task.status, 'done', task.summary);
  assert.equal(task.pipeline.mode, 'single');
  assert.equal(task.pipeline.stages.find((s) => s.id === 'plan').status, 'failed');
  assert.equal(coderCalls.length, 2);

  const second = fixture(t, {
    reasoner: {
      plan: async () => ({
        plan: {
          summary: 's',
          taskType: 'feature',
          steps: ['a'],
          files: [],
          tests: [],
          checks: [],
          risks: [],
          acceptance: [],
        },
        metrics: {},
      }),
      analyseFailure: async () => assert.fail('no failures'),
      review: async () => {
        reviews++;
        return {
          review: {
            verdict: 'request_changes',
            issues: [{ severity: 'blocker', path: 'a.js', message: 'export missing' }],
            instructions: ['export the function'],
          },
          metrics: {},
        };
      },
    },
    proposals: [
      write('a.js', 'x'),
      { kind: 'finish', summary: 'done' },
      write('b.js', 'export const y = 1;'),
      { kind: 'finish', summary: 'done again' },
    ],
  });
  const reviewed = await second.runToEnd(
    await second.service.start('owner', {
      workspaceId: 'project',
      model: 'qwen2.5-coder:14b',
      task: 'Create a.js. Do not run tests.',
    }),
  );
  assert.equal(reviewed.status, 'done', reviewed.summary);
  assert.equal(reviews, 1, 'review rounds are bounded');
  const state = second.coderCalls[2].history.find(
    (h) => h.authority === 'server-observed-task-state',
  );
  assert.equal(state.reviewFindings.issues[0].message, 'export missing');
});

test('input validation for reasoner choice and correction limit', async (t) => {
  const { service } = fixture(t, { reasoner: {}, proposals: [] });
  for (const extra of [{ reasonerModel: 'bad tag!' }, { maxCorrections: 0 }, { maxCorrections: 9 }])
    await assert.rejects(
      service.start('owner', { workspaceId: 'project', model: 'm', task: 'x', ...extra }),
      (e) => e.code === 'INVALID_CODING_TASK',
    );
});

test('heuristic analysis recognises missing packages, syntax and test failures', () => {
  assert.equal(
    heuristicAnalysis({ command: 'npm test', stderr: "Error: Cannot find module 'express'" })
      .action,
    'install_dependency',
  );
  assert.equal(
    heuristicAnalysis({ command: 'node a.js', stderr: 'SyntaxError: Unexpected token }' }).category,
    'syntax',
  );
  assert.equal(
    heuristicAnalysis({ command: 'pytest', stdout: 'FAILED test_x - assert 1 == 2' }).category,
    'test_failure',
  );
});

test('resource monitor reports loaded models, GPU share and limits; freeing is refused while busy', async (t) => {
  const { service } = fixture(t, { reasoner: {}, proposals: [] });
  const report = await service.resources('owner', {
    listLoaded: async () => [
      { name: 'qwen2.5-coder:14b', size: 10e9, size_vram: 5e9, context_length: 8192 },
    ],
    hardware: () => ({ gpus: [{ name: 'RTX 3050', vramMiB: 6144, memoryVerified: true }] }),
  });
  assert.equal(report.gpu.vramMiB, 6144);
  assert.equal(report.loaded[0].gpuPercent, 50);
  assert.equal(report.usedVramBytes, 5e9);
  assert.equal(report.limits.maxCorrections, 3);
  assert.ok(report.memory.totalBytes > 0);
  const unloaded = [];
  const freed = await service.freeModels('owner', {
    listLoaded: async () => [{ name: 'qwen3:8b' }],
    unload: async (name) => unloaded.push(name),
  });
  assert.deepEqual(freed.freed, ['qwen3:8b']);
  service.jobs.set('busy', {});
  await assert.rejects(service.freeModels('owner'), (e) => e.code === 'CODING_BUSY');
  service.jobs.delete('busy');
});

test('planner "create" on an existing file becomes "modify" for the coder; missing .NET is reported', async (t) => {
  const { service, files, coderCalls, runToEnd } = fixture(t, {
    reasoner: {
      plan: async (input) => {
        assert.equal(input.runtimes.dotnet, false);
        return {
          plan: {
            summary: 's',
            taskType: 'feature',
            steps: ['Update login'],
            files: [
              { path: 'src/Login.jsx', action: 'create', purpose: 'login' },
              { path: 'src/Reset.jsx', action: 'modify', purpose: 'reset' },
            ],
            tests: [],
            checks: [],
            risks: [],
            acceptance: [],
          },
          metrics: {},
        };
      },
      analyseFailure: async () => assert.fail('no failures'),
      review: async () => ({
        review: { verdict: 'approve', issues: [], instructions: [] },
        metrics: {},
      }),
    },
    proposals: [write('src/Reset.jsx', 'x'), { kind: 'finish', summary: 'done' }],
  });
  files.set('src/Login.jsx', 'old');
  service.engine.runtime.inspect = async () => ({
    node: { available: true },
    toolchains: { dotnet: { label: '.NET', available: false } },
  });
  const task = await runToEnd(
    await service.start('owner', {
      workspaceId: 'project',
      model: 'qwen2.5-coder:14b',
      task: 'Update the ASP.NET login page. Do not run tests.',
    }),
  );
  assert.equal(task.status, 'done', task.summary);
  const state = coderCalls[0].history.find((h) => h.authority === 'server-observed-task-state');
  assert.ok(state);
  assert.match(coderCalls[0].task, /src\/Login\.jsx \(EXISTS: fs\.read/);
  assert.match(coderCalls[0].task, /src\/Reset\.jsx \(new\)/);
  assert.match(coderCalls[0].guidance, /never write them with expectedVersion "new"/);
  assert.match(task.pipeline.notes.map((n) => n.message).join(' '), /\.NET SDK is not installed/);
  assert.equal(task.pipeline.scan.paths, undefined, 'full path list is never persisted');
});

test('React + Vite starter is written before Qwen3 plans, so the plan modifies instead of recreating', async (t) => {
  let planInput;
  const { service, coderCalls, runToEnd } = fixture(t, {
    reasoner: {
      plan: async (input) => {
        planInput = input;
        return {
          plan: {
            summary: 's',
            taskType: 'feature',
            steps: ['Add a login form to App.jsx'],
            files: [
              { path: 'src/App.jsx', action: 'create', purpose: 'login' },
              { path: 'src/Login.jsx', action: 'create', purpose: 'form' },
            ],
            tests: [],
            checks: [],
            risks: [],
            acceptance: [],
          },
          metrics: {},
        };
      },
      analyseFailure: async () => assert.fail('no failures'),
      review: async () => ({
        review: { verdict: 'approve', issues: [], instructions: [] },
        metrics: {},
      }),
    },
    proposals: [
      write('src/Login.jsx', 'export default () => null;'),
      { kind: 'finish', summary: 'done' },
      { kind: 'finish', summary: 'build passed' },
      { kind: 'finish', summary: 'build passed' },
    ],
  });
  const task = await runToEnd(
    await service.start('owner', {
      workspaceId: 'project',
      model: 'qwen2.5-coder:14b',
      task: 'Create a React + Vite login page. Do not run tests.',
    }),
  );
  assert.equal(task.status, 'done', task.summary);
  assert.match(planInput.scan, /src\/App\.jsx/, 'planner saw the starter files');
  assert.match(coderCalls[0].task, /src\/App\.jsx \(EXISTS/);
  assert.match(coderCalls[0].task, /src\/Login\.jsx \(new\)/);
  const tools = task.state.state.attempts.map((a) => `${a.request.tool}.${a.request.action}`);
  assert.ok(tools.indexOf('fs.write') < tools.length, 'starter written');
});
