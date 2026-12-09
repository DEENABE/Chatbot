/**
 * @module optimization/TokenBudgetManager
 * @description Central dynamic token, context, retrieval, memory, tool-schema,
 * and inference-parameter budget manager.
 *
 * Replaces static global defaults (fixed 8192 num_ctx, uncapped num_predict, fixed topK=5,
 * unbounded history, unbounded tools) with task- and complexity-aware budgets that respect
 * hardware constraints and user preferences.
 */
import { getOptimizationConfig } from './config.js';
import { COMPLEXITY_LEVELS } from './QueryComplexityEstimator.js';
import { CANONICAL_INTENTS as I } from './IntentTaxonomy.js';
import { normalizeThinkingLevel } from '../services/thinkingLevel.js';

const CTX_BUCKETS = [2048, 4096, 8192, 16384, 32768];

/** Round a desired token context up to the nearest power-of-two KV-cache bucket within ceiling. */
export function bucketContextWindow(neededTokens, maxAllowed = 8192) {
  const cap = Math.max(2048, Number(maxAllowed) || 8192);
  const envMin = Number(process.env.OPT_MIN_CTX);
  const floor = Number.isFinite(envMin) && envMin >= 2048 ? Math.min(envMin, cap) : 2048;
  const target = Math.max(neededTokens, floor);
  for (const bucket of CTX_BUCKETS) {
    if (bucket >= target) return Math.min(bucket, cap);
  }
  return cap;
}

/**
 * Compute dynamic sampling parameters tuned per intent, agent profile, and thinking mode.
 * Thinking models (Qwen3, Qwen3.5, DeepSeek-R1) degrade or loop under greedy temperatures (<= 0.25),
 * so reasoning/teaching/general thinking turns use balanced sampling (temperature 0.6, top_p 0.95, top_k 20)
 * while tool/calculation turns stay strictly deterministic.
 */
function samplingFor({
  intent,
  complexity,
  agentProfile,
  thinking = true,
  thinkingLevel = null,
  isTeaching = false,
}) {
  const effort = normalizeThinkingLevel(thinkingLevel, thinking === false ? 'low' : 'medium');
  const activeThinking = effort !== 'low';
  if (agentProfile === 'writer') {
    return effort === 'low'
      ? { temperature: 0.55, top_p: 0.9, top_k: 25, repeat_penalty: 1.05 }
      : { temperature: 0.7, top_p: 0.95, top_k: 30, repeat_penalty: 1.05 };
  }
  if (intent === I.WINDOWS_ACTION || intent === I.FILE_OPERATION || intent === I.CALCULATION) {
    return { temperature: 0.1, top_p: 0.8, top_k: 20, repeat_penalty: 1.05 };
  }
  if (intent === I.CODING || agentProfile === 'coder') {
    if (effort === 'low') return { temperature: 0.15, top_p: 0.85, top_k: 25, repeat_penalty: 1.05 };
    return activeThinking
      ? { temperature: 0.5, top_p: 0.9, top_k: 20, repeat_penalty: 1.03 }
      : { temperature: 0.2, top_p: 0.85, top_k: 30, repeat_penalty: 1.05 };
  }
  if (
    intent === I.DOCUMENT_QA ||
    intent === I.DOCUMENT_SUMMARY ||
    intent === I.DOCUMENT_TRANSFORM ||
    intent === I.KNOWLEDGE_QA ||
    intent === I.MEMORY_QA ||
    intent === I.TRANSLATION
  ) {
    if (effort === 'low') return { temperature: 0.15, top_p: 0.85, top_k: 25, repeat_penalty: 1.06 };
    return activeThinking
      ? { temperature: 0.4, top_p: 0.9, top_k: 20, repeat_penalty: 1.04 }
      : { temperature: 0.2, top_p: 0.85, top_k: 30, repeat_penalty: 1.06 };
  }
  if (
    isTeaching ||
    intent === I.MULTI_STEP_REASONING ||
    complexity === COMPLEXITY_LEVELS.COMPLEX ||
    complexity === COMPLEXITY_LEVELS.VERY_COMPLEX
  ) {
    if (effort === 'low') return { temperature: 0.3, top_p: 0.85, top_k: 20, repeat_penalty: 1.06 };
    return activeThinking
      ? { temperature: 0.6, top_p: 0.95, top_k: 20, repeat_penalty: 1.04 }
      : { temperature: 0.45, top_p: 0.9, top_k: 20, repeat_penalty: 1.05 };
  }
  if (effort === 'low') {
    return { temperature: 0.3, top_p: 0.85, top_k: 20, repeat_penalty: 1.06 };
  }
  return activeThinking
    ? { temperature: 0.6, top_p: 0.95, top_k: 20, repeat_penalty: 1.04 }
    : { temperature: 0.5, top_p: 0.88, top_k: 20, repeat_penalty: 1.05 };
}

