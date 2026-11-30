/**
 * Model roles: which installed local model does which job in the intelligence pipeline.
 *
 * Builds on the existing registry (services/modelRouter.js discoverModels → Ollama /api/tags + /api/show). A role
 * names a preferred tag; the tag is used only when Ollama reports it installed, local and declaring the capability
 * the role needs. Nothing is pulled, removed or replaced. Every default is configurable with MODEL_ROLE_<ROLE>
 * (e.g. MODEL_ROLE_ALTERNATE=qwen3:8b), and MODEL_ROLE_<ROLE>=off disables a role.
 *
 * Health is tracked per model in memory: latency of recent calls and recent failures. A model that failed
 * repeatedly in the last few minutes is skipped (circuit breaker) so a broken model does not slow every answer.
 * Disk size is reported as disk size, never as a runtime-memory estimate.
 */
import { discoverModels } from '../services/modelRouter.js';
import { isRemoteModel } from '../services/localModelPolicy.js';
import { listLoadedModels } from '../services/ollamaService.js';
import { config } from '../config.js';

export const ROLE_DEFAULTS = Object.freeze({
  chat: { tag: 'qwen3.5:9b', requires: ['completion'], purpose: 'Main conversational model and final synthesizer' },
  alternate: { tag: 'gemma4', requires: ['completion'], purpose: 'Second, independent candidate answer' },
  reasoning: { tag: 'deepseek-r1:8b', requires: ['completion'], purpose: 'Judge for complex or conflicting answers' },
  classifier: { tag: 'phi4-mini', requires: ['completion'], purpose: 'Lightweight intent classification / evaluation' },
  structured: { tag: 'granite4.2:8b', requires: ['completion'], purpose: 'Structured output and tool planning' },
  coding: { tag: 'qwen2.5-coder:14b', requires: ['completion'], purpose: 'Coding questions in chat' },
  codingAgent: { tag: 'devstral', requires: ['completion'], purpose: 'Coding implementation (Developer Studio)' },
  embedding: { tag: 'embeddinggemma', requires: ['embedding'], purpose: 'Document embeddings (see note: re-index required to switch)' },
});

const envName = (role) => `MODEL_ROLE_${role.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase()}`;

/** The configured tag for a role ('' when the role is turned off). */
export function configuredTag(role) {
  const fromEnv = process.env[envName(role)];
  if (fromEnv !== undefined) return /^(?:off|none|0)$/i.test(fromEnv.trim()) ? '' : fromEnv.trim();
  return ROLE_DEFAULTS[role]?.tag || '';
}

/** "gemma4" matches gemma4:latest or any gemma4:<variant>; "qwen3.5:9b" matches exactly that tag. */
export function matchesTag(modelId, tag) {
  if (!modelId || !tag) return false;
  const id = String(modelId).toLowerCase();
  const want = String(tag).toLowerCase();
  if (id === want || id === `${want}:latest`) return true;
  return !want.includes(':') && id.startsWith(`${want}:`);
}

// ---- health -------------------------------------------------------------------------------------------------
const FAILURE_WINDOW_MS = 5 * 60_000;
const MAX_RECENT_FAILURES = 2;
const health = new Map();
const entry = (model) => {
  if (!health.has(model)) health.set(model, { calls: 0, failures: [], latencies: [], lastError: null });
  return health.get(model);
};
export function recordModelSuccess(model, latencyMs) {
  if (!model) return;
  const item = entry(model);
  item.calls++;
  item.failures = [];
  if (Number.isFinite(latencyMs)) item.latencies = [...item.latencies.slice(-19), Math.round(latencyMs)];
}
export function recordModelFailure(model, error) {
  if (!model) return;
  const item = entry(model);
  item.calls++;
  item.failures = [...item.failures.filter((at) => Date.now() - at < FAILURE_WINDOW_MS), Date.now()];
  item.lastError = String(error?.message || error || 'failed').split('\n')[0].slice(0, 160);
}
export function isModelHealthy(model) {
  const item = health.get(model);
  if (!item) return true;
  return item.failures.filter((at) => Date.now() - at < FAILURE_WINDOW_MS).length < MAX_RECENT_FAILURES;
}
export function modelHealth(model) {
  const item = health.get(model);
  if (!item) return { calls: 0, healthy: true, avgLatencyMs: null, recentFailures: 0, lastError: null };
  const recent = item.failures.filter((at) => Date.now() - at < FAILURE_WINDOW_MS).length;
  return {
    calls: item.calls,
    healthy: recent < MAX_RECENT_FAILURES,
    avgLatencyMs: item.latencies.length
      ? Math.round(item.latencies.reduce((a, b) => a + b, 0) / item.latencies.length)
      : null,
    recentFailures: recent,
    lastError: item.lastError,
  };
}
export function resetModelHealth() {
  health.clear();
}

// ---- resolution ---------------------------------------------------------------------------------------------
/**
 * The installed model for a role, or null. `exclude` skips models already used (so two candidates differ).
 * Pure over `models` (the discoverModels() list) so it is testable without Ollama.
 */
