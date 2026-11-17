// Chat-mode task blackboard, end to end: a real chat-mode ExecutionController + the renderer relay
// (ChatBlackboard.createBlackboardRelay) → real HTTP → /api/blackboards route with real session auth.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-blackboard-'));
process.env.APP_DATA_PATH = dataDir;

const { default: express } = await import('express');
const { createBlackboardRouter } = await import('../src/routes/blackboards.js');
const { createBlackboardStore } = await import('../src/orchestrator/ufo2/BlackboardStore.js');
const { createBlackboardRelay } = await import('../src/orchestrator/ufo2/ChatBlackboard.js');
const { ExecutionController } = await import('../src/orchestrator/ExecutionController.js');
const { db } = await import('../src/services/db.js');
const { createSession } = await import('../src/services/sessionService.js');

const user = (name) => {
  const id = crypto.randomUUID();
  db.prepare(
    "INSERT INTO users (id, username, displayName, passwordHash, salt) VALUES (?, ?, ?, 'x', 'y')",
  ).run(id, name, name);
  return { id, token: createSession(id).token };
};
const alice = user('alice');
const bob = user('bob');

const boardDir = path.join(dataDir, 'boards');
const app = express();
app.use(express.json());
app.use('/api/blackboards', createBlackboardRouter({ store: createBlackboardStore(boardDir) }));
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
  try {
    fs.rmSync(dataDir, { recursive: true, force: true });
  } catch {
    /* harmless */
  }
});

const call = async (method, url, token, body) => {
  const response = await fetch(base + url, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, json: await response.json() };
};

/** A chat execution exactly as createChatExecution builds it, but with an injectable relay sender. */
function chatExecution(task, token, sent = []) {
  const relay = createBlackboardRelay({
    send: async (body) => {
      sent.push(body);
      const r = await call('POST', `/api/blackboards/${body.sessionId}/events`, token, body);
      if (r.status !== 200) throw Object.assign(new Error(r.json.error), { status: r.status });
    },
  });
  let c = null;
  c = new ExecutionController(task, {
    mode: 'chat',
    save: () => {},
    onEvent: (event) => relay.observe(event, c.state),
  });
  return { c, relay, sent };
}
// Mirrors executeChatCall: one model tool call → plan one step → execute through the controller.
const toolStep = (c, id, tool, action, result) => {
  c.plan([
    {
      toolCallId: id,
      tool,
      action,
      params: { secretParam: 'TOP-SECRET-PARAM' },
      description: `${tool}_${action}`,
    },
  ]);
  return c.execute(async () => result);
};

test('chat tool turn is mirrored to the owner’s blackboard without tool data', async () => {
  const { c, relay, sent } = chatExecution('open calculator and add 2 and 3', alice.token);
  await toolStep(c, 'call-1', 'app', 'open', {
    success: true,
    data: { window: 'TOP-SECRET-WINDOW' },
  });
  c.advance();
  await toolStep(c, 'call-2', 'uiAutomation', 'invoke', {
    success: false,
    error: { code: 'CONTROL_NOT_FOUND', message: 'x' },
  });
  c.recover();
  await toolStep(c, 'call-3', 'uiAutomation', 'invoke', { success: true, data: {} });
  c.finish({ success: true, summary: 'Calculator shows 5.', recommendation: '' });
  await relay.idle();

  assert.ok(sent.length >= 1);
  assert.doesNotMatch(JSON.stringify(sent), /TOP-SECRET/, 'relay sends no params or tool data');
  const { status, json } = await call('GET', `/api/blackboards/${c.state.sessionId}`, alice.token);
  assert.equal(status, 200);
  const b = json.blackboard;
  assert.equal(b.ownerId, alice.id, 'owner comes from auth');
  assert.deepEqual(
    { ...b.sections.requests[0].data },
    { task: 'open calculator and add 2 and 3', source: 'chat' },
  );
  assert.deepEqual(
    b.sections.trajectories.map((e) => [e.data.tool, e.data.action, e.data.success, e.data.code]),
    [
      ['app', 'open', true, null],
      ['uiAutomation', 'invoke', false, 'CONTROL_NOT_FOUND'],
      ['uiAutomation', 'invoke', true, null],
    ],
  );
  assert.equal(b.sections.results[0].data.summary, 'Calculator shows 5.');
  assert.equal(b.status.phase, 'done');
  assert.equal(b.status.verification, 'verified');
  assert.equal(b.status.retryCount, 1);
  assert.doesNotMatch(JSON.stringify(b), /TOP-SECRET/);
});

