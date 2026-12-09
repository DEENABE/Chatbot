/**
 * A small in-memory cache with a time limit per entry and a cap on entries (least recently used
 * entries go first). Identical lookups that arrive while one is already running share it instead
 * of each hitting the database ("single flight"): at 9:30 when everyone asks for today's attendance,
 * the database answers each distinct question once.
 *
 * Access checks run before the cache is consulted, so a cached record is only ever returned to
 * someone who is allowed to see it.
 */
export class TtlCache {
  constructor({ maxEntries = 1000, now = () => Date.now() } = {}) {
    this.maxEntries = maxEntries;
    this.now = now;
    this.entries = new Map();
    this.inflight = new Map();
  }

  get(key) {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expires <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, entry); // most recently used moves to the end
    return entry.value;
  }

  set(key, value, ttlMs) {
    if (!(ttlMs > 0)) return;
    this.entries.delete(key);
    this.entries.set(key, { value, expires: this.now() + ttlMs, storedAt: this.now() });
    while (this.entries.size > this.maxEntries) this.entries.delete(this.entries.keys().next().value);
  }

  /** Seconds since `key` was stored, or null. */
  age(key) {
    const entry = this.entries.get(key);
    return entry ? Math.round((this.now() - entry.storedAt) / 1000) : null;
  }

  /** @returns {Promise<{ value: any, cached: boolean }>} */
  async getOrLoad(key, ttlMs, loader) {
    const hit = this.get(key);
    if (hit !== undefined) return { value: hit, cached: true };
    if (this.inflight.has(key)) return { value: await this.inflight.get(key), cached: false };
    const loading = Promise.resolve()
      .then(loader)
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, loading);
    const value = await loading;
    this.set(key, value, ttlMs);
    return { value, cached: false };
  }

  clear() {
    this.entries.clear();
  }
}