export function resolveRoleFromModels(role, models, { exclude = [] } = {}) {
  const spec = ROLE_DEFAULTS[role];
  const tag = configuredTag(role);
  if (!spec || !tag) return null;
  const found = (Array.isArray(models) ? models : []).find(
    (item) =>
      matchesTag(item.id, tag) &&
      !isRemoteModel(item) &&
      !exclude.includes(item.id) &&
      spec.requires.every((cap) => (item.capabilities || []).includes(cap)) &&
      isModelHealthy(item.id),
  );
  return found?.id || null;
}

export async function resolveRole(role, { exclude = [], discover = discoverModels } = {}) {
  try {
    return resolveRoleFromModels(role, await discover(), { exclude });
  } catch {
    return null;
  }
}

/**
 * Resolve an ordered panel of distinct installed local models (default up to 3) for High/Very-High
 * complexity multi-model ensemble answering.
 *
 * Ordering strategy for small GPUs (6 GB VRAM):
 *   1. Fast/independent non-judge panel models run first (e.g. gemma4:e4b, qwen3.5:9b)
 *   2. The reasoning/judge model runs last among candidates (e.g. deepseek-r1:14b) so it is
 *      already resident in VRAM for the immediate comparative analysis pass (zero reload!).
 *   3. The final intelligent synthesizer (`primaryId`, e.g. qwen3:14b) is excluded from drafts
 *      when enough distinct panel models are installed, so it loads once at the end and stays hot.
 */
export function resolvePanelModels({
  installed = [],
  primaryId = '',
  alternateId = '',
  judgeId = '',
  configuredTags = null,
  maxCandidates = 3,
} = {}) {
  const CODER_RE = /coder|codellama|starcoder|codestral|codegemma|devstral/i;
  const eligible = (Array.isArray(installed) ? installed : []).filter(
    (item) =>
      item?.id &&
      !isRemoteModel(item) &&
      Array.isArray(item.capabilities) &&
      item.capabilities.includes('completion') &&
      isModelHealthy(item.id),
  );
  if (!eligible.length) return [];

  const envList =
    configuredTags ??
    String(process.env.ANSWER_MERGE_PANEL || '')
      .split(',')
      .map((tag) => tag.trim())
      .filter(Boolean);

  const picked = [];
  const seen = new Set(primaryId ? [primaryId] : []);
  const addMatch = (tag) => {
    if (!tag || picked.length >= maxCandidates) return;
    const found = eligible.find((item) => matchesTag(item.id, tag) && !seen.has(item.id));
    if (found) {
      seen.add(found.id);
      picked.push(found);
    }
  };

  for (const tag of envList) addMatch(tag);
  if (alternateId) addMatch(alternateId);
  if (judgeId) addMatch(judgeId);

  // Top up with remaining distinct non-coder completion models (smallest first) until maxCandidates is reached.
  if (picked.length < maxCandidates) {
    const rest = eligible
      .filter((item) => !seen.has(item.id) && !CODER_RE.test(`${item.id} ${item.family || ''}`))
      .sort((a, b) => (a.size || Number.MAX_SAFE_INTEGER) - (b.size || Number.MAX_SAFE_INTEGER));
    for (const item of rest) {
      if (picked.length >= maxCandidates) break;
      seen.add(item.id);
      picked.push(item);
    }
  }

  // Place the judge/reasoning model last among panel candidates so it stays hot in VRAM for the review pass.
  if (judgeId) {
    const judgeIdx = picked.findIndex((item) => item.id === judgeId);
    if (judgeIdx !== -1 && judgeIdx !== picked.length - 1) {
      const [judgeModel] = picked.splice(judgeIdx, 1);
      picked.push(judgeModel);
    }
  }
  return picked;
}

/** Status of every role for Settings / diagnostics: configured tag, the installed match, health, residency. */
export async function roleStatus({ discover = discoverModels, loaded = listLoadedModels } = {}) {
  let models = [];
  let resident = [];
  let available = true;
  try {
    models = await discover();
  } catch {
    available = false;
  }
  try {
    const list = await loaded();
    resident = (Array.isArray(list) ? list : list?.models || []).map((item) => item.name || item.model);
  } catch {
    resident = [];
  }
  const roles = Object.entries(ROLE_DEFAULTS).map(([role, spec]) => {
    const tag = configuredTag(role);
    const model = models.find((item) => matchesTag(item.id, tag));
    const resolved = resolveRoleFromModels(role, models);
    return {
      role,
      purpose: spec.purpose,
      configured: tag || null,
      envVariable: envName(role),
      installed: !!model,
      resolved,
      capabilities: model?.capabilities || [],
      contextWindow: model?.contextWindow ?? null,
      diskBytes: model?.size || null,
      loaded: !!model && resident.includes(model.id),
      health: model ? modelHealth(model.id) : null,
    };
  });
  const embedding = roles.find((item) => item.role === 'embedding');
  if (embedding)
    embedding.note = matchesTag(config.embeddingModel, embedding.configured || '')
      ? 'In use for document search.'
      : `Documents are indexed with ${config.embeddingModel}. Switching to ${embedding.configured} needs EMBEDDING_MODEL=${embedding.configured} and a full re-index, because vectors from different models cannot share one index.`;
  return { ollamaAvailable: available, roles };
}