test('plain chat (no tool call) writes no blackboard', async () => {
  const { c, relay, sent } = chatExecution('what is the capital of France', alice.token);
  c.plan([]);
  c.finish({ success: true, summary: 'Chat turn completed.', recommendation: '' });
  await relay.idle();
  assert.equal(sent.length, 0);
  assert.equal(
    (await call('GET', `/api/blackboards/${c.state.sessionId}`, alice.token)).status,
    404,
  );
});

test('approval wait is visible on the board', async () => {
  const { c, relay } = chatExecution('delete old logs', alice.token);
  await toolStep(c, 'call-9', 'file', 'deleteFile', {
    needsConfirmation: true,
    confirmationId: 'conf-1',
  });
  await relay.idle();
  const b = (await call('GET', `/api/blackboards/${c.state.sessionId}`, alice.token)).json
    .blackboard;
  assert.equal(b.status.phase, 'waiting_confirmation');
  assert.equal(b.status.approval, 'pending');
  assert.equal(b.sections.trajectories[0].data.needsConfirmation, true);
});

test('another user can neither read nor overwrite a board; owner in the body is ignored', async () => {
  const { c, relay } = chatExecution('open notepad', alice.token);
  await toolStep(c, 'call-1', 'app', 'open', { success: true });
  await relay.idle();
  const id = c.state.sessionId;
  const before = (await call('GET', `/api/blackboards/${id}`, alice.token)).json.blackboard;
  assert.equal((await call('GET', `/api/blackboards/${id}`, bob.token)).status, 404);
  const forged = {
    state: {
      task: 'x',
      phase: 'done',
      currentStepIndex: 0,
      retryCount: 0,
      stepCount: 1,
      revision: 9,
      verdict: { success: true },
      plan: [],
      ownerId: bob.id,
    },
    events: [{ type: 'final', payload: { success: true, phase: 'done', summary: 'pwned' } }],
  };
  assert.equal(
    (await call('POST', `/api/blackboards/${id}/events`, bob.token, forged)).status,
    404,
  );
  const after = (await call('GET', `/api/blackboards/${id}`, alice.token)).json.blackboard;
  assert.equal(after.seq, before.seq, 'unchanged');
  // A body-supplied ownerId on a new session is ignored: the board belongs to the caller.
  const fresh = crypto.randomUUID();
  assert.equal(
    (await call('POST', `/api/blackboards/${fresh}/events`, bob.token, forged)).status,
    200,
  );
  assert.equal(
    (await call('GET', `/api/blackboards/${fresh}`, bob.token)).json.blackboard.ownerId,
    bob.id,
  );
  assert.equal((await call('GET', `/api/blackboards/${fresh}`, alice.token)).status, 404);
});

test('relay input is validated strictly', async () => {
  const id = crypto.randomUUID();
  const good = {
    task: 't',
    phase: 'act',
    currentStepIndex: 0,
    retryCount: 0,
    stepCount: 1,
    revision: 1,
    verdict: null,
    plan: [{ status: 'running' }],
  };
  const post = (body, sid = id) =>
    call('POST', `/api/blackboards/${sid}/events`, alice.token, body);
  assert.equal((await post({ state: { ...good, phase: 'hacked' } })).status, 400);
  assert.equal((await post({ state: { ...good, plan: [{ status: 'owned' }] } })).status, 400);
  assert.equal((await post({ state: { ...good, revision: -1 } })).status, 400);
  assert.equal(
    (await post({ state: good, events: [{ type: 'router_decision', payload: {} }] })).status,
    400,
  );
  assert.equal(
    (await post({ state: good, events: Array(51).fill({ type: 'final', payload: {} }) })).status,
    400,
  );
  assert.equal((await post({ state: good }, '..%2F..%2Fetc')).status, 400);
  assert.equal(
    (await call('POST', `/api/blackboards/${id}/events`, 'not-a-token', { state: good })).status,
    401,
  );
  const ok = await post({
    state: good,
    events: [
      {
        type: 'step_result',
        request: { tool: 'app; rm -rf', action: 'open' },
        payload: { success: true, error: { code: '<script>' } },
      },
    ],
  });
  assert.equal(ok.status, 200);
  const t = (await call('GET', `/api/blackboards/${id}`, alice.token)).json.blackboard.sections
    .trajectories[0].data;
  assert.deepEqual(
    [t.tool, t.action, t.code],
    ['', 'open', null],
    'invalid names dropped, not stored',
  );
});

