/**
 * Shapes shared by every stage of the hybrid router, and strict validation of anything a model produced.
 *
 * A model's JSON is untrusted input: it is validated field by field, unknown intents are rejected, strings are
 * bounded, and nothing it returns is ever executed. `steps` only describe what the person asked for; the existing
 * Agent Orchestrator plans and runs any action through its own permission checks.
 */
import { intentRegistry } from './intentRegistry.js';

export const ROUTING_SOURCES = Object.freeze({
  HEURISTIC: 'heuristic',
  SVM: 'svm',
  HEURISTIC_SVM: 'heuristic+svm',
  QWEN: 'qwen',
  MULTI_INTENT: 'multi-intent',
  SAFE_DEFAULT: 'safe-default',
  INVALID_INPUT: 'invalid-input',
});

export const MAX_QUERY_LENGTH = 4000;
const MAX_STEPS = 8;
const MAX_ENTITY_KEYS = 12;
const MAX_STRING = 200;

const isPlainObject = (value) =>
  !!value &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.getPrototypeOf(value) === Object.prototype;

const cleanString = (value, max = MAX_STRING) =>
  typeof value === 'string'
    ? value
        .replace(/[\u0000-\u001f\u007f]/g, ' ')
        .trim()
        .slice(0, max)
    : typeof value === 'number' && Number.isFinite(value)
      ? String(value)
      : null;

function cleanEntities(entities) {
  if (!isPlainObject(entities)) return {};
  const out = {};
  for (const [key, value] of Object.entries(entities).slice(0, MAX_ENTITY_KEYS)) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(key)) continue;
    if (Array.isArray(value)) {
      const items = value
        .map((item) => cleanString(item))
        .filter(Boolean)
        .slice(0, 10);
      if (items.length) out[key] = items;
    } else {
      const text = cleanString(value);
      if (text) out[key] = text;
    }
  }
  return out;
}

function cleanSubIntent(intent, subIntent, registry) {
  const sub = typeof subIntent === 'string' ? subIntent.trim().toUpperCase() : '';
  return sub && registry.isSubIntent(intent, sub) ? sub : null;
}

/**
 * Validate the fallback model's routing JSON.
 * @returns {{ok:true, value:object} | {ok:false, error:string}}
 */
export function validateModelRouting(raw, registry = intentRegistry()) {
  if (!isPlainObject(raw)) return { ok: false, error: 'not a JSON object' };
  const intent = typeof raw.intent === 'string' ? raw.intent.trim().toUpperCase() : '';
  if (!registry.isEnabled(intent))
    return { ok: false, error: `unknown intent "${String(raw.intent).slice(0, 40)}"` };
  const confidence = Number(raw.confidence);
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1)
    return { ok: false, error: 'confidence must be a number between 0 and 1' };
  const steps = [];
  if (raw.steps !== undefined && !Array.isArray(raw.steps))
    return { ok: false, error: 'steps must be an array' };
  for (const step of (raw.steps || []).slice(0, MAX_STEPS)) {
    if (!isPlainObject(step)) return { ok: false, error: 'each step must be an object' };
    const stepIntent = typeof step.intent === 'string' ? step.intent.trim().toUpperCase() : '';
    if (!registry.isEnabled(stepIntent))
      return { ok: false, error: `unknown step intent "${String(step.intent).slice(0, 40)}"` };
    steps.push({
      intent: stepIntent,
      subIntent: cleanSubIntent(stepIntent, step.subIntent, registry),
      description: cleanString(step.description) || '',
      entities: cleanEntities(step.entities),
    });
  }
  return {
    ok: true,
    value: {
      intent,
      subIntent: cleanSubIntent(intent, raw.subIntent, registry),
      confidence,
      entities: cleanEntities(raw.entities),
      requiresPlanning: raw.requiresPlanning === true || steps.length > 1,
      steps,
    },
  };
}

/**
 * Input validation for the router itself. A very long message (a pasted log or source file) is classified on its
 * first MAX_QUERY_LENGTH characters; the full message still reaches the agent unchanged.
 * @returns {{ok:true, text:string, truncated:boolean} | {ok:false, error:string}}
 */
export function validateQuery(message) {
  if (typeof message !== 'string') return { ok: false, error: 'message must be a string' };
  if (!message.trim()) return { ok: false, error: 'message is empty' };
  const truncated = message.length > MAX_QUERY_LENGTH;
  return { ok: true, text: truncated ? message.slice(0, MAX_QUERY_LENGTH) : message, truncated };
}