/**
 * Calculate dynamic per-request token and context budgets.
 *
 * @param {object} input
 * @param {string} [input.intent='GENERAL_QA']
 * @param {string} [input.complexity='NORMAL']
 * @param {boolean} [input.isHighRisk=false]
 * @param {boolean} [input.hasDocuments=false]
 * @param {boolean} [input.hasTools=false]
 * @param {boolean} [input.hasImages=false]
 * @param {number} [input.documentCount=0]
 * @param {number} [input.historyLength=0]
 * @param {number} [input.queryTokens=0]
 * @param {string|null} [input.agentProfile=null]
 * @param {number} [input.hardwareMaxCtx=8192]
 * @param {number} [input.userMaxCtx=8192]
 * @param {boolean} [input.thinking=true]
 * @param {boolean} [input.isLookupPrefix=false]
 */
export const CONTEXT_LIMIT_ERROR_MESSAGE =
  'This request exceeds the active 8K context window for the selected model. Please shorten your prompt, attach fewer passages at once, or start a new conversation for fresh context headroom.';

/**
 * Generate a concise, professional closing notice when a response hits the output
 * token cap (`done_reason === 'length'`) or approaches the active context window ceiling.
 */
export function formatTokenLimitNotice({
  doneReason = null,
  totalTokens = 0,
  contextLimit = 8192,
  outputTokens = 0,
  maxOutputTokens = 0,
} = {}) {
  const hitOutputCap =
    doneReason === 'length' ||
    (Number(maxOutputTokens) > 0 && Number(outputTokens) >= Number(maxOutputTokens));
  if (hitOutputCap) {
    return '\n\n---\n*Response reached the token limit for this turn. Reply **"continue"** to seamlessly generate the remaining details.*';
  }
  const limit = Number(contextLimit) || 0;
  const used = Number(totalTokens) || 0;
  if (limit > 0 && used / limit >= 0.95) {
    const label = `${Math.round(limit / 1024)}K`;
    return `\n\n---\n*Context window notice: This conversation is near its ${label} token capacity (${used.toLocaleString()} / ${limit.toLocaleString()} tokens). Earlier turns are summarized automatically, or you can start a new chat for fresh headroom.*`;
  }
  return '';
}

