/**
 * @module orchestration/telemetry
 * @description Structured execution telemetry for orchestrated requests. Records ids, workflow, complexity, models,
 * timings, token counts, retries, fallbacks and outcomes — never prompts, answers, documents or user text.
 */
import { getOrchestrationConfig } from './config.js';

/** Per-model aggregates of a run's calls: calls, ok, total/max latency, load time, tokens, errors. */
export function perModelStats(calls = []) {
  const by = new Map();
  for (const c of calls) {
    if (!c?.model) continue;
    const m = by.get(c.model) || { model: c.model, calls: 0, ok: 0, ms: 0, maxMs: 0, loadMs: 0, outputTokens: 0, errors: [] };
    m.calls++;
    m.ms += Number(c.ms) || 0;
    m.maxMs = Math.max(m.maxMs, Number(c.ms) || 0);
    if (c.ok) {
      m.ok++;
      m.loadMs += Number(c.loadMs) || 0;
      m.outputTokens += Number(c.outputTokens) || 0;
    } else if (c.error) m.errors.push(String(c.error).slice(0, 40));
    by.set(c.model, m);
  }
  return [...by.values()];
}

const short = (id) => String(id || '').replace(/^hf\.co\/[^/]+\//, '').replace(/-GGUF/i, '');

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
      kind: 'orchestrated',
      mode: run.mode || null,
      score: run.score ?? null,
      taskType: run.taskType || null,
      intent: run.intent || null,
      selectedModels: run.selectedModels || run.modelsPlanned || [],
      executedModels: [...new Set(ok.map((c) => c.model))],
      verifierModel: run.verifierModel || null,
      synthesisModel: run.synthesisModel || null,
      perModel: perModelStats(calls),
      fallbackReasons: [
        ...(run.routingFallbacks || []),
        ...ok.filter((c) => c.fallbackFrom).map((c) => `${short(c.fallbackFrom)} failed → ${short(c.model)}`),
      ].slice(0, 10),
      errors: calls.filter((c) => !c.ok).map((c) => ({ model: c.model, label: c.label, error: c.error })).slice(0, 10),
      verificationKind: run.verificationKind || null,
      vram: run.vram || null,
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
        `[orchestrator] ${rec.requestId || '-'} ${rec.mode ? `mode=${rec.mode} score=${rec.score} task=${rec.taskType} ` : ''}${rec.workflow} c=${rec.complexity}/${rec.tier} selected=${rec.selectedModels.map(short).join(',') || '-'} executed=${rec.modelsUsed.map(short).join(',') || '-'} calls=${rec.modelCalls} tasks=${rec.tasks} failed=${rec.failedTasks} peak=${rec.peakParallel} verify=${rec.verification}${rec.verificationKind ? `(${rec.verificationKind})` : ''} ${rec.durationMs}ms ${rec.outcome}${rec.fallbackReasons.length ? ` fallback=${rec.fallbackReasons.join('; ')}` : ''}`,
      );
    return rec;
  }

  /**
   * A routed turn that did not need the multi-model engine (FAST, SMART without verification, router fallback).
   * Metadata only: ids, mode, score, models, timings, tokens — never the prompt or the answer.
   */
  recordDecision(d) {
    const rec = {
      requestId: d.requestId || null,
      at: new Date().toISOString(),
      kind: 'single',
      mode: d.mode || null,
      score: d.score ?? null,
      taskType: d.taskType || null,
      intent: d.intent || null,
      domain: d.domain || null,
      selectedModels: (d.selectedModels || []).filter(Boolean),
      executedModels: (d.executedModels || []).filter(Boolean),
      perModel: (d.executedModels || []).filter(Boolean).map((model) => ({
        model,
        calls: d.calls ?? 1,
        ok: d.ok === false ? 0 : 1,
        ms: d.modelMs ?? null,
        maxMs: d.modelMs ?? null,
        loadMs: d.loadMs ?? null,
        outputTokens: d.outputTokens ?? null,
        errors: d.error ? [String(d.error).slice(0, 60)] : [],
      })),
      fallbackReasons: (d.fallbackReasons || []).filter(Boolean).slice(0, 10),
      errors: d.error ? [{ error: String(d.error).slice(0, 120) }] : [],
      workflow: d.workflow || 'DIRECT',
      complexity: d.complexity ?? null,
      tier: d.tier || null,
      domainLabel: undefined,
      modelsUsed: (d.executedModels || []).filter(Boolean),
      modelsPlanned: (d.selectedModels || []).filter(Boolean),
      durationMs: d.durationMs ?? null,
      firstTokenMs: d.firstTokenMs ?? null,
      modelCalls: d.calls ?? (d.executedModels || []).length,
      verification: d.verification || 'not-required',
      tokens: { prompt: d.promptTokens ?? null, output: d.outputTokens ?? null },
      modelLoadMs: d.loadMs ?? null,
      vram: d.vram || null,
      outcome: d.outcome || 'ok',
    };
    delete rec.domainLabel;
    this.records.push(rec);
    if (this.records.length > this.maxRecords) this.records.splice(0, this.records.length - this.maxRecords);
    if (getOrchestrationConfig().telemetry.log)
      console.log(
        `[router] ${rec.requestId || '-'} mode=${rec.mode || '-'} score=${rec.score ?? '-'} task=${rec.taskType || '-'} intent=${rec.intent || '-'} selected=${rec.selectedModels.map(short).join(',') || '-'} executed=${rec.executedModels.map(short).join(',') || '-'} calls=${rec.modelCalls} verify=${rec.verification} ${rec.durationMs ?? '-'}ms${rec.modelLoadMs ? ` load=${rec.modelLoadMs}ms` : ''}${rec.tokens.output ? ` out=${rec.tokens.output}tok` : ''}${rec.vram ? ` vram=${rec.vram.usedMiB}/${rec.vram.totalMiB}MiB` : ''} ${rec.outcome}${rec.fallbackReasons.length ? ` fallback=${rec.fallbackReasons.join('; ')}` : ''}`,
      );
    return rec;
  }

  recent(limit = 50) {
    return this.records.slice(-Math.max(1, Math.min(limit, this.records.length || 1))).reverse();
  }

  summary() {
    const byWorkflow = {};
    const byTier = {};
    const byMode = {};
    for (const r of this.records) {
      if (r.mode) {
        const m = (byMode[r.mode] ||= { count: 0, avgMs: 0, avgModels: 0 });
        m.avgMs = Math.round((m.avgMs * m.count + (Number(r.durationMs) || 0)) / (m.count + 1));
        m.avgModels = Number(((m.avgModels * m.count + (r.executedModels?.length || 0)) / (m.count + 1)).toFixed(2));
        m.count++;
      }
      const w = (byWorkflow[r.workflow] ||= { count: 0, avgMs: 0, failed: 0 });
      w.avgMs = Math.round((w.avgMs * w.count + r.durationMs) / (w.count + 1));
      w.count++;
      if (r.outcome !== 'ok') w.failed++;
      const t = (byTier[r.tier] ||= { count: 0, avgMs: 0 });
      t.avgMs = Math.round((t.avgMs * t.count + r.durationMs) / (t.count + 1));
      t.count++;
    }
    return { total: this.records.length, byWorkflow, byTier, byMode };
  }

  clear() {
    this.records = [];
  }
}

export const orchestrationTelemetry = new OrchestrationTelemetry();