test('relay is fail-open: a backend that stays down never affects the chat execution', async () => {
  const errors = [];
  const waits = [];
  let calls = 0;
  const relay = createBlackboardRelay({
    send: async () => {
      calls++;
      throw new Error('backend down'); // no HTTP status: network failure, retried
    },
    onError: (e) => errors.push(e.message),
    sleep: async (ms) => waits.push(ms),
  });
  let c = null;
  c = new ExecutionController('open paint', {
    mode: 'chat',
    save: () => {},
    onEvent: (e) => relay.observe(e, c.state),
  });
  await toolStep(c, 'call-1', 'app', 'open', { success: true });
  await relay.idle();
  c.finish({ success: true, summary: 'ok', recommendation: '' });
  await relay.idle();
  assert.equal(c.state.phase, 'done');
  assert.deepEqual(waits, [500, 1000, 2000, 4000, 8000], 'exponential backoff before giving up');
  assert.equal(calls, 6);
  assert.deepEqual(errors, ['backend down'], 'reported once, then disabled');
  assert.equal(relay.active, false);
});

/** Chat execution whose relay talks to the real route but can be told to fail the next N sends. */
function flakyChat(task, token, { failNext = 0, status, loseReplies = 0 } = {}) {
  const sent = [];
  const errors = [];
  let fail = failNext;
  let lose = loseReplies;
  const relay = createBlackboardRelay({
    send: async (body) => {
      sent.push(body);
      if (fail > 0) {
        fail--;
        throw Object.assign(new Error('flaky'), status ? { status } : {}); // e.g. backend restarting
      }
      const r = await call('POST', `/api/blackboards/${body.sessionId}/events`, token, body);
      if (r.status !== 200) throw Object.assign(new Error(r.json.error), { status: r.status });
      if (lose > 0) {
        lose--;
        throw new Error('reply lost'); // the backend applied it, the renderer never heard back
      }
    },
    onError: (e) => errors.push(e.message),
    sleep: async () => {},
  });
  let c = null;
  c = new ExecutionController(task, {
    mode: 'chat',
    save: () => {},
    onEvent: (e) => relay.observe(e, c.state),
  });
  return { c, relay, sent, errors };
}

test('relay survives a backend restart: transient failures are retried and nothing is lost', async () => {
  const { c, relay, errors } = flakyChat('open wordpad', alice.token, { failNext: 2 });
  await toolStep(c, 'call-1', 'app', 'open', { success: true });
  await relay.idle();
  await toolStep(c, 'call-2', 'desktop', 'type', { success: true });
  c.finish({ success: true, summary: 'Typed.', recommendation: '' });
  await relay.idle();
  assert.deepEqual(errors, []);
  const b = (await call('GET', `/api/blackboards/${c.state.sessionId}`, alice.token)).json
    .blackboard;
  assert.deepEqual(
    b.sections.trajectories.map((e) => e.data.action),
    ['open', 'type'],
  );
  assert.equal(b.status.phase, 'done');
  assert.equal(b.sections.results.length, 1);
});

test('relay resend after a lost reply is applied once, not twice', async () => {
  const { c, relay, sent } = flakyChat('open paint', alice.token, { loseReplies: 1 });
  await toolStep(c, 'call-1', 'app', 'open', { success: true });
  await relay.idle();
  c.finish({ success: true, summary: 'ok', recommendation: '' });
  await relay.idle();
  assert.ok(sent.length >= 3, 'the first batch was sent again');
  const b = (await call('GET', `/api/blackboards/${c.state.sessionId}`, alice.token)).json
    .blackboard;
  assert.equal(b.sections.trajectories.length, 1, 'no duplicate step');
  assert.equal(b.sections.results.length, 1);
});

test('relay stops at once on a rejected request (no pointless retries)', async () => {
  const { c, relay, sent, errors } = flakyChat('open paint', alice.token, {
    failNext: 1,
    status: 400,
  });
  await toolStep(c, 'call-1', 'app', 'open', { success: true });
  await relay.idle();
  assert.equal(sent.length, 1);
  assert.deepEqual(errors, ['flaky']);
  assert.equal(relay.active, false);
});
