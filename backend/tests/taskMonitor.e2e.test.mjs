// Task monitor: status projection of uploads, document jobs and agent blackboards, plus the
// GET /api/tasks route with real session auth and per-owner isolation.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-monitor-'));
process.env.APP_DATA_PATH = dataDir;

const { default: express } = await import('express');
const { createTasksRouter } = await import('../src/routes/tasks.js');
const { createBlackboardStore } = await import('../src/orchestrator/ufo2/BlackboardStore.js');
const { createBlackboard, post, syncFromAgentState } =
  await import('../src/orchestrator/ufo2/Blackboard.js');
const { JobRegistry } = await import('../src/docintel/stores.js');
const { agentTask, ingestionTask, documentTask, listUserTasks, STALLED_AFTER_MS } =
  await import('../src/services/taskMonitor.js');
const { db } = await import('../src/services/db.js');
const { createSession } = await import('../src/services/sessionService.js');

const user = (name) => {
  const id = crypto.randomUUID();
  db.prepare(
    "INSERT INTO users (id, username, displayName, passwordHash, salt) VALUES (?, ?, ?, 'x', 'y')",
  ).run(id, name, name);
  return { id, token: createSession(id).token };
};
const alice = user('alice-tasks');
const bob = user('bob-tasks');

const boardDir = path.join(dataDir, 'boards');
const store = createBlackboardStore(boardDir);
const NOW = Date.parse('2026-11-18T10:00:00.000Z');
const at = (msAgo) => new Date(NOW - msAgo).toISOString();

function board(ownerId, { task, phase, plan = [], steps = [], final = null, updatedAgo = 1000 }) {
  const taskId = crypto.randomUUID();
  let b = createBlackboard({ taskId, ownerId, now: at(updatedAgo + 5000) });
  b = post(
    b,
    'requests',
    { task, source: 'chat' },
    { agent: 'HostAgent', ownerId, now: at(updatedAgo + 5000) },
  );
  for (const s of steps)
    b = post(b, 'trajectories', s, { agent: 'AppAgent', ownerId, now: at(updatedAgo) });
  if (final)
    b = post(b, final.success ? 'results' : 'errors', final, {
      agent: 'HostAgent',
      ownerId,
      now: at(updatedAgo),
    });
  b = syncFromAgentState(
    b,
    { ownerId, phase, plan, verdict: phase === 'done' ? { success: true } : null },
    { now: at(updatedAgo) },
  );
  return b;
}

const uploads = new Map([
  [
    alice.id,
    [
      {
        id: 'u1',
        status: 'running',
        purpose: 'knowledge',
        total: 4,
        completed: 3,
        current: 'sales.xlsx',
        createdAt: NOW - 9000,
        finishedAt: null,
      },
    ],
  ],
]);
const docJobs = new JobRegistry();

