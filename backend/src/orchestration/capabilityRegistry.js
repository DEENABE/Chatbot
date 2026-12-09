/**
 * @module orchestration/capabilityRegistry
 * @description Central capability registry for adaptive multi-model orchestration.
 *
 * Extends the existing model registry (services/modelRouter.js `discoverModels` → Ollama /api/tags + /api/show,
 * services/modelRegistry.js snapshot, intelligence/modelRoles.js health) with *capability metadata*: per-model
 * scores (reasoning, coding, mathematics, tool use, instruction following, speed, extraction, writing), roles,
 * preferred uses and a cost tier. Every orchestrator model choice is made here, by scoring installed models against
 * a role's requirement vector — never by checking a query for keywords.
 *
 * Only what Ollama reports as installed, local and capable can be chosen. A static profile only adds metadata to an
 * installed model; unknown models get a profile derived from their family, name and size.
 */
import { discoverModels } from '../services/modelRouter.js';
import { isRemoteModel } from '../services/localModelPolicy.js';
import { listLoadedModels } from '../services/ollamaService.js';
import { isModelHealthy, matchesTag, modelHealth } from '../intelligence/modelRoles.js';
import { getCachedHardwareProfile, inferencePlanForHardware } from '../services/gpuProfile.js';
import { getOrchestrationConfig } from './config.js';

export const CAPABILITY_KEYS = Object.freeze([
  'reasoning',
  'coding',
  'mathematics',
  'toolUse',
  'instructionFollowing',
  'speed',
  'extraction',
  'writing',
]);

/**
 * Static capability profiles for the model families Chanakya ships with. Scores are 0-10 and relative to each
 * other; they describe what a model is good at, the orchestrator decides when that matters.
 */
export const MODEL_PROFILES = Object.freeze([
  {
    match: (id) => /^(?:hf\.co\/[^/]+\/)?(?:qwen[_-])?qwen3[:-]14b/i.test(id),
    roles: ['general', 'reasoning', 'planning', 'tools', 'synthesis'],
    capabilities: { reasoning: 9, coding: 8, mathematics: 9, toolUse: 9, instructionFollowing: 9, speed: 6, extraction: 8, writing: 9 },
    preferredFor: ['complex-general', 'planning', 'final-synthesis', 'tool-planning', 'verification'],
    costTier: 3,
  },
  {
    match: (id) => /^(?:hf\.co\/[^/]+\/)?(?:qwen[_-])?qwen3\.5[:_-]/i.test(id),
    roles: ['general', 'fast', 'classification', 'routing'],
    capabilities: { reasoning: 7, coding: 7, mathematics: 7, toolUse: 8, instructionFollowing: 8, speed: 8, extraction: 8, writing: 8 },
    preferredFor: ['fast-general', 'lightweight-reasoning', 'classification', 'routing', 'low-cost'],
    costTier: 2,
  },
  {
    match: (id) => /^(?:hf\.co\/[^/]+\/)?deepseek-r1/i.test(id),
    roles: ['reasoning', 'mathematics', 'verification'],
    capabilities: { reasoning: 10, coding: 7, mathematics: 10, toolUse: 4, instructionFollowing: 6, speed: 3, extraction: 6, writing: 6 },
    preferredFor: ['hard-reasoning', 'mathematics', 'aptitude', 'verification', 'logical-consistency'],
    costTier: 4,
    thinksInline: true,
  },
  {
    match: (id) => /^(?:hf\.co\/[^/]+\/)?(?:mistralai[_-])?devstral/i.test(id),
    roles: ['coding', 'software-engineering', 'tools'],
    capabilities: { reasoning: 7, coding: 9, mathematics: 6, toolUse: 9, instructionFollowing: 8, speed: 4, extraction: 7, writing: 6 },
    preferredFor: ['software-engineering', 'repository-analysis', 'coding-agent', 'implementation', 'tool-driven-coding'],
    costTier: 4,
  },
  {
    match: (id) => /^(?:hf\.co\/[^/]+\/)?(?:qwen[_-])?qwen2\.5-coder/i.test(id),
    roles: ['coding'],
    capabilities: { reasoning: 6, coding: 9, mathematics: 6, toolUse: 6, instructionFollowing: 7, speed: 5, extraction: 6, writing: 5 },
    preferredFor: ['code-generation', 'code-explanation', 'code-review', 'debugging'],
    costTier: 3,
  },
  {
    match: (id) => /^(?:hf\.co\/[^/]+\/)?(?:google[_-])?gemma[-]?4/i.test(id),
    roles: ['fast', 'classification', 'extraction'],
    capabilities: { reasoning: 6, coding: 5, mathematics: 5, toolUse: 6, instructionFollowing: 7, speed: 9, extraction: 8, writing: 7 },
    preferredFor: ['lightweight', 'classification', 'simple-extraction'],
    costTier: 1,
  },
  {
    match: (id) => /^(?:hf\.co\/[^/]+\/)?(?:ibm[_-])?granite[-]?4/i.test(id),
    roles: ['general', 'secondary', 'enterprise'],
    capabilities: { reasoning: 6, coding: 6, mathematics: 6, toolUse: 8, instructionFollowing: 8, speed: 7, extraction: 8, writing: 7 },
    preferredFor: ['enterprise-general', 'secondary-opinion', 'structured-output'],
    costTier: 2,
  },
  {
    match: (id) => /^(?:hf\.co\/[^/]+\/)?(?:microsoft[_-])?phi[-]?4-mini/i.test(id),
    roles: ['fallback', 'classification'],
    capabilities: { reasoning: 5, coding: 5, mathematics: 6, toolUse: 5, instructionFollowing: 6, speed: 10, extraction: 6, writing: 5 },
    preferredFor: ['lightweight-fallback'],
    costTier: 1,
  },
  {
    match: (id) => /^embeddinggemma/i.test(id),
    roles: ['embedding'],
    capabilities: {},
    preferredFor: ['embedding-generation'],
    costTier: 1,
    embeddingOnly: true,
  },
  {
    match: (id) => /^nomic-embed-text/i.test(id),
    roles: ['embedding'],
    capabilities: {},
    preferredFor: ['embedding-fallback', 'embedding-compatibility'],
    costTier: 1,
    embeddingOnly: true,
  },
]);

