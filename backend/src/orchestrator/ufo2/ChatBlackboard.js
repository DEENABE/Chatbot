/**
 * Chat-mode blackboard bridge (portable, no I/O — imported by both the renderer and the backend).
 *
 * Chat desktop tasks run in the renderer (frontend/src/services/chatExecution.js) on the same
 * ExecutionController/AgentState as the orchestrator, but never reach the backend's runOrchestrator.
 * The renderer side (`createBlackboardRelay`) turns controller events into small, data-free records
 * and sends them in batches; the backend side (`stateFromDigest`, `sanitizeRelayEvents`) treats them
 * as untrusted input, validates them strictly and applies them with SessionBlackboard under the
 * authenticated user's id.
 */
import { TRANSITIONS } from '../AgentState.js';

export const MAX_RELAY_EVENTS = 50;
export const MAX_DIGEST_STEPS = 60;
const STEP_STATUS = [
  'pending',
  'running',
  'done',
  'failed',
  'confirmation_required',
  'app_choice_required',
];
const TERMINAL = ['done', 'error', 'cancelled'];
const NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,59}$/;
const SESSION = /^[A-Za-z0-9-]{8,100}$/;
const fail = (message) =>
  Object.assign(new Error(message), { status: 400, code: 'INVALID_BLACKBOARD_RELAY' });
const plainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const int = (v, max = 100000) => (Number.isInteger(v) && v >= 0 && v <= max ? v : null);
const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');

export const validSessionId = (id) => typeof id === 'string' && SESSION.test(id);

/** Renderer: the status fields of an AgentState, without params, observations or tool data. */
export function blackboardDigest(state) {
  return {
    task: str(state.task, 1500),
    phase: state.phase,
    currentStepIndex: state.currentStepIndex ?? 0,
    retryCount: state.retryCount ?? 0,
    stepCount: state.stepCount ?? 0,
    revision: state.revision ?? 0,
    verdict: state.verdict ? { success: state.verdict.success === true } : null,
    plan: (state.plan || []).slice(-MAX_DIGEST_STEPS).map((s) => ({
      status: s.status,
      confirmed: !!s.confirmationId,
    })),
  };
}

/** Backend: rebuild the minimal AgentState shape `syncFromAgentState` reads. Owner comes from auth, never the body. */
export function stateFromDigest(digest, { ownerId, sessionId }) {
  if (!validSessionId(sessionId)) throw fail('Invalid session id');
  if (!plainObject(digest)) throw fail('Missing state');
  if (!Object.hasOwn(TRANSITIONS, digest.phase)) throw fail('Invalid phase');
  if (!Array.isArray(digest.plan) || digest.plan.length > MAX_DIGEST_STEPS)
    throw fail('Invalid plan');
  const plan = digest.plan.map((s) => {
    if (!plainObject(s) || !STEP_STATUS.includes(s.status)) throw fail('Invalid step');
    return { status: s.status, ...(s.confirmed === true ? { confirmationId: 'confirmed' } : {}) };
  });
  const numbers = ['currentStepIndex', 'retryCount', 'stepCount', 'revision'].map((k) => [
    k,
    int(digest[k]),
  ]);
  if (numbers.some(([, v]) => v === null)) throw fail('Invalid counters');
  return {
    sessionId,
    ownerId,
    mode: 'chat',
    task: str(digest.task, 1500),
    phase: digest.phase,
    plan,
    attempts: [],
    verdict: plainObject(digest.verdict) ? { success: digest.verdict.success === true } : null,
    ...Object.fromEntries(numbers),
  };
}

/** Backend: only step_result and final, only metadata fields, bounded. */
export function sanitizeRelayEvents(events) {
  if (!Array.isArray(events) || events.length > MAX_RELAY_EVENTS) throw fail('Invalid events');
  return events.map((e) => {
    if (!plainObject(e) || !plainObject(e.payload)) throw fail('Invalid event');
    const p = e.payload;
    const seq = int(e.seq, 1000000);
    const name = (v) => (typeof v === 'string' && NAME.test(v) ? v : '');
    if (e.type === 'step_result') {
      const r = plainObject(e.request) ? e.request : {};
      return {
        type: 'step_result',
        seq,
        request: { tool: name(r.tool), action: name(r.action) },
        payload: {
          stepIndex: int(p.stepIndex, 1000),
          success: p.success === true,
          needsConfirmation: p.needsConfirmation === true,
          error: name(p.error?.code) ? { code: p.error.code } : null,
        },
      };
    }
    if (e.type === 'final')
      return {
        type: 'final',
        seq,
        payload: {
          success: p.success === true,
          phase: TERMINAL.includes(p.phase) ? p.phase : 'error',
          stopped: str(p.stopped, 60),
          summary: str(p.summary, 500),
          stepCount: int(p.stepCount),
          retryCount: int(p.retryCount),
        },
      };
    throw fail('Unsupported event type');
  });
}

