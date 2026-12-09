/**
 * @module orchestration/config
 * @description Configuration for the Adaptive Multi-Model Orchestrator. Every value is read live from
 * `process.env` (the existing dotenv-based config system), so a flag can be changed in `.env` and takes effect
 * on the next request without code changes.
 *
 * Flags (defaults in brackets):
 *   ORCHESTRATOR_ENABLED=true|false        [true]   master switch; off = existing single-model / merge behaviour
 *   MULTI_MODEL_ENABLED=true|false         [true]   off = analysis + routing only, never more than one model
 *   MAX_PARALLEL_MODELS=n                  [3]      distinct models that may run at the same time (1-5)
 *   MAX_WORKFLOW_STEPS=n                   [12]     model calls per request (tasks + verification + synthesis)
 *   MAX_RETRY=n                            [2]      retries per model call for transient failures (0-5)
 *   MAX_VERIFICATION_LOOPS=n               [2]      solve -> verify -> revise loops (0-4)
 *   SIMPLE_COMPLEXITY_MAX=n                [2]      complexity 0..n           -> SIMPLE
 *   MEDIUM_COMPLEXITY_MAX=n                [5]      complexity ..n            -> MEDIUM
 *   COMPLEX_COMPLEXITY_MAX=n               [8]      complexity ..n            -> COMPLEX, above -> EXPERT
 *
 * Model preferences (a preference is used only when that tag is installed, local, healthy and capable):
 *   ORCHESTRATOR_DEFAULT_MODEL             [qwen3:14b]          planner / final synthesis / general intelligence
 *   FAST_MODEL                             [qwen3.5:9b]         fast answers, classification, routing
 *   REASONING_MODEL                        [deepseek-r1:14b]    hard reasoning, maths, verification
 *   ORCHESTRATOR_CODING_MODEL              [devstral:latest]    software engineering / repository work
 *   CODE_MODEL                             [qwen2.5-coder:14b]  code generation, review, debugging
 *   LIGHT_MODEL                            [gemma4:e4b]         lightweight extraction / classification
 *   SECONDARY_MODEL                        [granite4.2:8b]      enterprise / secondary general
 *   FALLBACK_MODEL                         [phi4-mini]          last-resort lightweight fallback
 * `DEFAULT_MODEL` and `CODING_MODEL` already configure the General chat model and the Developer Studio coding
 * panel, so the orchestrator uses the ORCHESTRATOR_-prefixed names for those two roles to avoid changing them.
 *
 * Runtime limits:
 *   ORCHESTRATOR_TASK_TIMEOUT_SECONDS      [240]    one worker / verifier call
 *   ORCHESTRATOR_WORKFLOW_TIMEOUT_SECONDS  [900]    a whole workflow (then partial results are synthesised)
 *   ORCHESTRATOR_WORKER_TOKENS             [700]    num_predict for a worker
 *   ORCHESTRATOR_VERIFIER_TOKENS           [450]    num_predict for a verifier
 *   ORCHESTRATOR_PLANNER_TOKENS            [700]    num_predict for the planner
 *   ORCHESTRATOR_MEMORY_BUDGET_GB          [auto]   memory the scheduler may give to concurrently loaded models
 *   ORCHESTRATOR_MIN_FREE_MEMORY_MB        [1024]   do not start a second model below this free RAM
 *   ORCHESTRATOR_ANALYZER_LLM=auto|off|always [auto] LLM refinement of borderline / low-confidence analyses
 *   ORCHESTRATOR_ANALYZER_TIMEOUT_MS       [8000]
 *   ORCHESTRATOR_PLANNER_LLM=auto|off      [auto]   LLM task decomposition for open-ended complex work
 *   ORCHESTRATOR_ESCALATION_CONFIDENCE     [0.6]    worker confidence below this escalates to a stronger model
 *   ORCHESTRATOR_STATUS=on|off             [on]     safe progress phases to the UI for multi-step workflows
 *
 * Web / current information (off by default — the app stays offline/local-first):
 *   WEB_SEARCH_PROVIDER=off|searxng        [off]
 *   WEB_SEARCH_URL                         SearXNG base URL (e.g. http://127.0.0.1:8888)
 *   WEB_SEARCH_MAX_RESULTS                 [6]
 *   WEB_FETCH_MAX_PAGES                    [3]
 *   WEB_FETCH_TIMEOUT_MS                   [8000]
 *   WEB_FETCH_MAX_BYTES                    [600000]
 *   WEB_TRUSTED_DOMAINS / WEB_BLOCKED_DOMAINS  comma lists used by source validation
 */