const GiB = 1024 ** 3;

/** A capability profile for a model with no static profile, derived from its name, family, size and declared caps. */
export function deriveProfile(model) {
  const id = String(model?.id || '');
  const text = `${id} ${model?.family || ''}`.toLowerCase();
  const caps = Array.isArray(model?.capabilities) ? model.capabilities : [];
  if (caps.includes('embedding') && !caps.includes('completion'))
    return { roles: ['embedding'], capabilities: {}, preferredFor: ['embedding-generation'], costTier: 1, embeddingOnly: true, derived: true };
  const size = Number(model?.size) || 0;
  const speed = !size ? 6 : size < 3 * GiB ? 9 : size < 6 * GiB ? 7 : size < 10 * GiB ? 5 : 3;
  const scale = !size ? 6 : size < 3 * GiB ? 5 : size < 6 * GiB ? 6 : size < 10 * GiB ? 7 : 8;
  const coder = /coder|codellama|starcoder|codestral|codegemma|devstral/.test(text);
  const reasoner = /\br1\b|-r1|reason|qwq|thinking/.test(text) || caps.includes('thinking');
  const capabilities = {
    reasoning: Math.min(10, scale + (reasoner ? 1 : 0)),
    coding: Math.min(10, coder ? scale + 2 : scale - 1),
    mathematics: Math.min(10, scale + (reasoner ? 1 : 0) - 1),
    toolUse: caps.includes('tools') ? scale : 3,
    instructionFollowing: coder ? scale - 1 : scale,
    speed,
    extraction: scale,
    writing: coder ? scale - 2 : scale,
  };
  return {
    roles: coder ? ['coding'] : reasoner ? ['general', 'reasoning'] : ['general'],
    capabilities,
    preferredFor: coder ? ['code-generation'] : ['general'],
    costTier: !size ? 2 : size < 3 * GiB ? 1 : size < 7 * GiB ? 2 : size < 10 * GiB ? 3 : 4,
    derived: true,
  };
}

export function profileFor(model) {
  const id = String(model?.id || '');
  const found = MODEL_PROFILES.find((p) => p.match(id));
  return found ? { ...found, derived: false } : deriveProfile(model);
}

/**
 * Role requirement vectors. `prefer` names the configured preference (config.models.<prefer>) that receives a
 * bonus, `requires` lists Ollama capabilities a model must declare.
 */
