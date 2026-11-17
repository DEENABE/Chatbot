/**
 * Hybrid intent router configuration. Everything is overridable by environment variables (read on each call, so
 * tests and the admin status endpoint see the live value).
 *
 *   INTENT_ROUTER_MODE              legacy | shadow | hybrid
 *        legacy  - only the existing rules router (services/intentRouter.js) runs.
 *        shadow  - the hybrid router also runs (heuristics + SVM only, never the model fallback) and its decision is
 *                  logged next to the legacy decision for comparison; routing behaviour is unchanged.
 *        hybrid  - the hybrid decision refines routing of tool-free turns (see services/chatIntegration.js).
 *   INTENT_ROUTER_QWEN_FALLBACK     on | off            model fallback for uncertain queries (hybrid mode only)
 *   INTENT_ROUTER_QWEN_TIMEOUT_MS   default 6000        per attempt
 *   INTENT_ROUTER_QWEN_RETRIES      default 1           extra attempts after malformed/invalid JSON only
 *   INTENT_ROUTER_QWEN_MIN_CONFIDENCE default 0.6       below this the model's answer is not used
 *   INTENT_ROUTER_QWEN_MAX_CONCURRENT default 1         bounded concurrency for fallback calls
 *   INTENT_ROUTER_QWEN_MAX_QUEUE    default 4           beyond this, fallback is skipped (safe default used)
 *   INTENT_ROUTER_QWEN_MODEL        optional            pin a model; otherwise the model the user configured for
 *                                                       general chat is used (existing model router)
 *   INTENT_ROUTER_LOG               on | off            store routing decisions in SQLite for feedback/retraining
 *   INTENT_ROUTER_SVM_HIGH / _MEDIUM / _MIN_MARGIN / _MIN_RAW / _MIN_COVERAGE
 *                                                       override the thresholds stored in the trained model
 */
const env = (name) => process.env[name];
const number = (name, fallback, { min = -Infinity, max = Infinity } = {}) => {
  const value = Number(env(name));
  return env(name) !== undefined && env(name) !== '' && Number.isFinite(value)
    ? Math.min(max, Math.max(min, value))
    : fallback;
};
const flag = (name, fallback) => {
  const value = String(env(name) ?? '')
    .trim()
    .toLowerCase();
  if (['1', 'on', 'true', 'yes'].includes(value)) return true;
  if (['0', 'off', 'false', 'no'].includes(value)) return false;
  return fallback;
};

export const ROUTER_MODES = Object.freeze(['legacy', 'shadow', 'hybrid']);
export const DEFAULT_ROUTER_MODE = 'hybrid';

export function routerMode() {
  const value = String(env('INTENT_ROUTER_MODE') ?? '')
    .trim()
    .toLowerCase();
  return ROUTER_MODES.includes(value) ? value : DEFAULT_ROUTER_MODE;
}

export function routerConfig() {
  return {
    mode: routerMode(),
    qwen: {
      enabled: flag('INTENT_ROUTER_QWEN_FALLBACK', true),
      timeoutMs: number('INTENT_ROUTER_QWEN_TIMEOUT_MS', 6000, { min: 500, max: 60000 }),
      retries: number('INTENT_ROUTER_QWEN_RETRIES', 1, { min: 0, max: 3 }),
      minConfidence: number('INTENT_ROUTER_QWEN_MIN_CONFIDENCE', 0.6, { min: 0, max: 1 }),
      maxConcurrent: number('INTENT_ROUTER_QWEN_MAX_CONCURRENT', 1, { min: 1, max: 8 }),
      maxQueue: number('INTENT_ROUTER_QWEN_MAX_QUEUE', 4, { min: 0, max: 64 }),
      model: env('INTENT_ROUTER_QWEN_MODEL') || null,
      circuitBreakMs: 30000,
    },
    log: flag('INTENT_ROUTER_LOG', true),
    thresholdOverrides: {
      high: number('INTENT_ROUTER_SVM_HIGH', undefined, { min: 0, max: 1 }),
      medium: number('INTENT_ROUTER_SVM_MEDIUM', undefined, { min: 0, max: 1 }),
      minMargin: number('INTENT_ROUTER_SVM_MIN_MARGIN', undefined, { min: 0, max: 1 }),
      minRawMax: number('INTENT_ROUTER_SVM_MIN_RAW', undefined, { min: 0, max: 1 }),
      minCoverage: number('INTENT_ROUTER_SVM_MIN_COVERAGE', undefined, { min: 0, max: 1 }),
    },
  };
}

export const FALLBACK_THRESHOLDS = Object.freeze({
  high: 0.9,
  medium: 0.5,
  minMargin: 0.1,
  minRawMax: 0.15,
  minCoverage: 0.34,
});

/** Model thresholds with env overrides applied. */
export function effectiveThresholds(modelThresholds) {
  const overrides = routerConfig().thresholdOverrides;
  const base = { ...FALLBACK_THRESHOLDS, ...(modelThresholds || {}) };
  for (const [key, value] of Object.entries(overrides)) if (value !== undefined) base[key] = value;
  return base;
}
