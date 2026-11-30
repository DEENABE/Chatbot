/**
 * @module orchestration/telemetry
 * @description Structured execution telemetry for orchestrated requests. Records ids, workflow, complexity, models,
 * timings, token counts, retries, fallbacks and outcomes — never prompts, answers, documents or user text.
 */
import { getOrchestrationConfig } from './config.js';

export class OrchestrationTelemetry {
  constructor({ maxRecords } = {}) {
    this.maxRecords = maxRecords || getOrchestrationConfig().telemetry.maxRecords;
    this.records = [];
  }

  /** Build a record from a run (only metadata) and store it. */
  record(run) {
    const calls = Array.isArray(run.calls) ? run.calls : [];
    const ok = calls.filter((c) => c.ok);
    const sum = (key) => ok.reduce((s, c) => s + (Number(c[key]) || 0), 0);
    const rec = {
      requestId: run.requestId || null,
      at: new Date().toISOString(),
      workflow: run.workflow,
      complexity: run.complexity,
      tier: run.tier,
      domain: run.domain || null,
      analyzer: run.analyzerSource || 'deterministic',
      modelsUsed: [...new Set(ok.map((c) => c.model))],
      modelsPlanned: run.modelsPlanned || [],
      durationMs: run.durationMs,
      tasks: run.tasks ?? 0,
      failedTasks: run.failedTasks ?? 0,
      skippedTasks: run.skippedTasks ?? 0,
      parallelTasks: run.parallelTasks ?? 0,
      peakParallel: run.scheduler?.peakParallel ?? 0,
      deferredForMemory: run.scheduler?.deferredForMemory ?? 0,
      deduplicated: run.scheduler?.deduplicated ?? 0,
      modelCalls: calls.length,
      failedCalls: calls.filter((c) => !c.ok).length,
      retries: calls.filter((c) => !c.ok && c.error === 'transient').length,
      fallbacks: ok.filter((c) => c.fallbackFrom).length,
      escalations: run.escalations ?? 0,
      steps: run.steps ?? calls.length,
      verification: run.verification || 'not-required',
      verificationLoops: run.verificationLoops ?? 0,
      tokens: { prompt: sum('promptTokens'), output: sum('outputTokens') },
      modelLoadMs: sum('loadMs'),
      web: run.web || null,
      rag: run.rag || null,
      outcome: run.outcome || 'ok',
    };
    this.records.push(rec);
    if (this.records.length > this.maxRecords) this.records.splice(0, this.records.length - this.maxRecords);
    if (getOrchestrationConfig().telemetry.log)
      console.log(
        `[orchestrator] ${rec.requestId || '-'} ${rec.workflow} c=${rec.complexity}/${rec.tier} models=${rec.modelsUsed.join(',') || '-'} tasks=${rec.tasks} failed=${rec.failedTasks} peak=${rec.peakParallel} verify=${rec.verification} ${rec.durationMs}ms ${rec.outcome}`,
      );
    return rec;
  }

  recent(limit = 50) {
    return this.records.slice(-Math.max(1, Math.min(limit, this.records.length || 1))).reverse();
  }

  summary() {
    const byWorkflow = {};
    const byTier = {};
    for (const r of this.records) {
      const w = (byWorkflow[r.workflow] ||= { count: 0, avgMs: 0, failed: 0 });
      w.avgMs = Math.round((w.avgMs * w.count + r.durationMs) / (w.count + 1));
      w.count++;
      if (r.outcome !== 'ok') w.failed++;
      const t = (byTier[r.tier] ||= { count: 0, avgMs: 0 });
      t.avgMs = Math.round((t.avgMs * t.count + r.durationMs) / (t.count + 1));
      t.count++;
    }
    return { total: this.records.length, byWorkflow, byTier };
  }

  clear() {
    this.records = [];
  }
}

export const orchestrationTelemetry = new OrchestrationTelemetry();
