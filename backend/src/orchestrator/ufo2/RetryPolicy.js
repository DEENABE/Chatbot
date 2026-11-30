/**
 * Retry with exponential backoff + jitter, error classification, and an in-process duplicate-action guard.
 *
 * AgentState.js already owns the retry *budget* (retryCount / maxRetries) and durable idempotency keys.
 * This module adds what it lacks: *when* to retry (transient vs permanent), *how long* to wait, and a
 * guard that refuses to start the same idempotency key twice while it is in flight or already done.
 * Pure apart from the injectable sleep / clock.
 */

const TRANSIENT = new Set([
  'TIMEOUT',
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'EPIPE',
  'BUSY',
  'WINDOW_NOT_READY',
  'APP_NOT_READY',
  'OLLAMA_UNAVAILABLE',
  'MODEL_LOADING',
  'RATE_LIMITED',
]);
const NEEDS_USER = new Set([
  'CONFIRMATION_REQUIRED',
  'APPROVAL_REQUIRED',
  'APP_CHOICE_REQUIRED',
  'COMMAND_APPROVAL_REQUIRED',
  'ELEVATION_REQUIRED',
]);

export function classifyError(error) {
  const code = String(error?.code || error?.error?.code || '').toUpperCase();
  if (code === 'ABORT_ERR' || code === 'CANCELLED' || error?.name === 'AbortError')
    return 'cancelled';
  if (NEEDS_USER.has(code)) return 'needs_user';
  if (TRANSIENT.has(code) || error?.transient === true) return 'transient';
  return 'permanent';
}

export function createRetryPolicy({
  maxRetries = 2,
  baseMs = 500,
  maxMs = 8000,
  factor = 2,
  jitter = 0.2,
  random = Math.random,
} = {}) {
  if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 10)
    throw new Error('Invalid maxRetries');
  const delayFor = (attempt) => {
    const raw = Math.min(maxMs, baseMs * factor ** Math.max(0, attempt));
    const spread = raw * jitter;
    return Math.max(0, Math.round(raw - spread + random() * 2 * spread));
  };
  /**
   * A state-changing (non-idempotent) action is retried only when the error says it did not execute.
   */
  const shouldRetry = (error, attempt, { idempotent = false } = {}) => {
    if (attempt >= maxRetries) return false;
    if (classifyError(error) !== 'transient') return false;
    return idempotent || error?.notExecuted === true;
  };
  return { maxRetries, delayFor, shouldRetry };
}

const defaultSleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(Object.assign(new Error('aborted'), { code: 'CANCELLED' }));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        reject(Object.assign(new Error('aborted'), { code: 'CANCELLED' }));
      },
      { once: true },
    );
  });

/** Run fn with retries. Returns {value, attempts} or throws the last error (with .attempts). */
export async function withRetry(
  fn,
  { policy = createRetryPolicy(), idempotent = false, signal, sleep = defaultSleep, onRetry } = {},
) {
  for (let attempt = 0; ; attempt++) {
    try {
      return { value: await fn(attempt), attempts: attempt + 1 };
    } catch (error) {
      if (!policy.shouldRetry(error, attempt, { idempotent })) {
        error.attempts = attempt + 1;
        error.retryClass = classifyError(error);
        throw error;
      }
      const delay = policy.delayFor(attempt);
      onRetry?.({ attempt: attempt + 1, delay, code: error.code });
      await sleep(delay, signal);
    }
  }
}

/** Refuses to start the same idempotency key twice; remembers completed results for ttlMs. */
export function createDuplicateGuard({
  ttlMs = 10 * 60 * 1000,
  maxEntries = 1000,
  now = Date.now,
} = {}) {
  const entries = new Map();
  const sweep = () => {
    const t = now();
    for (const [k, v] of entries) if (v.state === 'done' && t - v.at > ttlMs) entries.delete(k);
    while (entries.size > maxEntries) entries.delete(entries.keys().next().value);
  };
  return {
    claim(key) {
      if (typeof key !== 'string' || !key) throw new Error('Idempotency key required');
      sweep();
      const existing = entries.get(key);
      if (existing) return { claimed: false, state: existing.state, result: existing.result };
      entries.set(key, { state: 'running', at: now() });
      return { claimed: true };
    },
    complete(key, result) {
      entries.set(key, { state: 'done', at: now(), result });
    },
    release(key) {
      if (entries.get(key)?.state === 'running') entries.delete(key);
    },
    get size() {
      return entries.size;
    },
  };
}
