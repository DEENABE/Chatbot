/**
 * @module optimization/ResponseCache
 * @description Offline, context-aware Exact + Semantic Response Cache.
 *
 * Pipeline:
 *   Query -> Normalize -> Eligibility Check -> Exact Cache -> Semantic Cache (token + trigram cosine)
 *     - HIT  -> return cached response immediately (<2ms, 0 LLM calls, 0 tokens!)
 *     - MISS -> execute local Ollama -> store result if eligible
 *
 * Safety rules (NEVER cached or served from cache):
 *   - tool calls / computer actions
 *   - images / screen captures
 *   - multi-turn history (context-dependent conversations)
 *   - user-specific sensitive info / secrets / MEMORY_QA / CONVERSATION greetings
 *   - time-sensitive queries (today, now, current, latest, weather, price, time, date, news)
 *   - regenerate === true requests
 *   - multi-model complex advisory generations
 *   - answers that are empty, errored, or refusals
 */
import { createHash } from 'node:crypto';
import { containsSecret } from '../memory/validation.js';
import { getOptimizationConfig, isFeatureEnabled } from './config.js';
import { CANONICAL_INTENTS as I } from './IntentTaxonomy.js';
import { offlineSemanticSimilarity } from './MemoryRouter.js';

const TIME_SENSITIVE_RE =
  /\b(?:today|tonight|tomorrow|yesterday|right\s+now|currently|current\s+(?:time|date|price|weather|status|rate|news|version)|latest\s+(?:news|price|update|release)|what\s+(?:time|day|date)\s+is\s+it|weather|stock\s+price|exchange\s+rate|live\s+score|this\s+(?:morning|afternoon|evening|week|month))\b/i;

const PERSONAL_SENSITIVE_RE =
  /\b(?:my\s+(?:password|token|secret|key|ssn|bank|salary|address|phone|email|name|role|project)|remember\s+that|forget\s+my)\b/i;

const UNCACHEABLE_INTENTS = new Set([
  I.CONVERSATION,
  I.MEMORY_QA,
  I.WINDOWS_ACTION,
  I.FILE_OPERATION,
]);

const REFUSAL_OR_ERROR_RE =
  /^(?:error:|execution\s+blocked|the\s+model\s+returned\s+an\s+empty\s+reply|i\s+could\s+not\s+retrieve)/i;

const CACHE_VERSION = 'v1';

const FILLER_PREFIX_RE =
  /^(?:please\s+|kindly\s+|can\s+you\s+(?:please\s+)?|could\s+you\s+(?:please\s+)?|would\s+you\s+(?:please\s+)?|tell\s+me\s+|explain\s+(?:to\s+me\s+)?)/i;

