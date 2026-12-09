/**
 * @module orchestration/modelClient
 * @description Every model call the orchestrator makes goes through here:
 *   scheduler admission → timeout → call (existing ollamaService.streamChat) → hidden-reasoning stripping →
 *   validation (non-empty / JSON) → retry (transient errors, backoff) → fallback to the next compatible model.
 * It also enforces the workflow step budget (MAX_WORKFLOW_STEPS), feeds model health (circuit breaker in
 * intelligence/modelRoles.js) and reports per-call telemetry (duration, load time, tokens, retries, fallbacks).
 */
import { createHash } from 'node:crypto';
import { streamChat } from '../services/ollamaService.js';
import { isModelHealthy, recordModelFailure, recordModelSuccess } from '../intelligence/modelRoles.js';
import { stripThinking } from '../intelligence/answerMerger.js';

export class StepBudgetExceededError extends Error {
  constructor(limit) {
    super(`Workflow step budget (${limit}) reached.`);
    this.code = 'STEP_BUDGET_EXCEEDED';
  }
}

export class ModelCallError extends Error {
  constructor(message, { code = 'MODEL_CALL_FAILED', attempts = [] } = {}) {
    super(message);
    this.code = code;
    this.attempts = attempts;
  }
}

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const t = setTimeout(resolve, ms);
    t.unref?.();
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        reject(signal.reason);
      },
      { once: true },
    );
  });

/** transient → retry same model; timeout/permanent → move to a fallback model; cancelled → stop. */
export function classifyModelError(error, { userSignal } = {}) {
  if (userSignal?.aborted) return 'cancelled';
  const msg = String(error?.message || error || '');
  const code = String(error?.code || '');
  if (error?.name === 'TimeoutError' || code === 'MODEL_STALLED' || /timed?\s*out|did not start answering|stopped producing output/i.test(msg))
    return 'timeout';
  if (code === 'OLLAMA_UNAVAILABLE' || /ECONNREFUSED|ECONNRESET|socket hang up|fetch failed|network|Ollama (?:5\d\d|returned incomplete)|stream ended before completion|busy|503|502|500/i.test(msg))
    return 'transient';
  return 'permanent';
}