export function calculateTokenBudget({
  intent = I.GENERAL_QA,
  complexity = COMPLEXITY_LEVELS.NORMAL,
  isHighRisk = false,
  isTeaching = false,
  hasDocuments = false,
  hasTools = false,
  hasImages = false,
  documentCount = 0,
  historyLength = 0,
  queryTokens = 0,
  agentProfile = null,
  hardwareMaxCtx = 8192,
  userMaxCtx = 8192,
  thinking = true,
  thinkingLevel = null,
  isLookupPrefix = false,
} = {}) {
  const cfg = getOptimizationConfig();
  const effort = normalizeThinkingLevel(thinkingLevel, thinking === false ? 'low' : 'medium');
  const level = cfg.budgetPolicy[complexity] ? complexity : COMPLEXITY_LEVELS.NORMAL;
  const base = { ...cfg.budgetPolicy[level] };

  // Intent-specific adjustments
  let maxOutputTokens = base.maxOutputTokens;
  let retrievalTopK = hasDocuments ? base.retrievalTopK : 0;
  let vectorCandidateK = hasDocuments ? base.vectorCandidateK : 0;
  let lexicalCandidateK = hasDocuments ? base.lexicalCandidateK : 0;
  let documentContextTokens = hasDocuments ? base.documentContextTokens : 0;
  let memoryTopK = base.memoryTopK;
  let memoryBudgetTokens = base.memoryBudgetTokens;
  let toolSchemaBudget = hasTools ? base.toolSchemaBudget : 0;
  let maxTools = hasTools ? base.maxTools : 0;
  let conversationHistoryBudget = base.conversationHistoryBudget;
  let maxRecentMessages = base.maxRecentMessages;
  let modelTier = level === COMPLEXITY_LEVELS.SIMPLE ? 'fast' : 'standard';

  switch (intent) {
    case I.CONVERSATION:
      maxOutputTokens = 256;
      memoryTopK = 1;
      memoryBudgetTokens = 120;
      maxRecentMessages = Math.min(4, maxRecentMessages);
      conversationHistoryBudget = Math.min(350, conversationHistoryBudget);
      modelTier = 'fast';
      break;

    case I.MEMORY_QA:
      maxOutputTokens = 256;
      memoryTopK = 4;
      memoryBudgetTokens = 320;
      maxRecentMessages = historyLength > 0 ? 2 : 0;
      conversationHistoryBudget = 200;
      modelTier = 'fast';
      break;

    case I.CALCULATION:
      maxOutputTokens = 256;
      memoryTopK = 0;
      memoryBudgetTokens = 0;
      maxRecentMessages = 2;
      conversationHistoryBudget = 200;
      modelTier = 'fast';
      break;

    case I.TRANSLATION:
      maxOutputTokens = Math.max(384, Math.min(1400, Math.ceil(queryTokens * 2.2) + 128));
      memoryTopK = 1;
      memoryBudgetTokens = 100;
      maxRecentMessages = 2;
      conversationHistoryBudget = 240;
      modelTier = 'standard';
      break;

    case I.CODING:
      maxOutputTokens =
        level === COMPLEXITY_LEVELS.SIMPLE
          ? 768
          : level === COMPLEXITY_LEVELS.NORMAL
            ? 1400
            : level === COMPLEXITY_LEVELS.COMPLEX
              ? 2048
              : 2800;
      memoryTopK = Math.min(3, memoryTopK);
      modelTier = 'coding';
      break;

    case I.DOCUMENT_QA:
    case I.KNOWLEDGE_QA:
      maxOutputTokens =
        level === COMPLEXITY_LEVELS.SIMPLE
          ? 420
          : level === COMPLEXITY_LEVELS.NORMAL
            ? 896
            : 1500;
      retrievalTopK =
        level === COMPLEXITY_LEVELS.SIMPLE
          ? 3
          : level === COMPLEXITY_LEVELS.NORMAL
            ? 4
            : Math.min(6, base.retrievalTopK + (documentCount > 1 ? 1 : 0));
      documentContextTokens =
        level === COMPLEXITY_LEVELS.SIMPLE
          ? 750
          : level === COMPLEXITY_LEVELS.NORMAL
            ? 1150
            : 1650;
      maxRecentMessages = Math.min(4, maxRecentMessages);
      conversationHistoryBudget = Math.min(600, conversationHistoryBudget);
      modelTier = 'document';
      break;

    case I.DOCUMENT_SUMMARY:
      maxOutputTokens = level === COMPLEXITY_LEVELS.SIMPLE ? 640 : 1200;
      retrievalTopK = Math.min(6, Math.max(4, base.retrievalTopK));
      vectorCandidateK = 10;
      lexicalCandidateK = 8;
      documentContextTokens = 1500;
      maxRecentMessages = 2;
      conversationHistoryBudget = 320;
      modelTier = 'document';
      break;

    case I.DOCUMENT_TRANSFORM:
    case I.DOCUMENT_GENERATION:
      maxOutputTokens = Math.max(1200, base.maxOutputTokens);
      retrievalTopK = hasDocuments ? Math.max(4, base.retrievalTopK) : 0;
      documentContextTokens = hasDocuments ? 1600 : 0;
      modelTier = 'document';
      break;

    case I.WINDOWS_ACTION:
    case I.FILE_OPERATION:
      maxOutputTokens = 384;
      memoryTopK = 1;
      memoryBudgetTokens = 140;
      maxRecentMessages = Math.min(6, Math.max(4, maxRecentMessages));
      conversationHistoryBudget = 600;
      toolSchemaBudget = level === COMPLEXITY_LEVELS.SIMPLE ? 650 : 1050;
      maxTools = level === COMPLEXITY_LEVELS.SIMPLE ? 4 : 6;
      modelTier = 'windows';
      break;

    case I.WINDOWS_REPAIR:
      maxOutputTokens = level === COMPLEXITY_LEVELS.SIMPLE ? 512 : 1024;
      memoryTopK = 2;
      modelTier = hasTools ? 'windows' : 'standard';
      break;

    case I.MULTI_STEP_REASONING:
      maxOutputTokens = Math.max(1600, base.maxOutputTokens);
      modelTier = 'reasoning';
      break;

    default:
      // GENERAL_QA
      if (level === COMPLEXITY_LEVELS.SIMPLE) {
        maxOutputTokens = 320;
        memoryTopK = 1;
        memoryBudgetTokens = 150;
        modelTier = 'fast';
      } else if (level === COMPLEXITY_LEVELS.NORMAL) {
        maxOutputTokens = 768;
        modelTier = 'standard';
      } else {
        modelTier = 'reasoning';
      }
      break;
  }

  if (hasImages) modelTier = 'vision';
  if (isTeaching && !isLookupPrefix) {
    const teachingFloor =
      effort === 'low'
        ? 512
        : level === COMPLEXITY_LEVELS.COMPLEX || level === COMPLEXITY_LEVELS.VERY_COMPLEX
          ? 2400
          : 1600;
    maxOutputTokens = Math.max(maxOutputTokens, teachingFloor);
    if (modelTier === 'fast' && effort !== 'low') modelTier = 'standard';
  }
  if (isLookupPrefix) maxOutputTokens = 200;

  // Apply explicit Thinking Level scaling across EVERY model (both thinking-capable and standard models):
  //   - low    : compact output, trimmed history/retrieval, fast tier, zero verification overhead
  //   - medium : balanced baseline budgets above
  //   - high   : expanded output, deeper context/retrieval/history budgets, verification enabled
  if (!isLookupPrefix && effort === 'low') {
    const lowCap =
      intent === I.CODING || intent === I.DOCUMENT_GENERATION || intent === I.DOCUMENT_TRANSFORM
        ? 768
        : isTeaching
          ? 576
          : 448;
    maxOutputTokens = Math.max(192, Math.min(lowCap, Math.round(maxOutputTokens * 0.6)));
    maxRecentMessages = Math.min(4, maxRecentMessages);
    conversationHistoryBudget = Math.min(480, conversationHistoryBudget);
    if (hasDocuments) {
      retrievalTopK = Math.min(3, retrievalTopK);
      documentContextTokens = Math.min(750, documentContextTokens);
    }
    if (!hasImages && !hasTools && intent !== I.CODING) modelTier = 'fast';
  } else if (!isLookupPrefix && effort === 'high') {
    const isTrivial = [I.CONVERSATION, I.MEMORY_QA, I.CALCULATION].includes(intent);
    if (!isTrivial) {
      maxOutputTokens = Math.min(3200, Math.max(1024, Math.round(maxOutputTokens * 1.35)));
    }
    maxRecentMessages = Math.min(20, maxRecentMessages + 2);
    conversationHistoryBudget = Math.min(2600, Math.round(conversationHistoryBudget * 1.2));
    if (hasDocuments) {
      retrievalTopK = Math.min(8, retrievalTopK + 1);
      documentContextTokens = Math.min(2400, Math.round(documentContextTokens * 1.2));
    }
    if (!hasImages && !hasTools && intent !== I.CODING && !isTrivial) {
      modelTier = 'reasoning';
    }
  }

  // Optional real-time output floor (e.g. OPT_MIN_OUTPUT_TOKENS=1536) so guides & explanations
  // are never cut off mid-sentence, while keeping trivial greetings / lookups and LOW thinking compact.
  const envMinOut = Number(process.env.OPT_MIN_OUTPUT_TOKENS);
  if (
    effort !== 'low' &&
    Number.isFinite(envMinOut) &&
    envMinOut >= 256 &&
    !isLookupPrefix &&
    ![I.CONVERSATION, I.MEMORY_QA, I.CALCULATION].includes(intent)
  ) {
    maxOutputTokens = Math.max(maxOutputTokens, Math.min(4096, Math.round(envMinOut)));
  }

  // Verification recommendation (refined further by AdaptiveVerification)
  let enableVerification = false;
  if (effort !== 'low' && !hasTools && !hasImages && !isLookupPrefix) {
    if (
      effort === 'high' ||
      isHighRisk ||
      level === COMPLEXITY_LEVELS.VERY_COMPLEX ||
      level === COMPLEXITY_LEVELS.COMPLEX
    ) {
      enableVerification = true;
    }
  }

  // Dynamic context window sizing bounded by user preference and hardware ceiling
  const maxCtxCeiling = Math.max(2048, Math.min(hardwareMaxCtx || 8192, userMaxCtx || 8192));
  const systemReserve = hasTools ? 380 : hasDocuments ? 320 : isTeaching ? 420 : 220;
  const estimatedNeeded =
    systemReserve +
    Math.min(queryTokens || 64, 2000) +
    conversationHistoryBudget +
    memoryBudgetTokens +
    documentContextTokens +
    toolSchemaBudget +
    maxOutputTokens;

  const numCtx = bucketContextWindow(estimatedNeeded, maxCtxCeiling);
  const maxInputTokens = Math.max(512, numCtx - maxOutputTokens - 128);
  const sampling = samplingFor({
    intent,
    complexity: level,
    agentProfile,
    thinking: effort !== 'low',
    thinkingLevel: effort,
    isTeaching,
  });

  return {
    intent,
    complexity: level,
    thinkingLevel: effort,
    isHighRisk,
    maxInputTokens,
    maxOutputTokens,
    numCtx,
    retrievalTopK,
    vectorCandidateK,
    lexicalCandidateK,
    documentContextTokens,
    documentContextChars: Math.round(documentContextTokens * 3.8),
    memoryTopK,
    memoryBudgetTokens,
    memoryBudgetBytes: Math.max(256, Math.min(4096, Math.round(memoryBudgetTokens * 4))),
    toolSchemaBudget,
    maxTools,
    conversationHistoryBudget,
    maxRecentMessages,
    enableVerification,
    modelTier,
    inferenceOptions: {
      num_ctx: numCtx,
      num_predict: maxOutputTokens,
      ...sampling,
    },
  };
}