/** Normalize query text for exact and semantic cache matching. */
export function normalizeCacheQuery(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/['’`]/g, '')
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Strip polite conversational wrappers for semantic cache comparison. */
function canonicalSemanticForm(text) {
  let s = normalizeCacheQuery(text);
  for (let i = 0; i < 2; i++) {
    const stripped = s.replace(FILLER_PREFIX_RE, '').trim();
    if (stripped.length >= 4 && stripped !== s) s = stripped;
    else break;
  }
  return s;
}

/** Check whether a request is safe and eligible for caching. */
export function isCacheEligible({
  query = '',
  intent = I.GENERAL_QA,
  hasTools = false,
  hasImages = false,
  hasScreenCapture = false,
  historyLength = 0,
  regenerate = false,
  verificationMode = 'none',
  answerMode = null,
} = {}) {
  if (!isFeatureEnabled('responseCache')) return false;
  if (hasTools || hasImages || hasScreenCapture || regenerate) return false;
  if (historyLength > 0) return false; // Multi-turn context changes answers
  if (UNCACHEABLE_INTENTS.has(intent)) return false;
  if (verificationMode === 'multi_model') return false;
  if (answerMode === 'hybrid') return false;

  const q = String(query || '').trim();
  if (q.length < 6 || q.length > 2000) return false;
  if (TIME_SENSITIVE_RE.test(q) || PERSONAL_SENSITIVE_RE.test(q) || containsSecret(q)) {
    return false;
  }
  return true;
}

/** Build a stable context signature so cached entries NEVER bleed across users, models, docs, or profiles. */
export function buildContextSignature({
  userId = '',
  model = '',
  thinking = true,
  thinkingLevel = null,
  agentProfile = 'default',
  docScopeIds = [],
  memoryHash = 'empty',
  intent = I.GENERAL_QA,
} = {}) {
  const sortedDocs = Array.isArray(docScopeIds) ? [...docScopeIds].sort().join(',') : '';
  const levelKey =
    typeof thinkingLevel === 'string' && thinkingLevel
      ? thinkingLevel.toLowerCase()
      : thinking === false
        ? 'low'
        : 'medium';
  return createHash('sha256')
    .update(
      JSON.stringify({
        v: CACHE_VERSION,
        u: String(userId || ''),
        m: String(model || ''),
        t: Boolean(thinking),
        tl: levelKey,
        p: String(agentProfile || 'default'),
        i: String(intent || ''),
        d: sortedDocs,
        mem: String(memoryHash || 'empty'),
      }),
    )
    .digest('hex')
    .slice(0, 24);
}

export class ResponseCache {
  #exact = new Map(); // exactKey -> entry
  #bySignature = new Map(); // contextSig -> Set<exactKey>
  #stats = { exactHits: 0, semanticHits: 0, misses: 0, sets: 0, evictions: 0 };

  #exactKey(normalizedQuery, contextSignature) {
    return createHash('sha256')
      .update(`${contextSignature}:${normalizedQuery}`)
      .digest('hex')
      .slice(0, 32);
  }

  #deleteEntry(key) {
    const existing = this.#exact.get(key);
    if (!existing) return;
    this.#exact.delete(key);
    const bucket = this.#bySignature.get(existing.contextSignature);
    if (bucket) {
      bucket.delete(key);
      if (!bucket.size) this.#bySignature.delete(existing.contextSignature);
    }
  }

  #isExpired(entry, now) {
    return !entry || now >= entry.expiresAt;
  }

  /**
   * Look up a cached response (Exact first, then offline Semantic match within the same context signature).
   */
  get({ query, contextSignature, now = Date.now() } = {}) {
    if (!isFeatureEnabled('responseCache') || !query || !contextSignature) {
      return null;
    }
    const cfg = getOptimizationConfig().cache;
    const norm = normalizeCacheQuery(query);
    if (!norm) return null;

    // 1. Exact cache lookup
    const key = this.#exactKey(norm, contextSignature);
    const exactEntry = this.#exact.get(key);
    if (exactEntry) {
      if (this.#isExpired(exactEntry, now)) {
        this.#deleteEntry(key);
      } else {
        // Refresh LRU position
        this.#exact.delete(key);
        this.#exact.set(key, exactEntry);
        exactEntry.hits += 1;
        this.#stats.exactHits += 1;
        return {
          hit: true,
          cacheType: 'exact',
          similarity: 1.0,
          answer: exactEntry.answer,
          sources: exactEntry.sources,
          model: exactEntry.model,
          confidence: exactEntry.confidence,
        };
      }
    }

    // 2. Semantic cache lookup (scoped strictly to the identical contextSignature!)
    const bucket = this.#bySignature.get(contextSignature);
    if (bucket && bucket.size > 0) {
      const qCanon = canonicalSemanticForm(query);
      let best = null;
      let bestSim = 0;

      for (const candidateKey of [...bucket]) {
        const entry = this.#exact.get(candidateKey);
        if (this.#isExpired(entry, now)) {
          this.#deleteEntry(candidateKey);
          continue;
        }
        // Fast exact match after stripping polite prefixes ("Can you explain what DNS is?" vs "What is DNS?")
        const sim =
          qCanon === entry.canonicalQuery
            ? 0.99
            : Math.max(
                offlineSemanticSimilarity(norm, entry.normalizedQuery),
                offlineSemanticSimilarity(qCanon, entry.canonicalQuery),
              );
        if (sim >= cfg.semanticThreshold && sim > bestSim) {
          bestSim = sim;
          best = entry;
        }
      }

      if (best) {
        this.#exact.delete(best.key);
        this.#exact.set(best.key, best);
        best.hits += 1;
        this.#stats.semanticHits += 1;
        return {
          hit: true,
          cacheType: 'semantic',
          similarity: Number(bestSim.toFixed(3)),
          answer: best.answer,
          sources: best.sources,
          model: best.model,
          confidence: best.confidence,
        };
      }
    }

    this.#stats.misses += 1;
    return null;
  }

  /**
   * Store a verified response in the cache.
   */
  set({
    query,
    answer,
    contextSignature,
    userId = '',
    model = '',
    sources = [],
    confidence = 0.9,
    ttlMs = null,
    now = Date.now(),
  } = {}) {
    if (!isFeatureEnabled('responseCache') || !query || !contextSignature) return false;
    const cfg = getOptimizationConfig().cache;
    const cleanAnswer = String(answer || '').trim();
    if (
      cleanAnswer.length < cfg.minAnswerLength ||
      REFUSAL_OR_ERROR_RE.test(cleanAnswer) ||
      containsSecret(cleanAnswer)
    ) {
      return false;
    }

    const norm = normalizeCacheQuery(query);
    if (!norm) return false;
    const key = this.#exactKey(norm, contextSignature);

    if (this.#exact.has(key)) {
      this.#deleteEntry(key);
    } else if (this.#exact.size >= cfg.maxEntries) {
      const oldestKey = this.#exact.keys().next().value;
      if (oldestKey) {
        this.#deleteEntry(oldestKey);
        this.#stats.evictions += 1;
      }
    }

    const entry = {
      key,
      userId: String(userId || ''),
      contextSignature,
      normalizedQuery: norm,
      canonicalQuery: canonicalSemanticForm(query),
      answer: cleanAnswer,
      sources: Array.isArray(sources) ? sources : [],
      model: String(model || ''),
      confidence: Number(confidence) || 0.9,
      createdAt: now,
      expiresAt: now + (Number(ttlMs) > 0 ? Number(ttlMs) : cfg.ttlMs),
      hits: 0,
    };

    this.#exact.set(key, entry);
    if (!this.#bySignature.has(contextSignature)) {
      this.#bySignature.set(contextSignature, new Set());
    }
    this.#bySignature.get(contextSignature).add(key);
    this.#stats.sets += 1;
    return true;
  }

  /** Invalidate all cached entries for a specific user (call on memory/document/preference change). */
  invalidateUser(userId) {
    const uid = String(userId || '');
    for (const [key, entry] of [...this.#exact.entries()]) {
      if (entry.userId === uid) this.#deleteEntry(key);
    }
  }

  /** Clear entire response cache. */
  clear() {
    this.#exact.clear();
    this.#bySignature.clear();
    this.#stats = { exactHits: 0, semanticHits: 0, misses: 0, sets: 0, evictions: 0 };
  }

  stats() {
    const totalLookups = this.#stats.exactHits + this.#stats.semanticHits + this.#stats.misses;
    return {
      size: this.#exact.size,
      ...this.#stats,
      hitRate: totalLookups
        ? Number((((this.#stats.exactHits + this.#stats.semanticHits) / totalLookups) * 100).toFixed(1))
        : 0,
    };
  }
}

export const responseCache = new ResponseCache();