export const ROLE_REQUIREMENTS = Object.freeze({
  fast: { weights: { speed: 0.45, instructionFollowing: 0.3, reasoning: 0.25 }, prefer: 'fast', avoidInlineThinking: true },
  general: { weights: { reasoning: 0.35, instructionFollowing: 0.35, writing: 0.2, speed: 0.1 }, prefer: 'default' },
  classifier: { weights: { speed: 0.5, instructionFollowing: 0.3, extraction: 0.2 }, prefer: 'fast', avoidInlineThinking: true },
  planner: { weights: { reasoning: 0.35, instructionFollowing: 0.3, toolUse: 0.2, writing: 0.15 }, prefer: 'default' },
  reasoner: { weights: { reasoning: 0.5, mathematics: 0.3, instructionFollowing: 0.2 }, prefer: 'reasoning' },
  math: { weights: { mathematics: 0.55, reasoning: 0.4, instructionFollowing: 0.05 }, prefer: 'reasoning' },
  verifier: { weights: { reasoning: 0.5, mathematics: 0.25, instructionFollowing: 0.25 }, prefer: 'reasoning' },
  codingAgent: { weights: { coding: 0.5, toolUse: 0.25, reasoning: 0.25 }, prefer: 'coding' },
  coder: { weights: { coding: 0.65, instructionFollowing: 0.2, reasoning: 0.15 }, prefer: 'code' },
  reviewer: { weights: { coding: 0.55, reasoning: 0.35, instructionFollowing: 0.1 }, prefer: 'code' },
  analyst: { weights: { reasoning: 0.4, extraction: 0.3, instructionFollowing: 0.3 }, prefer: 'default' },
  researcher: { weights: { extraction: 0.35, reasoning: 0.35, instructionFollowing: 0.3 }, prefer: 'default' },
  extractor: { weights: { extraction: 0.5, speed: 0.3, instructionFollowing: 0.2 }, prefer: 'light', avoidInlineThinking: true },
  synthesizer: { weights: { writing: 0.35, instructionFollowing: 0.35, reasoning: 0.3 }, prefer: 'default', avoidInlineThinking: true },
  secondary: { weights: { reasoning: 0.35, instructionFollowing: 0.35, toolUse: 0.3 }, prefer: 'secondary' },
  tools: { weights: { toolUse: 0.6, instructionFollowing: 0.4 }, prefer: 'default', requires: ['tools'] },
  fallback: { weights: { speed: 0.6, instructionFollowing: 0.4 }, prefer: 'fallback' },
  embedding: { weights: {}, prefer: 'embedding', requires: ['embedding'], embedding: true },
});

// How much a model's cost tier counts against it, by request tier: simple work favours cheap/fast models,
// expert work pays for capability.
const COST_WEIGHT = Object.freeze({ SIMPLE: 0.45, MEDIUM: 0.25, COMPLEX: 0.08, EXPERT: 0 });
const PREFERENCE_BONUS = 1.0;
const RESIDENT_BONUS = 0.3;
// Models that always reason inline (<think>…) are slow first-token streamers: poor finalizers / fast responders.
const INLINE_THINKING_PENALTY = 1.5;

/**
 * Build registry entries from discovered models (pure: no I/O, testable).
 * @param {Array} models discoverModels() output
 * @param {{loaded?: string[], hardware?: object|null, cfg?: object, healthy?: (id:string)=>boolean}} [options]
 */
export function buildCapabilityRegistry(
  models = [],
  { loaded = [], hardware = null, cfg = getOrchestrationConfig(), healthy = isModelHealthy } = {},
) {
  // An explicit ORCHESTRATOR_MEMORY_BUDGET_GB wins over detection; otherwise the same per-model budget the existing
  // router uses (gpuProfile.inferencePlanForHardware) decides which models fit this machine right now.
  let budget = cfg?.resources?.memoryBudgetBytes || null;
  if (!budget && hardware) {
    try {
      budget = inferencePlanForHardware(hardware, { contextWindow: 8192 }).modelBudgetBytes || null;
    } catch {
      budget = null;
    }
  }
  const resident = new Set((Array.isArray(loaded) ? loaded : []).map(String));
  const entries = (Array.isArray(models) ? models : [])
    .filter((m) => m?.id && !isRemoteModel(m))
    .map((m) => {
      const profile = profileFor(m);
      const caps = Array.isArray(m.capabilities) ? [...m.capabilities] : [];
      const completion = caps.includes('completion') && !profile.embeddingOnly;
      const scores = {};
      for (const key of CAPABILITY_KEYS) scores[key] = Number(profile.capabilities?.[key]) || 0;
      return {
        id: m.id,
        family: m.family || null,
        sizeBytes: Number(m.size) || 0,
        contextWindow: m.contextWindow ?? null,
        ollamaCapabilities: caps,
        capabilities: scores,
        roles: [...profile.roles],
        preferredFor: [...profile.preferredFor],
        costTier: profile.costTier,
        derivedProfile: profile.derived === true,
        thinksInline: profile.thinksInline === true,
        completion,
        embedding: caps.includes('embedding') || profile.embeddingOnly === true,
        tools: caps.includes('tools'),
        thinking: caps.includes('thinking'),
        vision: caps.includes('vision'),
        resident: resident.has(m.id),
        healthy: healthy(m.id),
        fitsMemory: !budget || !m.size || m.size <= budget,
      };
    });
  return { builtAt: Date.now(), cfg, memoryBudgetBytes: budget, models: entries };
}