const parseFlag = (name, fallback) => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const v = String(raw).trim().toLowerCase();
  if (['1', 'on', 'true', 'yes'].includes(v)) return true;
  if (['0', 'off', 'false', 'no'].includes(v)) return false;
  return fallback;
};

const parseInt10 = (name, fallback, min, max) => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Math.round(Number(raw));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};

const parseNum = (name, fallback, min, max) => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};

const parseMode = (name, allowed, fallback) => {
  const v = String(process.env[name] || '')
    .trim()
    .toLowerCase();
  return allowed.includes(v) ? v : fallback;
};

const tag = (...names) => {
  for (const name of names) {
    const v = process.env[name];
    if (v !== undefined && String(v).trim()) {
      return /^(?:off|none|0)$/i.test(String(v).trim()) ? '' : String(v).trim();
    }
  }
  return undefined;
};

const list = (name) =>
  String(process.env[name] || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

/** Default model preferences (the recommended role mapping for the installed Chanakya model set). */
export const DEFAULT_MODEL_PREFERENCES = Object.freeze({
  default: 'qwen3:14b',
  fast: 'qwen3.5:9b',
  reasoning: 'deepseek-r1:14b',
  coding: 'devstral:latest',
  code: 'qwen2.5-coder:14b',
  light: 'gemma4:e4b',
  secondary: 'granite4.2:8b',
  fallback: 'phi4-mini',
  embedding: 'embeddinggemma:latest',
  embeddingFallback: 'nomic-embed-text:latest',
});

export function getOrchestrationConfig() {
  const simpleMax = parseInt10('SIMPLE_COMPLEXITY_MAX', 2, 0, 9);
  const mediumMax = Math.max(simpleMax, parseInt10('MEDIUM_COMPLEXITY_MAX', 5, 0, 10));
  const complexMax = Math.max(mediumMax, parseInt10('COMPLEX_COMPLEXITY_MAX', 8, 0, 10));
  const pick = (key, ...names) => {
    const v = tag(...names);
    return v === undefined ? DEFAULT_MODEL_PREFERENCES[key] : v;
  };
  return {
    enabled: parseFlag('ORCHESTRATOR_ENABLED', true),
    // ANSWER_MERGE=off already means "always one model" in Chanakya; the orchestrator honours it too.
    multiModel:
      parseFlag('MULTI_MODEL_ENABLED', true) &&
      String(process.env.ANSWER_MERGE || '').trim().toLowerCase() !== 'off',
    status: parseFlag('ORCHESTRATOR_STATUS', true),
    maxParallelModels: parseInt10('MAX_PARALLEL_MODELS', 3, 1, 5),
    maxWorkflowSteps: parseInt10('MAX_WORKFLOW_STEPS', 12, 2, 24),
    maxRetry: parseInt10('MAX_RETRY', 2, 0, 5),
    maxVerificationLoops: parseInt10('MAX_VERIFICATION_LOOPS', 2, 0, 4),
    thresholds: { simpleMax, mediumMax, complexMax },
    // Model budgets: how many DISTINCT models a tier may use.
    modelBudget: {
      SIMPLE: 1,
      MEDIUM: parseInt10('ORCHESTRATOR_MEDIUM_MODEL_BUDGET', 2, 1, 2),
      COMPLEX: parseInt10('ORCHESTRATOR_COMPLEX_MODEL_BUDGET', 4, 2, 4),
      EXPERT: parseInt10('ORCHESTRATOR_EXPERT_MODEL_BUDGET', 5, 2, 5),
    },
    models: {
      default: pick('default', 'ORCHESTRATOR_DEFAULT_MODEL'),
      fast: pick('fast', 'ORCHESTRATOR_FAST_MODEL', 'FAST_MODEL'),
      reasoning: pick('reasoning', 'ORCHESTRATOR_REASONING_MODEL', 'REASONING_MODEL'),
      coding: pick('coding', 'ORCHESTRATOR_CODING_MODEL'),
      code: pick('code', 'ORCHESTRATOR_CODE_MODEL', 'CODE_MODEL'),
      light: pick('light', 'ORCHESTRATOR_LIGHT_MODEL', 'LIGHT_MODEL'),
      secondary: pick('secondary', 'ORCHESTRATOR_SECONDARY_MODEL', 'SECONDARY_MODEL'),
      fallback: pick('fallback', 'ORCHESTRATOR_FALLBACK_MODEL', 'FALLBACK_MODEL'),
      // Registry metadata only: document search keeps using EMBEDDING_MODEL (switching needs a full re-index).
      embedding: pick('embedding', 'ORCHESTRATOR_EMBEDDING_MODEL'),
    },
    timeouts: {
      taskMs: parseNum('ORCHESTRATOR_TASK_TIMEOUT_SECONDS', 240, 5, 3600) * 1000,
      workflowMs: parseNum('ORCHESTRATOR_WORKFLOW_TIMEOUT_SECONDS', 900, 10, 7200) * 1000,
      analyzerMs: parseNum('ORCHESTRATOR_ANALYZER_TIMEOUT_MS', 8000, 500, 60000),
      plannerMs: parseNum('ORCHESTRATOR_PLANNER_TIMEOUT_SECONDS', 120, 5, 900) * 1000,
    },
    tokens: {
      worker: parseInt10('ORCHESTRATOR_WORKER_TOKENS', 700, 64, 8192),
      verifier: parseInt10('ORCHESTRATOR_VERIFIER_TOKENS', 450, 64, 4096),
      planner: parseInt10('ORCHESTRATOR_PLANNER_TOKENS', 700, 64, 4096),
      analyzer: parseInt10('ORCHESTRATOR_ANALYZER_TOKENS', 220, 32, 1024),
      // Extra room for models that think before answering (deepseek-r1 inlines <think>).
      thinkingHeadroom: parseInt10('ORCHESTRATOR_THINKING_HEADROOM_TOKENS', 1024, 0, 8192),
    },
    resources: {
      memoryBudgetBytes:
        parseNum('ORCHESTRATOR_MEMORY_BUDGET_GB', 0, 0, 1024) > 0
          ? parseNum('ORCHESTRATOR_MEMORY_BUDGET_GB', 0, 0, 1024) * 1024 ** 3
          : null,
      minFreeMemoryBytes: parseNum('ORCHESTRATOR_MIN_FREE_MEMORY_MB', 1024, 0, 65536) * 1024 ** 2,
      perModelParallel: parseInt10('OLLAMA_NUM_PARALLEL', 1, 1, 8),
    },
    analyzer: {
      llm: parseMode('ORCHESTRATOR_ANALYZER_LLM', ['auto', 'off', 'always'], 'auto'),
      minConfidence: parseNum('ORCHESTRATOR_ANALYZER_MIN_CONFIDENCE', 0.62, 0, 1),
    },
    planner: {
      llm: parseMode('ORCHESTRATOR_PLANNER_LLM', ['auto', 'off', 'always'], 'auto'),
      maxTasks: parseInt10('ORCHESTRATOR_MAX_TASKS', 6, 1, 10),
    },
    escalationConfidence: parseNum('ORCHESTRATOR_ESCALATION_CONFIDENCE', 0.6, 0, 1),
    web: {
      provider: parseMode('WEB_SEARCH_PROVIDER', ['off', 'searxng'], 'off'),
      url: String(process.env.WEB_SEARCH_URL || '').trim(),
      maxResults: parseInt10('WEB_SEARCH_MAX_RESULTS', 6, 1, 20),
      maxPages: parseInt10('WEB_FETCH_MAX_PAGES', 3, 0, 8),
      fetchTimeoutMs: parseNum('WEB_FETCH_TIMEOUT_MS', 8000, 1000, 60000),
      maxBytes: parseInt10('WEB_FETCH_MAX_BYTES', 600_000, 10_000, 5_000_000),
      maxContextChars: parseInt10('WEB_MAX_CONTEXT_CHARS', 6000, 1000, 40000),
      trustedDomains: list('WEB_TRUSTED_DOMAINS'),
      blockedDomains: list('WEB_BLOCKED_DOMAINS'),
    },
    telemetry: {
      maxRecords: parseInt10('ORCHESTRATOR_TELEMETRY_MAX', 200, 10, 5000),
      log: parseFlag('ORCHESTRATOR_LOG', true),
    },
    routing: getRoutingConfig(),
  };
}

/**
 * Query-based dynamic model routing (orchestration/routingPolicy.js). Every value is read live from process.env.
 *
 *   QUERY_ROUTING_ENABLED=true|false     [true]   off = the previous workflow engine decides alone
 *   ROUTER_FAST_MAX / ROUTER_SMART_MAX / ROUTER_MULTI_MAX   [30 / 60 / 80]   0-100 score thresholds
 *   ROUTER_FEATURE_WEIGHTS               JSON, e.g. {"reasoningDepth":20,"subtasks":15,...} (re-normalised to 100)
 *   ROUTER_POLICY_OVERRIDES              JSON, e.g. {"advanced_math":{"models":["reasoning_model"],"maxMode":"MULTI"}}
 *   ROUTER_PRIMARY_MODEL / ROUTER_TECHNICAL_MODEL / ROUTER_REASONING_MODEL / ROUTER_LIGHT_MODEL
 *                                        comma lists of Ollama tags per role (first installed one wins)
 *   ROUTER_SMART_VERIFY=auto|off|always  [auto]   independent check in SMART mode
 *   ROUTER_MULTI_MODELS=2 / ROUTER_EXPERT_MODELS=3   generation models per mode (EXPERT is capped at 3)
 *   ROUTER_SPECIALIST_KEEP_ALIVE         [2m]     keep_alive for specialists loaded only for one request
 *   ROUTER_UNLOAD_SPECIALISTS=auto|on|off [auto]  unload specialists after a multi-model answer (auto: GPU < 8 GB)
 *   ROUTER_MAX_LARGE_CONCURRENT          [1]      large models (>= ROUTER_LARGE_MODEL_GB) running at the same time
 *   ROUTER_LARGE_MODEL_GB                [9]
 *   ROUTER_<ROLE>_TIMEOUT_SECONDS / ROUTER_<ROLE>_NUM_CTX   per-role call timeout and context (ROLE = PRIMARY, …)
 */
export const ROUTING_ROLE_DEFAULTS = Object.freeze({
  primary_model: Object.freeze({
    env: 'ROUTER_PRIMARY_MODEL',
    tags: ['hf.co/bartowski/Qwen_Qwen3.5-9B-GGUF:Q5_K_M', 'qwen3.5:9b'],
    family: /(?:^|[/_-])qwen3\.5[:_-]/i,
    label: 'Qwen3.5 9B',
    priority: 1,
    timeoutSeconds: 240,
    numCtx: 8192,
    temperature: 0.3,
    tasks: ['conversation', 'intent understanding', 'explanations (English/Tamil)', 'general coding', 'main answer', 'final synthesis'],
  }),
  technical_model: Object.freeze({
    env: 'ROUTER_TECHNICAL_MODEL',
    tags: ['hf.co/Qwen/Qwen3-14B-GGUF:Q5_K_M', 'qwen3:14b'],
    family: /(?:^|[/_-])qwen3[:-]14b/i,
    label: 'Qwen3 14B',
    priority: 2,
    timeoutSeconds: 360,
    numCtx: 8192,
    temperature: 0.3,
    tasks: ['technical analysis', 'architecture design', 'complex instructions', 'alternative reasoning', 'design review'],
  }),
  reasoning_model: Object.freeze({
    env: 'ROUTER_REASONING_MODEL',
    tags: ['hf.co/bartowski/DeepSeek-R1-Distill-Qwen-14B-GGUF:Q5_K_M', 'deepseek-r1:14b'],
    family: /(?:^|[/_-])deepseek-r1/i,
    label: 'DeepSeek R1 14B',
    priority: 3,
    timeoutSeconds: 480,
    numCtx: 8192,
    temperature: 0.2,
    tasks: ['complex reasoning', 'advanced mathematics', 'logical analysis', 'multi-step problems', 'independent verification'],
  }),
  light_model: Object.freeze({
    env: 'ROUTER_LIGHT_MODEL',
    tags: ['hf.co/bartowski/microsoft_Phi-4-mini-instruct-GGUF:Q5_K_M', 'phi4-mini'],
    family: /(?:^|[/_-])phi-?4-mini|gemma-?4/i,
    label: 'Phi-4 mini',
    priority: 4,
    timeoutSeconds: 120,
    numCtx: 4096,
    temperature: 0.1,
    tasks: ['classification', 'text extraction', 'short summaries', 'simple structured tasks'],
  }),
});

/**
 * Embedding models (never used for chat generation). The active one is EMBEDDING_MODEL (config.embeddingModel);
 * documents and queries of one index always use the same model (see services/vectorService.js).
 *   EMBEDDING_PRIMARY_MODEL      [embeddinggemma:latest]    document embeddings, RAG, semantic memory
 *   EMBEDDING_ALTERNATIVE_MODEL  [nomic-embed-text:latest]  alternative backend, benchmarking, separate collections
 */
export const EMBEDDING_ROLE_DEFAULTS = Object.freeze({
  embedding_primary: Object.freeze({
    env: 'EMBEDDING_PRIMARY_MODEL',
    tag: 'embeddinggemma:latest',
    label: 'EmbeddingGemma',
    priority: 1,
    tasks: ['document embeddings', 'RAG retrieval', 'semantic memory', 'knowledge-base search'],
  }),
  embedding_alternative: Object.freeze({
    env: 'EMBEDDING_ALTERNATIVE_MODEL',
    tag: 'nomic-embed-text:latest',
    label: 'Nomic Embed Text',
    priority: 2,
    tasks: ['alternative embedding backend', 'benchmarking', 'separate collections'],
  }),
});

const parseJsonEnv = (name) => {
  const raw = process.env[name];
  if (!raw || !String(raw).trim()) return null;
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
};

export function getRoutingConfig() {
  const fastMax = parseInt10('ROUTER_FAST_MAX', 30, 0, 98);
  const smartMax = Math.max(fastMax + 1, parseInt10('ROUTER_SMART_MAX', 60, 1, 99));
  const multiMax = Math.max(smartMax + 1, parseInt10('ROUTER_MULTI_MAX', 80, 2, 99));
  const roles = {};
  for (const [role, def] of Object.entries(ROUTING_ROLE_DEFAULTS)) {
    const key = role.replace(/_model$/, '').toUpperCase();
    const configured = String(process.env[def.env] || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    roles[role] = {
      ...def,
      tags: configured.length ? configured : [...def.tags],
      timeoutMs: parseNum(`ROUTER_${key}_TIMEOUT_SECONDS`, def.timeoutSeconds, 10, 3600) * 1000,
      numCtx: parseInt10(`ROUTER_${key}_NUM_CTX`, def.numCtx, 1024, 131072),
    };
  }
  return {
    enabled: parseFlag('QUERY_ROUTING_ENABLED', true),
    thresholds: { fastMax, smartMax, multiMax },
    weights: parseJsonEnv('ROUTER_FEATURE_WEIGHTS'),
    policyOverrides: parseJsonEnv('ROUTER_POLICY_OVERRIDES'),
    classifier: parseMode('ROUTER_CLASSIFIER', ['rules', 'custom'], 'rules'),
    smartVerification: parseMode('ROUTER_SMART_VERIFY', ['auto', 'off', 'always'], 'auto'),
    modelsPerMode: {
      FAST: 1,
      SMART: 1,
      MULTI: parseInt10('ROUTER_MULTI_MODELS', 2, 2, 2),
      EXPERT: parseInt10('ROUTER_EXPERT_MODELS', 3, 2, 3),
    },
    roles,
    specialistKeepAlive: String(process.env.ROUTER_SPECIALIST_KEEP_ALIVE || '2m').trim() || '2m',
    unloadSpecialists: parseMode('ROUTER_UNLOAD_SPECIALISTS', ['auto', 'on', 'off'], 'auto'),
    maxLargeConcurrent: parseInt10('ROUTER_MAX_LARGE_CONCURRENT', 1, 1, 4),
    largeModelBytes: parseNum('ROUTER_LARGE_MODEL_GB', 9, 1, 256) * 1024 ** 3,
    embeddings: Object.fromEntries(
      Object.entries(EMBEDDING_ROLE_DEFAULTS).map(([role, def]) => [role, { ...def, tag: String(process.env[def.env] || '').trim() || def.tag }]),
    ),
  };
}

/** SIMPLE | MEDIUM | COMPLEX | EXPERT for a 0-10 complexity. */
export function complexityTier(complexity, cfg = getOrchestrationConfig()) {
  const c = Number(complexity) || 0;
  if (c <= cfg.thresholds.simpleMax) return 'SIMPLE';
  if (c <= cfg.thresholds.mediumMax) return 'MEDIUM';
  if (c <= cfg.thresholds.complexMax) return 'COMPLEX';
  return 'EXPERT';
}
