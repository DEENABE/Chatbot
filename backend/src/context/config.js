/**
 * Context Orchestrator configuration. Every value is read from process.env on each call, so tests, the admin
 * status endpoint and a running server always see the live value (same convention as optimization/config.js and
 * router/config.js).
 *
 *   CONTEXT_ORCHESTRATOR            on | shadow | off   (default on)
 *        on     - resolve follow-ups, keep task state, select context, validate answers.
 *        shadow - run every stage and log the decision, but never change what the chat route does.
 *        off    - the chat route behaves exactly as before this module existed.
 *   CONTEXT_LLM_FALLBACK            auto | on | off     (default auto)
 *        auto   - ask the model that already serves the chat (same num_ctx, so no reload) only when the local
 *                 stages are uncertain AND the answer changes what happens (an active task exists).
 *   CONTEXT_LLM_TIMEOUT_MS          default 5000
 *   CONTEXT_MIN_CONFIDENCE          default 0.55        below this the local intent decision is "uncertain"
 *   CONTEXT_CONTINUE_THRESHOLD      default 0.5         continuity score at or above: the message continues the task
 *   CONTEXT_NEW_TOPIC_THRESHOLD     default 0.15        continuity score at or below: a new topic
 *   CONTEXT_CROSS_CHAT_DOCUMENTS    on | off            explicit references to an earlier upload reach other chats
 *   CONTEXT_CROSS_CHAT_MEMORY       on | off            task results are stored and recalled across chats
 *   CONTEXT_MAX_TASKS               default 8           open tasks kept per conversation
 *   CONTEXT_MAX_MEMORIES            default 400         cross-chat context memories kept per user (LRU)
 *   CONTEXT_BUDGET_SYSTEM / _TASK / _HISTORY / _MEMORY / _CROSS_CHAT / _DOCUMENTS / _QUERY
 *                                                       share (0..1) of the input budget per context section
 *   CONTEXT_CHART_RETRY             on | off            one corrective model call when a chart request got no chart
 */
const env = (name) => process.env[name];
const number = (name, fallback, { min = -Infinity, max = Infinity } = {}) => {
  const raw = env(name);
  const value = Number(raw);
  return raw !== undefined && raw !== '' && Number.isFinite(value)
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

export const ORCHESTRATOR_MODES = Object.freeze(['on', 'shadow', 'off']);

export function orchestratorMode() {
  const value = String(env('CONTEXT_ORCHESTRATOR') ?? '')
    .trim()
    .toLowerCase();
  if (['1', 'true', 'yes'].includes(value)) return 'on';
  if (['0', 'false', 'no'].includes(value)) return 'off';
  return ORCHESTRATOR_MODES.includes(value) ? value : 'on';
}

/**
 * Share of the input token budget per context section. Unused budget of a section flows to the sections after it
 * (in priority order), so a turn without documents gives that room to conversation history.
 */
export const DEFAULT_ALLOCATION = Object.freeze({
  system: 0.22,
  task: 0.1,
  history: 0.3,
  memory: 0.08,
  crossChat: 0.1,
  documents: 0.25,
  query: 0.05,
});

export function contextConfig() {
  const fallback = String(env('CONTEXT_LLM_FALLBACK') ?? 'auto')
    .trim()
    .toLowerCase();
  const allocation = {};
  for (const [key, share] of Object.entries(DEFAULT_ALLOCATION))
    allocation[key] = number(
      `CONTEXT_BUDGET_${key.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase()}`,
      share,
      { min: 0, max: 1 },
    );
  return {
    mode: orchestratorMode(),
    llmFallback: ['auto', 'on', 'off'].includes(fallback) ? fallback : 'auto',
    llmTimeoutMs: number('CONTEXT_LLM_TIMEOUT_MS', 5000, { min: 500, max: 60000 }),
    minConfidence: number('CONTEXT_MIN_CONFIDENCE', 0.55, { min: 0, max: 1 }),
    continueThreshold: number('CONTEXT_CONTINUE_THRESHOLD', 0.5, { min: 0, max: 1 }),
    newTopicThreshold: number('CONTEXT_NEW_TOPIC_THRESHOLD', 0.15, { min: -1, max: 1 }),
    crossChatDocuments: flag('CONTEXT_CROSS_CHAT_DOCUMENTS', true),
    crossChatMemory: flag('CONTEXT_CROSS_CHAT_MEMORY', true),
    chartRetry: flag('CONTEXT_CHART_RETRY', true),
    maxTasks: number('CONTEXT_MAX_TASKS', 8, { min: 1, max: 50 }),
    maxMemories: number('CONTEXT_MAX_MEMORIES', 400, { min: 20, max: 5000 }),
    // Default input budget when the token budget manager is switched off (tokens).
    defaultInputTokens: number('CONTEXT_DEFAULT_INPUT_TOKENS', 3072, { min: 512, max: 131072 }),
    allocation,
    // Continuity model weights (resolver.js). Exposed so a deployment can tune them without code changes.
    weights: {
      elliptical: number('CONTEXT_W_ELLIPTICAL', 0.45),
      reference: number('CONTEXT_W_REFERENCE', 0.35),
      followUpOperation: number('CONTEXT_W_FOLLOWUP_OPERATION', 0.3),
      slotFit: number('CONTEXT_W_SLOT_FIT', 0.25),
      topicOverlap: number('CONTEXT_W_TOPIC_OVERLAP', 0.35),
      answersQuestion: number('CONTEXT_W_ANSWERS_QUESTION', 0.3),
      newTopicCue: number('CONTEXT_W_NEW_TOPIC_CUE', -0.6),
      selfContained: number('CONTEXT_W_SELF_CONTAINED', -0.4),
      intentShift: number('CONTEXT_W_INTENT_SHIFT', -0.2),
    },
  };
}

export const isOrchestratorOn = () => orchestratorMode() === 'on';
export const isOrchestratorActive = () => orchestratorMode() !== 'off';
