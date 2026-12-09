/**
 * @module optimization/ModelRoutingPolicy
 * @description Complexity-, intent-, latency-, and context-aware model tier selection
 * extending Chanakya AI's existing hardware-aware modelRouter without breaking user pins,
 * specialist hints, or capability/VRAM guarantees.
 *
 * Routing matrix (only selects a preferred tag when actually installed, local, healthy,
 * capability-verified, and fitting host hardware — falls back gracefully otherwise):
 *   - SIMPLE / GENERAL_QA / CONVERSATION / MEMORY_QA  -> qwen3:8b (fast general tier)
 *   - NORMAL / DOCUMENT_* / WINDOWS_ACTION / TRANSLATION -> qwen3.5:9b (standard/doc/tool tier)
 *   - CODING                                          -> qwen2.5-coder:14b (coding tier)
 *   - VERY_COMPLEX / MULTI_STEP_REASONING (single)    -> deepseek-r1:8b (reasoning tier)
 *   - Fast classification                             -> phi4-mini (classifier tier)
 */
import { isModelHealthy, matchesTag } from '../intelligence/modelRoles.js';
import { isRemoteModel } from '../services/localModelPolicy.js';
import { getOptimizationConfig } from './config.js';
import { COMPLEXITY_LEVELS } from './QueryComplexityEstimator.js';
import { CANONICAL_INTENTS as I } from './IntentTaxonomy.js';
import { normalizeThinkingLevel } from '../services/thinkingLevel.js';

/**
 * Suggest a preferred local model tag from the installed models for a given intent & complexity.
 * Returns null if no tier preference applies or no matching installed healthy model exists,
 * allowing `modelRouter.selectModelRoute` to fall back seamlessly to its existing ranking.
 *
 * @param {object} args
 * @param {Array} args.models - discovered local Ollama models
 * @param {string} args.intent
 * @param {string} args.complexity - SIMPLE | NORMAL | COMPLEX | VERY_COMPLEX
 * @param {boolean} [args.hasTools=false]
 * @param {boolean} [args.hasImages=false]
 * @param {boolean} [args.willMerge=false] - when true, keep primary as standard synthesizer so deepseek-r1 acts as judge
 * @param {string|null} [args.agentId=null]
 * @returns {{ model: string, tier: string, reason: string } | null}
 */
