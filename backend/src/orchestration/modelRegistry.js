/**
 * @module orchestration/modelRegistry
 * @description The centralized model registry: one entry per routing role (four generation models and two
 * embedding models), built from the routing configuration and validated against what Ollama actually has.
 *
 * Nothing here assumes a model is installed. Each role resolves to the first configured tag that Ollama lists
 * (`/api/tags`), else to an installed model of the same family; a role with neither is reported as missing and
 * the router falls back to another role's model (routingPolicy.resolveRoutingDecision). Loaded/unloaded status and
 * VRAM come from `/api/ps`. All requests go through ollamaService, so the localhost-only transport policy holds.
 *
 * Entry shape:
 *   { id, kind: 'generation'|'embedding', label, ollamaName, configuredTags, role, supportedTasks, context,
 *     generation, available, status: 'loaded'|'unloaded'|'missing', priority, timeoutMs, resources, active? }
 */
import { config } from '../config.js';
import { listLoadedModels } from '../services/ollamaService.js';
import { getCapabilityRegistry, registryEntry } from './capabilityRegistry.js';
import { getRoutingConfig } from './config.js';
import { MODEL_ROLES, resolveRoleModel } from './routingPolicy.js';

const ROLE_TEXT = Object.freeze({
  primary_model: 'Primary general model: conversation, explanations, general coding, the main answer and final synthesis',
  technical_model: 'General technical specialist: technical analysis, architecture, complex instructions, design review',
  reasoning_model: 'Advanced reasoning: complex reasoning, mathematics, logic, multi-step problems, independent verification',
  light_model: 'Lightweight worker: classification, extraction, short summaries, simple structured tasks',
  embedding_primary: 'Primary embedding model: document embeddings, RAG, semantic memory, knowledge-base search',
  embedding_alternative: 'Alternative embedding model: second backend, benchmarking, separate collections',
});

const sameTag = (a, b) => {
  const norm = (t) => String(t || '').trim().toLowerCase().replace(/:latest$/, '');
  return norm(a) === norm(b);
};

function residentInfo(loaded, id) {
  const hit = (loaded || []).find((m) => sameTag(m?.name || m?.model, id));
  if (!hit) return null;
  return { sizeBytes: Number(hit.size) || null, vramBytes: Number(hit.size_vram) || 0, expiresAt: hit.expires_at || null, contextLength: hit.context_length || null };
}

/**
 * Build the registry view.
 * @param {object} registry  capability registry (installed models), from getCapabilityRegistry()
 * @param {Array}  loaded    Ollama /api/ps models
 */
