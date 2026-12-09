/**
 * @module optimization/config
 * @description Central configuration and independent feature/rollback switches for the
 * Chanakya AI local optimization pipeline. Every flag is read dynamically from `process.env`
 * so any optimization can be disabled independently without restarting or modifying code.
 *
 * Master switch:
 *   OPT_PIPELINE=on|off                     (default: on)
 *
 * Independent rollback flags (each defaults to the master switch):
 *   OPT_COMPLEXITY_ESTIMATOR=on|off         QueryComplexityEstimator (4-tier heuristic)
 *   OPT_TOKEN_BUDGET=on|off                 Central TokenBudgetManager
 *   OPT_CONTEXT_SELECTOR=on|off             Relevant history & context window selection
 *   OPT_CONVERSATION_SUMMARIZER=on|off      Rolling conversation summarization for long chats
 *   OPT_TELEMETRY=on|off                    LLMPerformanceMonitor & /api/stats/llm
 *   OPT_HYBRID_RAG=on|off                   Dynamic Top-K & query embedding cache in RAG
 *   OPT_CONTEXT_COMPRESSOR=on|off           Extractive relevance compression of RAG passages
 *   OPT_MEMORY_ROUTER=on|off                4-layer memory routing & deduplication
 *   OPT_TOOL_ROUTER=on|off                  Dynamic tool category selection for LLM
 *   OPT_TOOL_SCHEMA_COMPRESSION=on|off      Compact safety-preserving tool schemas
 *   OPT_MODEL_ROUTER=on|off                 Complexity & intent-aware local model routing
 *   OPT_ADAPTIVE_VERIFICATION=on|off        Adaptive single / lightweight / multi-model verification
 *   OPT_RESPONSE_CACHE=on|off               Exact + offline semantic response cache
 *   OPT_PROMPT_LAYERING=on|off              Compact KV-cache-friendly CoreSystemPrompt + dynamic policies
 *   OPT_INFERENCE_TUNING=on|off             Dynamic num_ctx, num_predict, temperature, top_p, top_k
 */

const parseFlag = (name, fallback) => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const v = String(raw).trim().toLowerCase();
  if (['1', 'on', 'true', 'yes'].includes(v)) return true;
  if (['0', 'off', 'false', 'no'].includes(v)) return false;
  return fallback;
};

const parseNum = (name, fallback, { min = -Infinity, max = Infinity } = {}) => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};

/** Default configurable token budget policy by complexity tier. */
export const DEFAULT_BUDGET_POLICY = Object.freeze({
  SIMPLE: Object.freeze({
    maxInputTokens: 1536,
    maxOutputTokens: 384,
    targetNumCtx: 2048,
    maxRecentMessages: 4,
    conversationHistoryBudget: 480,
    memoryTopK: 2,
    memoryBudgetTokens: 200,
    retrievalTopK: 3,
    vectorCandidateK: 8,
    lexicalCandidateK: 6,
    documentContextTokens: 650,
    toolSchemaBudget: 700,
    maxTools: 4,
  }),
  NORMAL: Object.freeze({
    maxInputTokens: 3072,
    maxOutputTokens: 896,
    targetNumCtx: 4096,
    maxRecentMessages: 6,
    conversationHistoryBudget: 950,
    memoryTopK: 3,
    memoryBudgetTokens: 320,
    retrievalTopK: 4,
    vectorCandidateK: 10,
    lexicalCandidateK: 8,
    documentContextTokens: 1100,
    toolSchemaBudget: 1100,
    maxTools: 6,
  }),
  COMPLEX: Object.freeze({
    maxInputTokens: 6144,
    maxOutputTokens: 1600,
    targetNumCtx: 8192,
    maxRecentMessages: 8,
    conversationHistoryBudget: 1500,
    memoryTopK: 4,
    memoryBudgetTokens: 450,
    retrievalTopK: 5,
    vectorCandidateK: 10,
    lexicalCandidateK: 8,
    documentContextTokens: 1500,
    toolSchemaBudget: 1500,
    maxTools: 8,
  }),
  VERY_COMPLEX: Object.freeze({
    maxInputTokens: 10240,
    maxOutputTokens: 2400,
    targetNumCtx: 8192,
    maxRecentMessages: 10,
    conversationHistoryBudget: 2000,
    memoryTopK: 5,
    memoryBudgetTokens: 550,
    retrievalTopK: 6,
    vectorCandidateK: 12,
    lexicalCandidateK: 10,
    documentContextTokens: 1900,
    toolSchemaBudget: 1800,
    maxTools: 10,
  }),
});