export function selectDynamicModelForTask({
  models = [],
  intent = I.GENERAL_QA,
  complexity = COMPLEXITY_LEVELS.NORMAL,
  hasTools = false,
  hasImages = false,
  willMerge = false,
  isTeaching = false,
  thinkingLevel = 'medium',
  agentId = null,
} = {}) {
  if (!Array.isArray(models) || !models.length) return null;
  if (hasImages) return null; // Vision routing stays with declared vision-capable models

  const cfg = getOptimizationConfig();
  const effort = normalizeThinkingLevel(thinkingLevel, 'medium');
  const requiredCaps = hasTools ? ['completion', 'tools'] : ['completion'];
  const eligible = models.filter(
    (m) =>
      !isRemoteModel(m) &&
      requiredCaps.every((c) => Array.isArray(m.capabilities) && m.capabilities.includes(c)) &&
      isModelHealthy(m.id),
  );
  if (!eligible.length) return null;

  const findTag = (tag) => eligible.find((m) => matchesTag(m.id, tag)) || null;

  // 1. Coding -> qwen2.5-coder:14b (or any installed *coder* model)
  if (intent === I.CODING && !hasTools) {
    const coder =
      findTag(cfg.models.coding) ||
      eligible.find((m) => /coder|codellama|starcoder|codestral|devstral/i.test(m.id));
    if (coder) return { model: coder.id, tier: 'coding', reason: `Coding task routed to ${coder.id}.` };
  }

  // 2. Windows automation / tool calling -> qwen3.5:9b (reliable native tool calling),
  // while preserving app-automation's explicit Ministral specialist hint when installed.
  if (hasTools || intent === I.WINDOWS_ACTION || intent === I.FILE_OPERATION) {
    if (agentId === 'app-automation') return null;
    const win = findTag(cfg.models.windows);
    if (win) return { model: win.id, tier: 'windows', reason: `Windows automation routed to ${win.id}.` };
    return null;
  }

  // 2a. LOW thinking level in Auto mode -> keep non-coding/non-tool turns on the fast local model
  // to avoid loading slow CPU-spilling 14B models or running multi-model synthesis.
  if (effort === 'low' && (!agentId || agentId === 'general-chat')) {
    const fast = findTag(cfg.models.simple) || findTag(cfg.models.normal);
    if (fast) {
      return {
        model: fast.id,
        tier: 'fast',
        reason: `Low thinking level routed to fast local model ${fast.id}.`,
      };
    }
  }

  // 2b. High/Very-High complex multi-model ensemble -> dedicated final intelligent synthesizer (e.g. qwen3:14b)
  if (effort !== 'low' && willMerge && cfg.models.synthesizer && intent !== I.CODING) {
    const synth = findTag(cfg.models.synthesizer);
    if (synth) {
      return {
        model: synth.id,
        tier: 'synthesizer',
        reason: `Multi-model final synthesis routed to ${synth.id}.`,
      };
    }
  }

  // Preserve specialist agent hints (e.g., document-intelligence -> gemma, windows-repair -> phi)
  // when a specialist agent was explicitly selected by existing intent routing!
  if (agentId && agentId !== 'general-chat') {
    return null;
  }

  // 3. VERY_COMPLEX / single-model deep reasoning -> deepseek-r1 (only when not running merge where primary synthesizes)
  if (
    !willMerge &&
    (complexity === COMPLEXITY_LEVELS.VERY_COMPLEX ||
      intent === I.MULTI_STEP_REASONING ||
      (effort === 'high' && complexity === COMPLEXITY_LEVELS.COMPLEX))
  ) {
    const reasoner = findTag(cfg.models.complex);
    if (reasoner) {
      return {
        model: reasoner.id,
        tier: 'reasoning',
        reason: `Complex reasoning routed to ${reasoner.id}.`,
      };
    }
  }

  // 4. Document QA / Summary / Transform -> dedicated document tier (e.g. qwen3.5:9b / gemma4:e4b)
  if (
    [I.DOCUMENT_QA, I.DOCUMENT_SUMMARY, I.DOCUMENT_TRANSFORM, I.DOCUMENT_GENERATION].includes(intent)
  ) {
    const docModel = findTag(cfg.models.document);
    if (docModel) {
      return {
        model: docModel.id,
        tier: 'document',
        reason: `Document task routed to ${docModel.id}.`,
      };
    }
  }

  // 4b. Dedicated technical teaching tier when explicitly configured (e.g. OPT_MODEL_TEACHING=qwen3:14b).
  // OPT_TEACHING_SIMPLE_TIER=fast keeps SIMPLE teaching questions on the fast tier at medium effort;
  // explicit HIGH thinking level always upgrades teaching to the stronger teaching model.
  const simpleTeachingOnFastTier =
    effort !== 'high' &&
    complexity === COMPLEXITY_LEVELS.SIMPLE &&
    cfg.latency?.teachingSimpleTier === 'fast';
  if (isTeaching && cfg.models.teaching && !simpleTeachingOnFastTier) {
    const teacher = findTag(cfg.models.teaching);
    if (teacher) {
      return {
        model: teacher.id,
        tier: 'teaching',
        reason: `Technical teaching query routed to ${teacher.id}.`,
      };
    }
  }

  // 4c. HIGH thinking level on non-trivial general queries -> prefer stronger synthesizer/teaching model when installed.
  if (
    effort === 'high' &&
    ![I.CONVERSATION, I.MEMORY_QA, I.CALCULATION].includes(intent)
  ) {
    const strong = findTag(cfg.models.synthesizer) || findTag(cfg.models.teaching);
    if (strong) {
      return {
        model: strong.id,
        tier: 'reasoning',
        reason: `High thinking level routed to stronger local model ${strong.id}.`,
      };
    }
  }

  // 5. SIMPLE / fast QA / greetings / memory lookups -> fast tier
  if (
    complexity === COMPLEXITY_LEVELS.SIMPLE ||
    intent === I.CONVERSATION ||
    intent === I.MEMORY_QA ||
    intent === I.CALCULATION
  ) {
    const fast = findTag(cfg.models.simple);
    if (fast) {
      return {
        model: fast.id,
        tier: 'fast',
        reason: `Simple query routed to fast local model ${fast.id}.`,
      };
    }
  }

  // 6. NORMAL / teaching / standard reasoning / translation -> standard tier (e.g. qwen3:14b / qwen3.5:9b)
  const standard = findTag(cfg.models.normal);
  if (standard) {
    return {
      model: standard.id,
      tier: isTeaching ? 'teaching' : 'standard',
      reason: isTeaching
        ? `Technical teaching query routed to ${standard.id}.`
        : `Standard task routed to ${standard.id}.`,
    };
  }

  return null;
}