/** Network failures, 5xx and 429 are worth retrying (e.g. the dev backend restarting); other 4xx are not. */
export const transientRelayError = (error) => {
  const status = error?.status ?? error?.response?.status;
  return status === undefined || status === null || status >= 500 || status === 429;
};
export const RELAY_RETRY_DELAYS_MS = Object.freeze([500, 1000, 2000, 4000, 8000]);

/**
 * Renderer: watches one ExecutionController. Dormant for plain chat; starts at the first tool call
 * (phase `act`) or when restored with earlier attempts. Fail-open: a transient failure (backend restarting, network)
 * is retried with backoff keeping the queued events in order; a rejected request or exhausted retries disable it.
 * Events carry a sequence number so a resend after a lost reply is never applied twice.
 * @param {{send:(body:{sessionId:string,state:object,events:object[]})=>Promise<any>, onError?:Function,
 *   sleep?:(ms:number)=>Promise<void>, retryDelays?:number[]}} input
 */
export function createBlackboardRelay({
  send,
  onError = () => {},
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  retryDelays = RELAY_RETRY_DELAYS_MS,
}) {
  let active = false;
  let disabled = false;
  let reportedAttempts = 0;
  let finalQueued = false;
  let latest = null;
  let dirty = false;
  let queue = [];
  let flushing = null;

  const flush = async () => {
    let failures = 0;
    while (!disabled && (queue.length || dirty)) {
      const events = queue.slice(0, MAX_RELAY_EVENTS);
      dirty = false;
      try {
        await send({ sessionId: latest.sessionId, state: blackboardDigest(latest), events });
        queue.splice(0, events.length);
        failures = 0;
      } catch (error) {
        dirty = true; // the latest status still has to reach the backend
        if (transientRelayError(error) && failures < retryDelays.length) {
          await sleep(retryDelays[failures++]);
          continue;
        }
        disabled = true;
        queue = [];
        onError(error);
      }
    }
    flushing = null;
  };

  const observe = (event, state) => {
    if (disabled || event?.type !== 'state_transition' || !state) return;
    if (!active) {
      if (state.phase !== 'act' && !(state.attempts?.length > 0)) return;
      active = true;
      reportedAttempts = state.phase === 'act' ? state.attempts.length - 1 : state.attempts.length;
    }
    latest = state;
    dirty = true;
    const attempts = state.attempts || [];
    const step = state.plan?.[state.currentStepIndex];
    if (state.phase === 'decide' && attempts.length > reportedAttempts && step?.observation) {
      reportedAttempts = attempts.length;
      const o = step.observation;
      queue.push({
        type: 'step_result',
        // Derived from the session, not this relay, so a relay for a restored execution numbers events the same way.
        seq: attempts.length * 2,
        request: { tool: attempts.at(-1).request?.tool, action: attempts.at(-1).request?.action },
        payload: {
          stepIndex: step.index,
          success: o.success === true,
          needsConfirmation: o.needsConfirmation === true,
          error: o.error?.code ? { code: o.error.code } : null,
        },
      });
    }
    if (TERMINAL.includes(state.phase) && !finalQueued) {
      finalQueued = true;
      queue.push({
        type: 'final',
        seq: attempts.length * 2 + 1,
        payload: {
          success: state.phase === 'done',
          phase: state.phase,
          stopped: state.reason || state.phase,
          summary: state.verdict?.summary || '',
          stepCount: state.stepCount,
          retryCount: state.retryCount,
        },
      });
    }
    if (!flushing) flushing = Promise.resolve().then(flush);
  };

  return {
    observe,
    /** Resolves when everything observed so far has been sent (tests / shutdown). */
    idle: () => flushing || Promise.resolve(),
    get active() {
      return active && !disabled;
    },
  };
}