/** First balanced JSON object in a model reply (after removing hidden reasoning and code fences). */
export function extractJson(text) {
  const clean = stripThinking(String(text || ''))
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```\s*$/i, '')
    .trim();
  try {
    return JSON.parse(clean);
  } catch {
    /* fall through */
  }
  const start = clean.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < clean.length; i++) {
    const ch = clean[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(clean.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

const hashMessages = (model, messages, extra) =>
  createHash('sha1')
    .update(JSON.stringify([model, messages, extra]))
    .digest('hex');

/**
 * @param {object} deps
 * @param {Function} [deps.chat] streamChat-compatible function
 * @param {import('./scheduler.js').ResourceScheduler} deps.scheduler
 * @param {object} deps.registry capability registry (for thinking capability lookup)
 * @param {object} deps.cfg orchestration config
 * @param {AbortSignal} [deps.userSignal] request cancellation
 * @param {AbortSignal} [deps.workflowSignal] user signal + workflow deadline (workers stop at the deadline)
 * @param {object} [deps.baseOptions] Ollama options of the routed request (num_ctx, sampling)
 * @param {string} [deps.keepAlive]
 * @param {(record:object)=>void} [deps.onCall] telemetry hook
 */
export function createModelClient({
  chat = streamChat,
  scheduler,
  registry,
  cfg,
  userSignal,
  workflowSignal,
  baseOptions = {},
  keepAlive,
  keepAliveFor = null,
  timeoutFor = null,
  onCall = () => {},
  sleepFn = sleep,
}) {
  let steps = 0;
  const reservedForSynthesis = 1;
  const entry = (id) => (registry?.models || []).find((m) => m.id === id) || null;
  const supportsThinking = (id) => {
    const e = entry(id);
    return e ? e.thinking === true : false;
  };

  async function callOnce({ model, messages, numPredict, think, timeoutMs, signal, onToken }) {
    const timeout = AbortSignal.timeout(timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const started = Date.now();
    const useThink = supportsThinking(model) ? { think: Boolean(think) } : {};
    const headroom = think && supportsThinking(model) ? cfg.tokens.thinkingHeadroom : entry(model)?.thinksInline ? cfg.tokens.thinkingHeadroom : 0;
    const res = await chat({
      model,
      messages,
      keepAlive: typeof keepAliveFor === 'function' ? keepAliveFor(model) ?? keepAlive : keepAlive,
      options: { ...baseOptions, num_predict: numPredict + headroom },
      ...useThink,
      signal: combined,
      onToken: onToken || (() => {}),
      firstOutputTimeoutMs: timeoutMs,
      idleTimeoutMs: Math.min(timeoutMs, 120_000),
    });
    const text = stripThinking(res?.text || '');
    if (!text.trim()) throw Object.assign(new Error('empty answer'), { code: 'EMPTY_ANSWER' });
    return { text, ms: Date.now() - started, metrics: res?.metrics || {} };
  }

  /**
   * One logical model call with retry + fallback.
   * @returns {Promise<{ok:boolean, model:string|null, text:string, ms:number, attempts:object[], fallbackUsed:boolean, json?:object, error?:string}>}
   */
  async function generate({
    label = 'task',
    role = null,
    model,
    fallbacks = [],
    messages,
    numPredict = cfg.tokens.worker,
    think = false,
    timeoutMs = null,
    json = false,
    validate = null,
    onToken = null,
    synthesis = false,
    signal = synthesis ? userSignal : workflowSignal || userSignal,
  }) {
    const limit = cfg.maxWorkflowSteps;
    if (!synthesis && steps >= limit - reservedForSynthesis) throw new StepBudgetExceededError(limit);
    if (synthesis && steps >= limit + reservedForSynthesis) throw new StepBudgetExceededError(limit);
    steps++;
    const candidates = [...new Set([model, ...fallbacks].filter(Boolean))].filter(
      (id, i) => i === 0 || isModelHealthy(id),
    );
    const attempts = [];
    let streamed = false;
    for (const [candidateIndex, candidate] of candidates.entries()) {
      if (!isModelHealthy(candidate) && candidateIndex < candidates.length - 1) {
        attempts.push({ model: candidate, ok: false, error: 'circuit-open' });
        continue;
      }
      for (let attempt = 0; attempt <= cfg.maxRetry; attempt++) {
        if (signal?.aborted) throw signal.reason ?? new Error('cancelled');
        const started = Date.now();
        try {
          const wrappedToken = onToken
            ? (t) => {
                streamed = true;
                onToken(t);
              }
            : null;
          const key = onToken ? null : hashMessages(candidate, messages, [numPredict, think, json]);
          const callTimeout = timeoutMs ?? (typeof timeoutFor === 'function' ? timeoutFor(candidate) : null) ?? cfg.timeouts.taskMs;
          const result = await scheduler.run(
            candidate,
            () => callOnce({ model: candidate, messages, numPredict, think, timeoutMs: callTimeout, signal, onToken: wrappedToken }),
            { signal, dedupeKey: key },
          );
          let parsed;
          if (json) {
            parsed = extractJson(result.text);
            if (!parsed || (validate && !validate(parsed))) {
              throw Object.assign(new Error('invalid JSON'), { code: 'INVALID_JSON', raw: result.text.slice(0, 200) });
            }
          }
          recordModelSuccess(candidate, result.ms);
          const record = {
            label,
            role,
            model: candidate,
            ok: true,
            ms: result.ms,
            attempt,
            fallbackFrom: candidateIndex > 0 ? candidates[0] : null,
            loadMs: result.metrics.load_duration ? Math.round(result.metrics.load_duration / 1e6) : null,
            promptTokens: result.metrics.prompt_eval_count ?? null,
            outputTokens: result.metrics.eval_count ?? null,
          };
          attempts.push({ model: candidate, ok: true, ms: result.ms, attempt });
          onCall(record);
          return {
            ok: true,
            model: candidate,
            text: result.text,
            json: parsed,
            ms: result.ms,
            attempts,
            fallbackUsed: candidateIndex > 0,
            metrics: record,
          };
        } catch (error) {
          const kind = error?.code === 'INVALID_JSON' ? 'invalid-json' : classifyModelError(error, { userSignal: signal });
          attempts.push({ model: candidate, ok: false, attempt, error: String(error?.message || error).slice(0, 160), kind });
          onCall({ label, role, model: candidate, ok: false, ms: Date.now() - started, attempt, error: kind });
          if (kind === 'cancelled') throw signal?.reason ?? error;
          // Part of a streamed answer is on screen: a retry would duplicate it.
          if (streamed) throw error;
          if (kind !== 'invalid-json') recordModelFailure(candidate, error);
          if (kind === 'transient' && attempt < cfg.maxRetry) {
            await sleepFn(400 * 2 ** attempt, signal);
            continue;
          }
          if (kind === 'invalid-json' && attempt < Math.min(1, cfg.maxRetry)) {
            // One repair attempt on the same model with an explicit reminder.
            messages = [
              ...messages,
              { role: 'user', content: 'Your previous reply was not valid JSON for the requested schema. Reply with the JSON object only.' },
            ];
            continue;
          }
          break; // timeout / permanent / retries exhausted → next candidate
        }
      }
    }
    const last = attempts[attempts.length - 1];
    return {
      ok: false,
      model: null,
      text: '',
      ms: 0,
      attempts,
      fallbackUsed: candidates.length > 1,
      error: last?.error || 'no model available',
    };
  }

  return {
    generate,
    steps: () => steps,
    remainingSteps: () => Math.max(0, cfg.maxWorkflowSteps - steps),
  };
}