export function buildModelRegistry(registry, loaded = [], { routing = getRoutingConfig(), keepAlive = config.ollamaKeepAlive, activeEmbedding = config.embeddingModel } = {}) {
  const entries = [];
  for (const role of MODEL_ROLES) {
    const def = routing.roles[role];
    const resolved = resolveRoleModel(registry, role, { routing });
    const entry = resolved ? registryEntry(registry, resolved) : null;
    const exact = Boolean(resolved && def.tags.some((t) => sameTag(t, resolved)));
    const res = resolved ? residentInfo(loaded, resolved) : null;
    entries.push({
      id: role,
      kind: 'generation',
      label: def.label,
      ollamaName: resolved || null,
      configuredTags: [...def.tags],
      matchedBy: resolved ? (exact ? 'configured-tag' : 'model-family') : null,
      role: ROLE_TEXT[role],
      supportedTasks: [...def.tasks],
      context: { numCtx: def.numCtx, modelContextWindow: entry?.contextWindow ?? null },
      generation: { temperature: def.temperature, keepAlive: role === 'primary_model' ? keepAlive : routing.specialistKeepAlive, thinking: Boolean(entry?.thinking) },
      available: Boolean(resolved) && entry?.healthy !== false,
      status: !resolved ? 'missing' : res ? 'loaded' : 'unloaded',
      priority: def.priority,
      timeoutMs: def.timeoutMs,
      resources: {
        sizeBytes: entry?.sizeBytes || null,
        large: Boolean(entry?.sizeBytes && entry.sizeBytes >= routing.largeModelBytes),
        fitsMemory: entry ? entry.fitsMemory !== false : null,
        loadedVramBytes: res?.vramBytes ?? null,
        loadedSizeBytes: res?.sizeBytes ?? null,
      },
    });
  }
  for (const [role, def] of Object.entries(routing.embeddings || {})) {
    const entry = (registry?.models || []).find((m) => m.embedding && sameTag(m.id, def.tag)) || null;
    const res = entry ? residentInfo(loaded, entry.id) : null;
    entries.push({
      id: role,
      kind: 'embedding',
      label: def.label,
      ollamaName: entry?.id || null,
      configuredTags: [def.tag],
      matchedBy: entry ? 'configured-tag' : null,
      role: ROLE_TEXT[role],
      supportedTasks: [...def.tasks],
      context: { modelContextWindow: entry?.contextWindow ?? null },
      generation: null, // embedding models never generate chat text
      available: Boolean(entry),
      active: sameTag(def.tag, activeEmbedding),
      status: !entry ? 'missing' : res ? 'loaded' : 'unloaded',
      priority: def.priority,
      timeoutMs: null,
      resources: { sizeBytes: entry?.sizeBytes || null, large: false, fitsMemory: true, loadedVramBytes: res?.vramBytes ?? null, loadedSizeBytes: res?.sizeBytes ?? null },
    });
  }
  return entries;
}

/**
 * Compare the registry with the installed models: which roles resolved to their configured tag, which fell back
 * to another installed model of the family, which are missing, and whether the active embedding model exists.
 */
export function validateModelRegistry(entries, { activeEmbedding = config.embeddingModel } = {}) {
  const missing = entries.filter((e) => e.status === 'missing').map((e) => ({ role: e.id, configured: e.configuredTags[0] }));
  const familyMatches = entries.filter((e) => e.matchedBy === 'model-family').map((e) => ({ role: e.id, using: e.ollamaName, configured: e.configuredTags[0] }));
  const embeddingIds = entries.filter((e) => e.kind === 'embedding' && e.available).map((e) => e.ollamaName);
  const activeEmbeddingInstalled = embeddingIds.some((id) => sameTag(id, activeEmbedding)) || entries.some((e) => e.kind === 'embedding' && e.active && e.available);
  const warnings = [];
  if (!entries.some((e) => e.id === 'primary_model' && e.available)) warnings.push('The primary model is not installed: every request will use the best other installed chat model.');
  for (const m of missing) warnings.push(`${m.role}: ${m.configured} is not installed${m.role.startsWith('embedding') ? '' : '; its tasks fall back to another role'}.`);
  if (!activeEmbeddingInstalled) warnings.push(`The active embedding model ${activeEmbedding} is not installed: document search will fail until it is pulled.`);
  return {
    ok: missing.filter((m) => !m.role.startsWith('embedding')).length === 0 && activeEmbeddingInstalled,
    generationAvailable: entries.filter((e) => e.kind === 'generation' && e.available).length,
    missing,
    familyMatches,
    activeEmbedding,
    activeEmbeddingInstalled,
    warnings,
  };
}

/** Live registry + validation (Ollama /api/tags via the capability registry, /api/ps for loaded models). */
export async function getModelRegistry({ refresh = false, getRegistry = getCapabilityRegistry, listLoaded = listLoadedModels } = {}) {
  const [registry, loaded] = await Promise.all([getRegistry({ refresh }), listLoaded().catch(() => [])]);
  const models = buildModelRegistry(registry, loaded);
  return { models, validation: validateModelRegistry(models), memoryBudgetBytes: registry?.memoryBudgetBytes ?? null };
}
