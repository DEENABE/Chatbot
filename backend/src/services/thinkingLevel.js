/**
 * @module services/thinkingLevel
 * @description Unified 3-tier thinking level ('low' | 'medium' | 'high') shared across
 * every local Ollama model (both native thinking-capable models and standard models).
 *
 * Every level changes real backend execution, not just UI state:
 *   - 'low'    : Fast & direct — disables native <think>, cuts output/context overhead, uses crisper
 *                sampling, injects concise-answer guidance, stays single-model (no multi-model panel/orchestration).
 *   - 'medium' : Balanced — skips native <think> on trivial/simple queries (prevents CPU 100% stalls),
 *                uses bounded moderate thinking headroom on normal/complex turns, balanced budgets & adaptive routing.
 *   - 'high'   : Deep reasoning — engages full native <think> with deep headroom on thinking models (including
 *                substantive simple questions), injects deep step-by-step analytical & verification guidance on
 *                EVERY model (including non-thinking models), expands token/retrieval budgets, strengthens
 *                verification, and enables full multi-model orchestration/synthesis.
 */

export const THINKING_LEVELS = Object.freeze(['low', 'medium', 'high']);
export const DEFAULT_THINKING_LEVEL = 'medium';
export const AUTO_THINKING_KEY = 'auto';

const VALID_SET = new Set(THINKING_LEVELS);
const MODEL_KEY_TAG = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/;

/** Strictly parse an explicit thinking level string; returns null for invalid/non-string values. */
export function parseExplicitThinkingLevel(value) {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  return VALID_SET.has(normalized) ? normalized : null;
}

/**
 * Normalize a thinking level or legacy boolean (`false` -> 'low', `true` -> 'medium')
 * into one of 'low' | 'medium' | 'high'.
 */
export function normalizeThinkingLevel(value, fallback = DEFAULT_THINKING_LEVEL) {
  const explicit = parseExplicitThinkingLevel(value);
  if (explicit) return explicit;
  if (value === false) return 'low';
  if (value === true) return 'medium';
  return VALID_SET.has(fallback) ? fallback : DEFAULT_THINKING_LEVEL;
}

/** Map a thinking level to the backward-compatible boolean (`low` -> false, `medium`/`high` -> true). */
export function thinkingLevelToBoolean(level) {
  return normalizeThinkingLevel(level) !== 'low';
}

/** Sanitize a persisted/incoming per-model thinking level map (`{ [modelId | 'auto']: 'low'|'medium'|'high' }`). */
export function plainModelThinkingLevels(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const result = {};
  for (const [key, raw] of Object.entries(value)) {
    const id = String(key || '').trim();
    if (!id || (id !== AUTO_THINKING_KEY && !MODEL_KEY_TAG.test(id))) continue;
    const level = parseExplicitThinkingLevel(raw);
    if (level) result[id] = level;
  }
  return result;
}

/** Look up a saved thinking level for a model ID, tolerating `:latest` suffix differences. */
export function lookupModelThinkingLevel(map, modelId) {
  if (!map || typeof map !== 'object' || !modelId || typeof modelId !== 'string') return null;
  const direct = parseExplicitThinkingLevel(map[modelId]);
  if (direct) return direct;
  if (modelId.endsWith(':latest')) {
    const bare = parseExplicitThinkingLevel(map[modelId.slice(0, -7)]);
    if (bare) return bare;
  } else {
    const withLatest = parseExplicitThinkingLevel(map[`${modelId}:latest`]);
    if (withLatest) return withLatest;
  }
  return null;
}

/**
 * Resolve the effective thinking level ('low' | 'medium' | 'high') for one chat turn.
 * Precedence:
 *   1. Explicit per-request `requestedLevel` (when valid)
 *   2. Saved per-model level in `preferences.modelThinkingLevels`:
 *      - Pinned model (`!automatic`): per-model entry for `modelId`
 *      - Auto mode (`automatic`): per-model entry for `'auto'` first, then per-model entry for routed `modelId`
 *   3. Global `preferences.thinkingLevel` (or legacy boolean `preferences.thinking`)
 */