/** Return live optimization feature flags and runtime knobs. */
export function getOptimizationConfig() {
  const master = parseFlag('OPT_PIPELINE', true);
  const feat = (envName) => parseFlag(envName, master);
  return {
    enabled: master,
    features: {
      complexityEstimator: feat('OPT_COMPLEXITY_ESTIMATOR'),
      tokenBudget: feat('OPT_TOKEN_BUDGET'),
      contextSelector: feat('OPT_CONTEXT_SELECTOR'),
      conversationSummarizer: feat('OPT_CONVERSATION_SUMMARIZER'),
      telemetry: feat('OPT_TELEMETRY'),
      hybridRag: feat('OPT_HYBRID_RAG'),
      contextCompressor: feat('OPT_CONTEXT_COMPRESSOR'),
      memoryRouter: feat('OPT_MEMORY_ROUTER'),
      toolRouter: feat('OPT_TOOL_ROUTER'),
      toolSchemaCompression: feat('OPT_TOOL_SCHEMA_COMPRESSION'),
      modelRouter: feat('OPT_MODEL_ROUTER'),
      adaptiveVerification: feat('OPT_ADAPTIVE_VERIFICATION'),
      responseCache: feat('OPT_RESPONSE_CACHE'),
      promptLayering: feat('OPT_PROMPT_LAYERING'),
      inferenceTuning: feat('OPT_INFERENCE_TUNING'),
    },
    cache: {
      ttlMs: parseNum('OPT_CACHE_TTL_MS', 15 * 60_000, { min: 1_000, max: 24 * 3600_000 }),
      maxEntries: parseNum('OPT_CACHE_MAX_ENTRIES', 500, { min: 10, max: 10_000 }),
      semanticThreshold: parseNum('OPT_CACHE_SEMANTIC_THRESHOLD', 0.9, { min: 0.7, max: 0.999 }),
      minAnswerLength: parseNum('OPT_CACHE_MIN_ANSWER_LEN', 12, { min: 1, max: 500 }),
    },
    summarizer: {
      triggerMessages: parseNum('OPT_SUMMARIZE_AFTER_MESSAGES', 6, { min: 4, max: 40 }),
      maxSummaryTokens: parseNum('OPT_SUMMARY_MAX_TOKENS', 280, { min: 80, max: 1000 }),
    },
    rag: {
      minCompressTokens: parseNum('OPT_COMPRESS_MIN_TOKENS', 320, { min: 100, max: 4000 }),
      maxParentExpandTokens: parseNum('OPT_MAX_PARENT_TOKENS', 600, { min: 200, max: 2500 }),
    },
    models: {
      simple: process.env.OPT_MODEL_SIMPLE || 'qwen3:8b',
      normal: process.env.OPT_MODEL_NORMAL || 'qwen3.5:9b',
      teaching: process.env.OPT_MODEL_TEACHING || '',
      synthesizer: process.env.OPT_MODEL_SYNTHESIZER || '',
      coding: process.env.OPT_MODEL_CODING || 'qwen2.5-coder:14b',
      complex: process.env.OPT_MODEL_COMPLEX || 'deepseek-r1:8b',
      document: process.env.OPT_MODEL_DOCUMENT || 'qwen3.5:9b',
      windows: process.env.OPT_MODEL_WINDOWS || 'qwen3.5:9b',
      classifier: process.env.OPT_MODEL_CLASSIFIER || 'phi4-mini',
    },
    budgetPolicy: DEFAULT_BUDGET_POLICY,
    // Latency knobs for everyday questions on small GPUs.
    //  OPT_SIMPLE_THINKING=off|on [off]  hidden <think> reasoning on SIMPLE-complexity turns. Off answers "what is X"
    //    directly instead of spending 500-1500 hidden tokens first (often 60-100 s when the model spills onto the CPU).
    //  OPT_TEACHING_SIMPLE_TIER=teaching|fast [teaching]  which model a SIMPLE teaching question uses. "fast" keeps it
    //    on OPT_MODEL_SIMPLE and reserves OPT_MODEL_TEACHING (e.g. a 14B model) for NORMAL and harder teaching turns.
    latency: {
      simpleThinking: parseFlag('OPT_SIMPLE_THINKING', false),
      teachingSimpleTier:
        String(process.env.OPT_TEACHING_SIMPLE_TIER || 'teaching').trim().toLowerCase() === 'fast'
          ? 'fast'
          : 'teaching',
    },
  };
}

export function isFeatureEnabled(name) {
  const cfg = getOptimizationConfig();
  return Boolean(cfg.features[name]);
}
