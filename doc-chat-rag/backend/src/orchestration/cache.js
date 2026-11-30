/**
 * @module orchestration/cache
 * @description Small TTL + LRU cache for orchestration metadata (query analyses, LLM classifications, web search
 * results). Keys always include a version and the context that changes the value; answers and other
 * user-specific outputs are never cached here (the existing ResponseCache owns answer caching).
 */
import { createHash } from 'node:crypto';

export const CACHE_VERSION = 'orch-v1';

export function cacheKey(...parts) {
  return createHash('sha256')
    .update([CACHE_VERSION, ...parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p ?? null)))].join('␟'))
    .digest('hex')
    .slice(0, 40);
}

export class TtlCache {
  constructor({ maxEntries = 300, ttlMs = 10 * 60_000, now = () => Date.now() } = {}) {
    this.maxEntries = maxEntries;
    this.ttlMs = ttlMs;
    this.now = now;
    this.map = new Map();
    this.hits = 0;
    this.misses = 0;
  }

  get(key) {
    const item = this.map.get(key);
    if (!item) {
      this.misses++;
      return undefined;
    }
    if (this.now() > item.expiresAt) {
      this.map.delete(key);
      this.misses++;
      return undefined;
    }
    // LRU: re-insert on access.
    this.map.delete(key);
    this.map.set(key, item);
    this.hits++;
    return item.value;
  }

  set(key, value, ttlMs = this.ttlMs) {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, { value, expiresAt: this.now() + ttlMs });
    while (this.map.size > this.maxEntries) this.map.delete(this.map.keys().next().value);
    return value;
  }

  clear() {
    this.map.clear();
    this.hits = 0;
    this.misses = 0;
  }

  stats() {
    return { entries: this.map.size, hits: this.hits, misses: this.misses };
  }
}

export const analysisCache = new TtlCache({ maxEntries: 500, ttlMs: 15 * 60_000 });
export const classificationCache = new TtlCache({ maxEntries: 300, ttlMs: 30 * 60_000 });
export const webSearchCache = new TtlCache({ maxEntries: 100, ttlMs: 10 * 60_000 });
