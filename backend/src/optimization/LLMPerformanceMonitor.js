/**
 * @module optimization/LLMPerformanceMonitor
 * @description Per-request LLM & pipeline performance telemetry recorder.
 *
 * Captures and aggregates:
 *   requestId, intent, complexity, model,
 *   inputTokens, outputTokens, totalTokens,
 *   retrievedChunks, selectedChunks, memoryTokens, toolTokens,
 *   ttftMs, generationMs, tokensPerSecond, cacheHit, verification
 *
 * Maintains a bounded in-memory ring buffer (500 records) for fast dashboard queries
 * under GET /api/stats/llm and writes best-effort rows into the existing SQLite `usage_log` table.
 */
import { getDb } from '../db/connection.js';
import { isFeatureEnabled } from './config.js';

const MAX_RECORDS = 500;

export class LLMPerformanceMonitor {
  #records = [];
  #totals = {
    requests: 0,
    cacheHits: 0,
    verifications: 0,
    llmCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    memoryTokens: 0,
    toolTokens: 0,
    retrievedChunks: 0,
    selectedChunks: 0,
    ttftSumMs: 0,
    ttftCount: 0,
    generationSumMs: 0,
    tpsSum: 0,
    tpsCount: 0,
  };
  #byIntent = new Map();
  #byModel = new Map();
  #byComplexity = new Map();

  /**
   * Record one completed request's telemetry.
   *
   * @param {object} entry
   */
  record(entry = {}) {
    if (!isFeatureEnabled('telemetry')) return null;

    const inputTokens = Math.max(0, Math.round(Number(entry.inputTokens) || 0));
    const outputTokens = Math.max(0, Math.round(Number(entry.outputTokens) || 0));
    const totalTokens = Math.max(0, Math.round(Number(entry.totalTokens) || inputTokens + outputTokens));
    const ttftMs = Math.max(0, Math.round(Number(entry.ttftMs) || 0));
    const generationMs = Math.max(0, Math.round(Number(entry.generationMs) || 0));
    const tokensPerSecond =
      Number.isFinite(Number(entry.tokensPerSecond)) && Number(entry.tokensPerSecond) >= 0
        ? Number(Number(entry.tokensPerSecond).toFixed(2))
        : generationMs > 0 && outputTokens > 0
          ? Number(((outputTokens / generationMs) * 1000).toFixed(2))
          : 0;

    const record = {
      requestId: String(entry.requestId || ''),
      timestamp: new Date().toISOString(),
      intent: String(entry.intent || 'GENERAL_QA'),
      complexity: String(entry.complexity || 'NORMAL'),
      model: entry.model ? String(entry.model) : null,
      inputTokens,
      outputTokens,
      totalTokens,
      retrievedChunks: Math.max(0, Math.round(Number(entry.retrievedChunks) || 0)),
      selectedChunks: Math.max(0, Math.round(Number(entry.selectedChunks) || 0)),
      memoryTokens: Math.max(0, Math.round(Number(entry.memoryTokens) || 0)),
      toolTokens: Math.max(0, Math.round(Number(entry.toolTokens) || 0)),
      historyTokens: Math.max(0, Math.round(Number(entry.historyTokens) || 0)),
      systemTokens: Math.max(0, Math.round(Number(entry.systemTokens) || 0)),
      documentTokens: Math.max(0, Math.round(Number(entry.documentTokens) || 0)),
      ttftMs,
      generationMs,
      tokensPerSecond,
      cacheHit: Boolean(entry.cacheHit),
      cacheType: entry.cacheType || null,
      verification: Boolean(entry.verification),
      verificationMode: entry.verificationMode || 'none',
      llmCalls: Math.max(0, Math.round(Number(entry.llmCalls ?? (entry.cacheHit ? 0 : 1)))),
      numCtx: Number.isFinite(Number(entry.numCtx)) ? Number(entry.numCtx) : null,
      numPredict: Number.isFinite(Number(entry.numPredict)) ? Number(entry.numPredict) : null,
    };

    this.#records.push(record);
    if (this.#records.length > MAX_RECORDS) this.#records.shift();

    // Update rolling aggregates
    this.#totals.requests += 1;
    if (record.cacheHit) this.#totals.cacheHits += 1;
    if (record.verification) this.#totals.verifications += 1;
    this.#totals.llmCalls += record.llmCalls;
    this.#totals.inputTokens += record.inputTokens;
    this.#totals.outputTokens += record.outputTokens;
    this.#totals.totalTokens += record.totalTokens;
    this.#totals.memoryTokens += record.memoryTokens;
    this.#totals.toolTokens += record.toolTokens;
    this.#totals.retrievedChunks += record.retrievedChunks;
    this.#totals.selectedChunks += record.selectedChunks;
    if (record.ttftMs > 0) {
      this.#totals.ttftSumMs += record.ttftMs;
      this.#totals.ttftCount += 1;
    }
    this.#totals.generationSumMs += record.generationMs;
    if (record.tokensPerSecond > 0) {
      this.#totals.tpsSum += record.tokensPerSecond;
      this.#totals.tpsCount += 1;
    }

    this.#bumpGroup(this.#byIntent, record.intent, record);
    if (record.model) this.#bumpGroup(this.#byModel, record.model, record);
    this.#bumpGroup(this.#byComplexity, record.complexity, record);

    // Best-effort persistence to existing `usage_log` table (non-fatal)
    this.#persistUsageLog(entry.userId, record, entry.questionPreview);

    return record;
  }

  #bumpGroup(map, key, rec) {
    const g = map.get(key) || {
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      llmCalls: 0,
      cacheHits: 0,
      ttftSumMs: 0,
    };
    g.requests += 1;
    g.inputTokens += rec.inputTokens;
    g.outputTokens += rec.outputTokens;
    g.totalTokens += rec.totalTokens;
    g.llmCalls += rec.llmCalls;
    if (rec.cacheHit) g.cacheHits += 1;
    g.ttftSumMs += rec.ttftMs;
    map.set(key, g);
  }

  #persistUsageLog(userId, rec, questionPreview = '') {
    try {
      const db = getDb();
      db.prepare(
        `INSERT INTO usage_log (user_id, model, prompt_tokens, completion_tokens, total_tokens, latency_ms, question)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        userId || null,
        rec.model || (rec.cacheHit ? 'cache' : 'direct'),
        rec.inputTokens,
        rec.outputTokens,
        rec.totalTokens,
        rec.generationMs || rec.ttftMs,
        String(questionPreview || '').slice(0, 120) || null,
      );
    } catch {
      // Never impact chat availability on telemetry DB error
    }
  }

  /** Return recent request telemetry records (newest first). */
  recent(limit = 50) {
    const cap = Math.max(1, Math.min(MAX_RECORDS, Number(limit) || 50));
    return this.#records.slice(-cap).reverse();
  }

  /** Aggregate performance summary for internal dashboard (/api/stats/llm). */
  summary() {
    const n = this.#totals.requests;
    const formatMap = (map) =>
      Object.fromEntries(
        [...map.entries()].map(([k, v]) => [
          k,
          {
            requests: v.requests,
            avgInputTokens: Math.round(v.inputTokens / v.requests),
            avgOutputTokens: Math.round(v.outputTokens / v.requests),
            avgTotalTokens: Math.round(v.totalTokens / v.requests),
            avgTtftMs: Math.round(v.ttftSumMs / v.requests),
            llmCalls: v.llmCalls,
            cacheHitRate: Number(((v.cacheHits / v.requests) * 100).toFixed(1)),
          },
        ]),
      );

    return {
      totalRequests: n,
      totalLlmCalls: this.#totals.llmCalls,
      totalInputTokens: this.#totals.inputTokens,
      totalOutputTokens: this.#totals.outputTokens,
      totalTokens: this.#totals.totalTokens,
      avgInputTokens: n ? Math.round(this.#totals.inputTokens / n) : 0,
      avgOutputTokens: n ? Math.round(this.#totals.outputTokens / n) : 0,
      avgTotalTokens: n ? Math.round(this.#totals.totalTokens / n) : 0,
      avgMemoryTokens: n ? Math.round(this.#totals.memoryTokens / n) : 0,
      avgToolTokens: n ? Math.round(this.#totals.toolTokens / n) : 0,
      avgTtftMs: this.#totals.ttftCount
        ? Math.round(this.#totals.ttftSumMs / this.#totals.ttftCount)
        : 0,
      avgGenerationMs: n ? Math.round(this.#totals.generationSumMs / n) : 0,
      avgTokensPerSecond: this.#totals.tpsCount
        ? Number((this.#totals.tpsSum / this.#totals.tpsCount).toFixed(2))
        : 0,
      cacheHits: this.#totals.cacheHits,
      cacheHitRate: n ? Number(((this.#totals.cacheHits / n) * 100).toFixed(1)) : 0,
      verificationRate: n ? Number(((this.#totals.verifications / n) * 100).toFixed(1)) : 0,
      byIntent: formatMap(this.#byIntent),
      byModel: formatMap(this.#byModel),
      byComplexity: formatMap(this.#byComplexity),
    };
  }

  /** Reset in-memory telemetry (for tests/benchmarks). */
  reset() {
    this.#records = [];
    for (const k of Object.keys(this.#totals)) this.#totals[k] = 0;
    this.#byIntent.clear();
    this.#byModel.clear();
    this.#byComplexity.clear();
  }
}

export const llmPerformanceMonitor = new LLMPerformanceMonitor();