export function resolveThinkingLevel({
  preferences = null,
  modelId = '',
  requestedLevel = null,
  automatic = false,
} = {}) {
  const explicit = parseExplicitThinkingLevel(requestedLevel);
  if (explicit) return explicit;

  const perModel = preferences?.modelThinkingLevels;
  if (perModel && typeof perModel === 'object') {
    if (automatic) {
      const autoLevel = parseExplicitThinkingLevel(perModel[AUTO_THINKING_KEY]);
      if (autoLevel) return autoLevel;
      const routedLevel = lookupModelThinkingLevel(perModel, modelId);
      if (routedLevel) return routedLevel;
    } else if (modelId) {
      const modelLevel = lookupModelThinkingLevel(perModel, modelId);
      if (modelLevel) return modelLevel;
    }
  }

  const prefExplicit = parseExplicitThinkingLevel(preferences?.thinkingLevel);
  if (prefExplicit) return prefExplicit;
  if (preferences?.thinking === false) return 'low';
  if (preferences?.thinking === true) return 'medium';
  return DEFAULT_THINKING_LEVEL;
}

/**
 * Resolve Ollama's native `think` payload option and hidden-thinking token headroom
 * for the selected model and thinking level.
 *
 * Non-thinking models (e.g. phi4-mini, qwen2.5-coder:14b, devstral) never receive `think`
 * (Ollama rejects `think` with HTTP 400 on models that do not declare `'thinking'`), and
 * instead receive real response control via prompt depth, token budget, sampling, and verification.
 */
export function resolveEffectiveThink({
  level = DEFAULT_THINKING_LEVEL,
  capabilities = [],
  lookupPrefix = false,
  isTrivialIntent = false,
  isSimpleDirect = false,
  isDeepReasoning = false,
} = {}) {
  const effort = normalizeThinkingLevel(level);
  const supportsThinking = Array.isArray(capabilities) && capabilities.includes('thinking');

  if (!supportsThinking) {
    return {
      effort,
      supportsThinking: false,
      sendThink: undefined,
      effectiveThink: false,
      headroom: 0,
    };
  }

  if (effort === 'low' || lookupPrefix || isTrivialIntent) {
    return {
      effort,
      supportsThinking: true,
      sendThink: false,
      effectiveThink: false,
      headroom: 0,
    };
  }

  if (effort === 'medium') {
    if (isSimpleDirect) {
      return {
        effort,
        supportsThinking: true,
        sendThink: false,
        effectiveThink: false,
        headroom: 0,
      };
    }
    return {
      effort,
      supportsThinking: true,
      sendThink: true,
      effectiveThink: true,
      headroom: isDeepReasoning ? 1024 : 640,
    };
  }

  // effort === 'high': engage full hidden reasoning even on substantive simple questions.
  return {
    effort: 'high',
    supportsThinking: true,
    sendThink: true,
    effectiveThink: true,
    headroom: isDeepReasoning ? 1792 : 1280,
  };
}

/**
 * Reasoning-depth prompt instruction applied across EVERY model (both native thinking
 * models and non-thinking models) so Low / Medium / High visibly change response quality,
 * depth, and latency even on models without Ollama native `<think>` support.
 */
export function thinkingPromptGuidance(
  level,
  { hasTools = false, lookupPrefix = false, supportsThinking = false } = {},
) {
  if (hasTools || lookupPrefix) return '';
  const explicit = parseExplicitThinkingLevel(level);
  if (!explicit || explicit === 'medium') return '';

  if (explicit === 'low') {
    return 'THINKING LEVEL: LOW (Fast). Answer directly and concisely right away. Keep explanations brief and focused on the core answer without lengthy step-by-step breakdowns unless explicitly asked.';
  }

  // explicit === 'high'
  return supportsThinking
    ? 'THINKING LEVEL: HIGH (Deep). Think through the problem thoroughly and systematically before answering. Cover key principles, step-by-step reasoning, edge cases, trade-offs, and verify every calculation and claim carefully for a comprehensive, well-structured response.'
    : 'THINKING LEVEL: HIGH (Deep). Analyze the question systematically before concluding. Break the problem into clear steps, examine edge cases, assumptions, and trade-offs, double-check calculations and facts, and deliver a thorough, well-structured, verified answer.';
}