/** Score one registry entry for a role (higher is better), or -Infinity if it cannot serve the role. */
export function scoreModelForRole(entry, role, { tier = 'MEDIUM', cfg = getOrchestrationConfig(), prefer = null } = {}) {
  const spec = ROLE_REQUIREMENTS[role];
  if (!spec || !entry) return -Infinity;
  if (spec.embedding) {
    if (!entry.embedding) return -Infinity;
  } else if (!entry.completion) return -Infinity;
  if ((spec.requires || []).some((cap) => !entry.ollamaCapabilities.includes(cap))) return -Infinity;
  if (!entry.healthy) return -Infinity;
  let score = 0;
  for (const [key, weight] of Object.entries(spec.weights)) score += weight * (entry.capabilities[key] || 0);
  score -= (COST_WEIGHT[tier] ?? COST_WEIGHT.MEDIUM) * (entry.costTier || 2);
  const preferredTag = prefer || cfg.models?.[spec.prefer];
  if (preferredTag && matchesTag(entry.id, preferredTag)) score += PREFERENCE_BONUS;
  if (spec.avoidInlineThinking && entry.thinksInline) score -= INLINE_THINKING_PENALTY;
  if (entry.resident) score += RESIDENT_BONUS;
  if (!entry.fitsMemory) score -= 3;
  return Number(score.toFixed(3));
}

/**
 * The best installed model for a role, with an ordered fallback chain.
 * @returns {{id:string, role:string, score:number, fallbacks:string[], reason:string}|null}
 */
export function selectModelForRole(registry, role, { tier = 'MEDIUM', exclude = [], prefer = null, cfg } = {}) {
  const config = cfg || registry?.cfg || getOrchestrationConfig();
  const excluded = new Set((exclude || []).filter(Boolean));
  const ranked = (registry?.models || [])
    .map((entry) => ({ entry, score: scoreModelForRole(entry, role, { tier, cfg: config, prefer }) }))
    .filter((r) => Number.isFinite(r.score))
    .sort((a, b) => b.score - a.score || a.entry.sizeBytes - b.entry.sizeBytes);
  const usable = ranked.filter((r) => !excluded.has(r.entry.id));
  const top = usable[0] || null;
  if (!top) return null;
  return {
    id: top.entry.id,
    role,
    score: top.score,
    fallbacks: usable.slice(1, 4).map((r) => r.entry.id),
    reason: `${role} → ${top.entry.id} (score ${top.score}; ${top.entry.preferredFor.slice(0, 2).join(', ') || 'general'})`,
  };
}

export function registryEntry(registry, id) {
  return (registry?.models || []).find((m) => m.id === id || matchesTag(m.id, id)) || null;
}

// ---- cached live registry -----------------------------------------------------------------------------------
let cachedRegistry = null;
const REGISTRY_TTL_MS = 30_000;

/** Live registry over the installed Ollama models (cached 30s; health is re-read on every call). */
export async function getCapabilityRegistry({
  refresh = false,
  discover = discoverModels,
  loaded = listLoadedModels,
  hardware = undefined,
} = {}) {
  const now = Date.now();
  if (!refresh && cachedRegistry && now - cachedRegistry.at < REGISTRY_TTL_MS && discover === discoverModels) {
    return refreshHealth(cachedRegistry.registry);
  }
  const models = await discover();
  let resident = [];
  try {
    const list = await loaded();
    resident = (Array.isArray(list) ? list : list?.models || []).map((item) => item?.name || item?.model).filter(Boolean);
  } catch {
    resident = [];
  }
  let hw = hardware;
  if (hw === undefined) {
    try {
      hw = getCachedHardwareProfile();
    } catch {
      hw = null;
    }
  }
  const registry = buildCapabilityRegistry(models, { loaded: resident, hardware: hw });
  if (discover === discoverModels) cachedRegistry = { at: now, registry };
  return registry;
}

function refreshHealth(registry) {
  return { ...registry, models: registry.models.map((m) => ({ ...m, healthy: isModelHealthy(m.id) })) };
}

export function resetCapabilityRegistryCache() {
  cachedRegistry = null;
}

/** Public, UI-safe view of the registry (no prompts, no paths). */
export function describeRegistry(registry) {
  return (registry?.models || []).map((m) => ({
    id: m.id,
    role: m.roles,
    capabilities: m.capabilities,
    contextWindow: m.contextWindow,
    preferredFor: m.preferredFor,
    costTier: m.costTier,
    completion: m.completion,
    embedding: m.embedding,
    tools: m.tools,
    thinking: m.thinking,
    resident: m.resident,
    fitsMemory: m.fitsMemory,
    derivedProfile: m.derivedProfile,
    health: modelHealth(m.id),
  }));
}