const app = express();
app.use(express.json());
app.use(
  '/api/tasks',
  createTasksRouter({
    listUploads: (userId) => uploads.get(userId) || [],
    listDocumentJobs: (userId) => docJobs.list(userId),
    store,
    now: () => NOW,
  }),
);
const server = await new Promise((resolve) => {
  const s = app.listen(0, '127.0.0.1', () => resolve(s));
});
const base = `http://127.0.0.1:${server.address().port}`;
test.after(() => {
  server.close();
  try {
    db.close();
  } catch {
    /* already closed */
  }
  fs.rmSync(dataDir, { recursive: true, force: true });
});
const get = async (token) => {
  const response = await fetch(`${base}/api/tasks`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  return {
    status: response.status,
    json: await response.json(),
    cache: response.headers.get('cache-control'),
  };
};

test('agent boards map phases to monitor statuses with step progress', () => {
  const running = agentTask(
    board(alice.id, {
      task: 'Open Excel and sum column B',
      phase: 'act',
      plan: [{ status: 'done' }, { status: 'running' }, { status: 'pending' }, { status: 'done' }],
      steps: [{ stepIndex: 0, tool: 'app', action: 'open', success: true }],
    }),
    { now: NOW },
  );
  assert.equal(running.status, 'running');
  assert.equal(running.progress, 50);
  assert.match(running.detail, /Running a step · last step app\.open/);
  assert.equal(running.cancel, null);

  const waiting = agentTask(
    board(alice.id, { task: 'Delete temp files', phase: 'waiting_confirmation' }),
    { now: NOW },
  );
  assert.equal(waiting.status, 'waiting');
  assert.match(waiting.detail, /approval/);

  const failed = agentTask(
    board(alice.id, {
      task: 'Create folder',
      phase: 'error',
      steps: [
        { stepIndex: 0, tool: 'desktop', action: 'open', success: false, code: 'APP_NOT_FOUND' },
      ],
      final: { success: false, summary: 'Chat ended with incomplete tool work.' },
    }),
    { now: NOW },
  );
  assert.equal(failed.status, 'failed');
  assert.match(failed.detail, /incomplete tool work.*desktop\.open \(APP_NOT_FOUND\)/);

  const stalled = agentTask(
    board(alice.id, { task: 'Old run', phase: 'act', updatedAgo: STALLED_AFTER_MS + 1 }),
    { now: NOW },
  );
  assert.equal(stalled.status, 'stalled');

  const done = agentTask(
    board(alice.id, {
      task: 'Done run',
      phase: 'done',
      final: { success: true, summary: 'Folder created.' },
    }),
    { now: NOW },
  );
  assert.deepEqual([done.status, done.progress, done.detail], ['done', 100, 'Folder created.']);
});

test('upload and document jobs carry progress and their cancel endpoint', async () => {
  const up = ingestionTask({
    id: 'j',
    status: 'queued',
    total: 2,
    completed: 0,
    queuedAhead: 1,
    createdAt: NOW,
  });
  assert.deepEqual(
    [up.status, up.progress, up.cancel],
    ['queued', null, { kind: 'upload', id: 'j' }],
  );
  assert.match(up.detail, /1 earlier/);

  let release;
  const job = docJobs.start(
    alice.id,
    'generate',
    ({ progress }) => {
      progress(40, 'Creating the file');
      return new Promise((resolve) => (release = resolve));
    },
    { label: 'Create Q3 report.pdf' },
  );
  await new Promise((r) => setImmediate(r));
  const view = documentTask(docJobs.list(alice.id)[0]);
  assert.deepEqual(
    [view.title, view.status, view.progress, view.detail, view.cancel],
    ['Create Q3 report.pdf', 'running', 40, 'Creating the file', { kind: 'document', id: job.id }],
  );
  assert.equal('result' in docJobs.list(alice.id)[0], false, 'list never carries job results');
  release({ status: 'ok' });
  await new Promise((r) => setImmediate(r));
  assert.equal(documentTask(docJobs.list(alice.id)[0]).status, 'done');
});

test('one broken source does not hide the others', () => {
  const out = listUserTasks('x', {
    listUploads: () => {
      throw new Error('boom');
    },
    listDocumentJobs: () => [
      { id: 'd', kind: 'convert', status: 'running', progress: { percent: 10 }, createdAt: NOW },
    ],
    listBoards: () => [],
    now: NOW,
  });
  assert.equal(out.tasks.length, 1);
  assert.equal(out.active, 1);
});

test('GET /api/tasks returns only the caller’s work, active first', async () => {
  store.save(
    board(alice.id, {
      task: 'Alice finished task',
      phase: 'done',
      final: { success: true, summary: 'ok' },
      updatedAgo: 60_000,
    }),
  );
  store.save(board(alice.id, { task: 'Alice running task', phase: 'plan', updatedAgo: 2000 }));
  store.save(board(bob.id, { task: 'Bob secret task', phase: 'act' }));
  fs.writeFileSync(path.join(boardDir, 'broken.json'), '{not json');

  const r = await get(alice.token);
  assert.equal(r.status, 200);
  assert.equal(r.cache, 'no-store');
  const titles = r.json.tasks.map((t) => t.title);
  assert.ok(titles.includes('Alice running task'));
  assert.ok(titles.includes('Index 4 files'));
  assert.ok(!titles.some((t) => /Bob/.test(t)), 'another user’s board never appears');
  assert.ok(['running', 'waiting', 'queued'].includes(r.json.tasks[0].status));
  assert.equal(r.json.tasks.at(-1).title, 'Alice finished task');

  const b = await get(bob.token);
  assert.deepEqual(
    b.json.tasks.map((t) => t.title),
    ['Bob secret task'],
  );

  const anon = await fetch(`${base}/api/tasks`);
  assert.equal(anon.status, 401);
});
