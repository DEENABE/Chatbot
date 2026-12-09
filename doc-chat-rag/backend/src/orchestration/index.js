/**
 * @module orchestration
 * @description Adaptive Multi-Model Orchestrator — public interface.
 *
 *   Query → analyzeQuery → (capabilities, complexity, resources) → selectWorkflow → routeQuery (models)
 *         → createPlan → executePlan (parallel where independent, sequential where dependent)
 *         → verifyResult (independent model, bounded revise loop) → synthesizeResult (one streamed answer)
 *
 * Simple requests never come here: DIRECT / RAG_ANSWER / TOOL_EXECUTION / DOCUMENT_GENERATION keep the existing
 * single-model streaming path (and its tool permissions / document engine). The orchestrator is transport-agnostic
 * (no Express here), so chat, document Q&A, the coding agent, the Windows agent and report generation can reuse it.
 */
import { streamChat, unloadModel } from '../services/ollamaService.js';
import { getCachedHardwareProfile, readLiveGpuMetrics } from '../services/gpuProfile.js';
import { getOrchestrationConfig } from './config.js';
import { getCapabilityRegistry, registryEntry, selectModelForRole, describeRegistry } from './capabilityRegistry.js';
import { analyzeQuery as analyze, analyzeQueryDeterministic, mergeLlmClassification, parseLlmClassification, analyzerPrompt } from './queryAnalyzer.js';
import { routeQuery as route, publicRoute } from './modelRouter.js';
import { createPlan as plan } from './planner.js';
import { executePlan as execute, resultsDigest } from './executor.js';
import { verifyAndRevise, verifyResult as verify } from './verifier.js';
import { synthesizeResult as synthesize } from './synthesizer.js';
import { ResourceScheduler, memoryBudgetFromHardware } from './scheduler.js';
import { createModelClient, extractJson } from './modelClient.js';
import { normalizeEvidence } from './context.js';
import { retrieveWebEvidence, webAvailable } from './webRetrieval.js';
import { orchestrationTelemetry } from './telemetry.js';
import { SINGLE_MODEL_WORKFLOWS, WORKFLOWS as W } from './workflows.js';
import { classificationCache, cacheKey } from './cache.js';
import { normalizeThinkingLevel } from '../services/thinkingLevel.js';
import { publicRoutingDecision } from './routingPolicy.js';

export { WORKFLOWS, WORKFLOW_DEFINITIONS, selectWorkflow } from './workflows.js';
export { getOrchestrationConfig, complexityTier } from './config.js';
export { analyzeQueryDeterministic } from './queryAnalyzer.js';
export { describeRegistry, getCapabilityRegistry } from './capabilityRegistry.js';
export { orchestrationTelemetry } from './telemetry.js';
export { createToolGateway } from './toolGateway.js';
export {
  decideRouting,
  validateRoutingDecision,
  parseRoutingDecision,
  fallbackRoutingDecision,
  resolveRoutingDecision,
  publicRoutingDecision,
  modelLabel,
  decisionMode,
  setComplexityClassifier,
  EXECUTION_MODES,
} from './routingPolicy.js';

/**
 * Per-mode limits for a routed run: model calls (MAX_WORKFLOW_STEPS), verification loops and parallel models.
 * FAST never reaches the orchestrator; SMART = solve + verify (+ one revise/re-check) + synthesis; MULTI = two
 * specialists + synthesis; EXPERT = up to three specialists + one cross-verification + synthesis.
 */
export function applyModeLimits(cfg, route) {
  if (!route?.mode) return cfg;
  const n = Math.max(1, (route.workers || []).length);
  const loops = route.mode === 'SMART' ? Math.min(cfg.maxVerificationLoops, 1) : 0;
  const steps = { FAST: 1, SMART: 1 + (1 + 2 * loops) + 1, MULTI: n + 1, EXPERT: n + (route.verifier ? 1 : 0) + 1 }[route.mode] || cfg.maxWorkflowSteps;
  return {
    ...cfg,
    maxWorkflowSteps: Math.max(2, Math.min(cfg.maxWorkflowSteps, steps)),
    maxVerificationLoops: loops,
    maxParallelModels: Math.max(1, Math.min(cfg.maxParallelModels, (route.allowedModels || []).length || 1)),
  };
}

export class OrchestrationUnavailableError extends Error {
  constructor(message = 'Multi-model orchestration produced no usable result.') {
    super(message);
    this.code = 'ORCHESTRATION_UNAVAILABLE';
  }
}

/** True when the analysis calls for the multi-model engine (and it is enabled). */
export function isOrchestratedWorkflow(analysis, cfg = getOrchestrationConfig()) {
  return Boolean(cfg.enabled && cfg.multiModel && analysis && !SINGLE_MODEL_WORKFLOWS.has(analysis.workflow) && analysis.multiModelRequired);
}

/** UI/provenance-safe subset of an analysis (no query text). */
export function publicAnalysis(analysis) {
  if (!analysis) return null;
  return {
    complexity: analysis.complexity,
    tier: analysis.tier,
    domain: analysis.domain,
    intent: analysis.intent,
    workflow: analysis.workflow,
    multiModel: analysis.multiModelRequired,
    verification: analysis.verificationRequired,
    planning: analysis.planningRequired,
    rag: analysis.rag?.scopes || [],
    freshness: analysis.freshnessRequired,
    coding: analysis.codingTask || null,
    confidence: analysis.confidence,
    source: analysis.source,
    ...(analysis.routing ? { routing: publicRoutingDecision(analysis.routing) } : {}),
  };
}

const PHASE_LABELS = Object.freeze({
  analyzing: 'Analyzing request',
  planning: 'Planning tasks',
  researching: 'Searching current sources',
  checking: 'Using document knowledge',
  working: 'Working on the request',
  verifying: 'Verifying answer',
  revising: 'Refining the answer',
  finalizing: 'Preparing final response',
});

/** Only fixed, model-free labels ever reach the UI. */
export function safeStatus(phase, text) {
  const allowed = /^(?:Running \d+ tasks|Working on the request)$/;
  return { phase, label: allowed.test(String(text || '')) ? text : PHASE_LABELS[phase] || 'Thinking' };
}

export class AdaptiveOrchestrator {
  constructor({ chat = streamChat, getRegistry = getCapabilityRegistry, hardware = () => getCachedHardwareProfile(), telemetry = orchestrationTelemetry, web = retrieveWebEvidence, unload, liveGpu } = {}) {
    this.chat = chat;
    // Releasing specialists talks to Ollama, so it is only on by default for the real model transport.
    this.unload = unload !== undefined ? unload : chat === streamChat ? unloadModel : null;
    // VRAM in use while the specialists are loaded (nvidia-smi; null on CPU-only hosts and in tests).
    this.liveGpu = liveGpu !== undefined ? liveGpu : chat === streamChat ? readLiveGpuMetrics : null;
    this.getRegistry = getRegistry;
    this.hardware = hardware;
    this.telemetry = telemetry;
    this.web = web;
  }

  /** A classifier callable for the analyzer: the registry's best 'classifier' model, JSON reply, short timeout. */
  classifierFor(registry, { signal } = {}) {
    const pick = selectModelForRole(registry, 'classifier', { tier: 'SIMPLE' });
    if (!pick) return null;
    const entry = registryEntry(registry, pick.id);
    const cfg = getOrchestrationConfig();
    return async (messages, { timeoutMs = cfg.timeouts.analyzerMs } = {}) => {
      const timeout = AbortSignal.timeout(timeoutMs);
      const res = await this.chat({
        model: pick.id,
        messages,
        options: { temperature: 0, num_predict: cfg.tokens.analyzer, num_ctx: 4096 },
        ...(entry?.thinking ? { think: false } : {}),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        onToken: () => {},
        firstOutputTimeoutMs: timeoutMs,
        idleTimeoutMs: timeoutMs,
      });
      return extractJson(res?.text);
    };
  }

  /** analyzeQuery(query, context) — deterministic, with LLM refinement for borderline cases when a registry is given. */
  async analyzeQuery(query, context = {}) {
    let classify = context.classify;
    if (!classify && context.registry) classify = this.classifierFor(context.registry, { signal: context.signal }) || undefined;
    return analyze(query, { ...context, classify });
  }

  /** Re-check a deterministic analysis with the LLM classifier (used by chat inside the inference gate). */
  async refineAnalysis(analysis, query, context = {}) {
    const cfg = getOrchestrationConfig();
    if (!analysis || cfg.analyzer.llm === 'off' || analysis.toolRequired || analysis.caps?.length) return analysis;
    const borderline = analysis.confidence < cfg.analyzer.minConfidence && analysis.complexity >= 3 && analysis.complexity <= 7;
    if (cfg.analyzer.llm !== 'always' && !borderline) return analysis;
    const registry = context.registry || (await this.getRegistry());
    const classify = this.classifierFor(registry, { signal: context.signal });
    if (!classify) return analysis;
    const key = cacheKey('llm-classification', String(query || '').trim().toLowerCase());
    let llm = classificationCache.get(key);
    if (llm === undefined) {
      try {
        llm = parseLlmClassification(await classify(analyzerPrompt(query)));
      } catch {
        llm = null;
      }
      classificationCache.set(key, llm);
    }
    return llm ? mergeLlmClassification(analysis, llm, context, cfg) : analysis;
  }

  routeQuery(analysis, { registry } = {}) {
    return route(analysis, { registry });
  }

  createPlan(query, analysis, options = {}) {
    return plan(query, analysis, options);
  }

  executePlan(planned, ctx) {
    return execute(planned, ctx);
  }

  verifyResult(args) {
    return verify(args);
  }

  synthesizeResult(args) {
    return synthesize(args);
  }

  /**
   * Run a full adaptive workflow and stream the final answer.
   * @param {object} o
   * @param {string} o.query
   * @param {Array} [o.baseMessages] the chat prompt as the single-model answer would receive it (persona, rules, RAG context)
   * @param {Array} [o.history]
   * @param {Array} [o.documents] retrieved RAG sources ({text, filename, score})
   * @param {object} [o.analysis] precomputed analysis (else analysed here)
   * @param {object} [o.context] analyzer context
   * @param {AbortSignal} [o.signal]
   * @param {object} [o.baseOptions] Ollama options of the routed request
   * @param {string} [o.keepAlive]
   * @param {boolean} [o.thinking]
   * @param {boolean} [o.grounded] strict document grounding in the final answer
   * @param {object} [o.toolGateway]
   * @param {(text:string)=>void} o.onToken
   * @param {(status:{phase:string,label:string})=>void} [o.onStatus]
   */
  async run(o) {
    const configured = getOrchestrationConfig();
    const effort = normalizeThinkingLevel(o.thinkingLevel, o.thinking === false ? 'low' : 'medium');
    const registry = o.registry || (await this.getRegistry());
    const analysis = o.analysis || (await this.analyzeQuery(o.query, { ...(o.context || {}), registry, signal: o.signal }));
    const routed = this.routeQuery(analysis, { registry });
    // A routed request (FAST/SMART/MULTI/EXPERT) is held to its mode's model-call budget.
    const baseCfg = applyModeLimits(configured, routed);
    const allowed = Array.isArray(routed.allowedModels) ? routed.allowedModels : null;
    const inPlan = (id) => !allowed || allowed.includes(id);
    const cfg =
      effort === 'high'
        ? {
            ...baseCfg,
            tokens: {
              ...baseCfg.tokens,
              worker: Math.min(2048, Math.round(baseCfg.tokens.worker * 1.3)),
              verifier: Math.min(1200, Math.round(baseCfg.tokens.verifier * 1.25)),
              planner: Math.min(1200, Math.round(baseCfg.tokens.planner * 1.2)),
              thinkingHeadroom: Math.min(2048, Math.round(baseCfg.tokens.thinkingHeadroom * 1.35)),
            },
          }
        : baseCfg;
    const started = Date.now();
    const calls = [];
    const status = (phase, text) => {
      if (cfg.status) o.onStatus?.(safeStatus(phase, text));
    };
    status('analyzing');
    let hardware = null;
    try {
      hardware = this.hardware();
    } catch {
      hardware = null;
    }
    const scheduler = new ResourceScheduler({
      maxParallelModels: cfg.maxParallelModels,
      perModelParallel: cfg.resources.perModelParallel,
      memoryBudgetBytes: memoryBudgetFromHardware(hardware, cfg.resources.memoryBudgetBytes),
      minFreeMemoryBytes: cfg.resources.minFreeMemoryBytes,
      sizeOf: (id) => registryEntry(registry, id)?.sizeBytes || 0,
      maxLargeConcurrent: cfg.routing?.maxLargeConcurrent ?? null,
      largeModelBytes: cfg.routing?.largeModelBytes ?? null,
    });
    const deadline = AbortSignal.timeout(cfg.timeouts.workflowMs);
    const workflowSignal = o.signal ? AbortSignal.any([o.signal, deadline]) : deadline;
    const client = createModelClient({
      chat: this.chat,
      scheduler,
      registry,
      cfg,
      userSignal: o.signal,
      workflowSignal,
      baseOptions: o.baseOptions || {},
      keepAlive: o.keepAlive,
      // The model that writes the final answer stays warm; specialists loaded for this request are released sooner.
      keepAliveFor: allowed ? (id) => (id === routed.finalizer ? o.keepAlive : cfg.routing?.specialistKeepAlive || o.keepAlive) : null,
      timeoutFor: allowed ? (id) => roleTimeout(cfg, routed, id) : null,
      onCall: (rec) => calls.push(rec),
    });

    const evidence = {
      documents: normalizeEvidence(o.documents || [], { kind: 'document', labelPrefix: 'Source' }),
      web: [],
      tools: [],
    };
    if (evidence.documents.length) status('checking');

    // Freshness-aware retrieval (WEB_RAG_VERIFY / HYBRID or any analysis that needs current information).
    let web = null;
    if (analysis.freshnessRequired) {
      if (webAvailable(cfg)) status('researching');
      try {
        web = await this.web(o.query, { cfg, signal: workflowSignal });
      } catch (error) {
        if (o.signal?.aborted) throw error;
        web = { available: webAvailable(cfg), ok: false, evidence: [], sources: [], error: String(error?.message || error).slice(0, 120) };
      }
      evidence.web = normalizeEvidence(web.evidence || [], { kind: 'web', labelPrefix: 'Web' }).map((e, i) => ({ ...e, label: web.evidence[i]?.label || e.label }));
    }

    // Document groups for per-document/section analysis.
    const groups = [];
    for (const e of evidence.documents) {
      let g = groups.find((x) => x.title === e.title);
      if (!g) groups.push((g = { title: e.title, ids: [] }));
      g.ids.push(e.id);
    }

    const plannerPick = allowed ? null : selectModelForRole(registry, 'planner', { tier: analysis.tier, exclude: [routed.planner] });
    if (routed.planner && analysis.planningRequired) status('planning');
    const planned = await this.createPlan(o.query, analysis, {
      route: routed,
      generate: client.generate,
      cfg,
      tools: o.toolGateway?.available ? o.toolGateway.autoExecutableTools() : [],
      evidenceGroups: groups,
      plannerFallbacks: plannerPick ? [plannerPick.id] : [],
    });

    const executed = await this.executePlan(planned, {
      question: o.query,
      analysis,
      route: routed,
      registry,
      generate: client.generate,
      remainingSteps: client.remainingSteps,
      evidence,
      history: o.history || [],
      toolGateway: o.toolGateway || null,
      signal: workflowSignal,
      userId: o.userId,
      cfg,
      onStatus: status,
    });

    // Sampled once the specialists have run (peak residency), read when the record is written.
    const vramProbe = this.liveGpu ? Promise.resolve().then(() => this.liveGpu()).catch(() => null) : null;

    // ---- verification --------------------------------------------------------------------------------------
    const ok = executed.ordered.filter((r) => r.ok && r.text);
    const modelResults = ok.filter((r) => r.type !== 'static_check' && r.type !== 'tool');
    const conflict = Object.values(executed.consensus || {}).some((c) => c.conflict);
    let verification = { status: 'not-required' };
    // MULTI has no judge: a disagreement is handed to the synthesis as a note instead of a second checking model.
    const judgeOnConflict = routed.mode ? routed.judgeAllowed === true : true;
    const wantsVerification = analysis.verificationRequired || (conflict && judgeOnConflict);
    const needsVerification = wantsVerification && modelResults.length > 0 && client.remainingSteps() > 1 && (!allowed || Boolean(routed.verifier));
    if (wantsVerification && !needsVerification) {
      // Never claim a check that did not happen.
      verification = {
        status: 'incomplete',
        reason: !modelResults.length ? 'no specialist result to verify' : allowed && !routed.verifier ? 'no independent verifier model available' : 'model-call budget reached',
        loops: 0,
      };
    }
    if (needsVerification) {
      const allEvidence = [...evidence.web, ...evidence.documents, ...evidence.tools];
      const kind = analysis.workflow === W.WEB_RAG_VERIFY || analysis.workflow === W.HYBRID
        ? (evidence.web.length ? 'web' : 'general')
        : analysis.codingRequired
          ? 'code'
          : analysis.mathRequired || analysis.workflow === W.DATA_ANALYSIS
            ? 'math'
            : analysis.documentsRequired
              ? 'documents'
              : 'general';
      // The result that carries the answer, and who may revise it.
      const primaryTypes = ['implementation', 'calculation', 'reasoning', 'web_research', 'code_review', 'comparison', 'analysis'];
      const solo = [W.REASON_VERIFY, W.WEB_RAG_VERIFY, W.CODE_REVIEW, W.DATA_ANALYSIS, W.SPECIALIST_VERIFY].includes(analysis.workflow) ||
        (analysis.codingRequired && modelResults.some((r) => r.type === 'implementation'));
      const target = solo
        ? [...modelResults].reverse().find((r) => primaryTypes.includes(r.type)) || modelResults[modelResults.length - 1]
        : null;
      const usedModels = new Set(modelResults.map((r) => r.model));
      let verifier = routed.verifier;
      if (!verifier || (target && verifier === target.model)) {
        const alt = allowed
          ? allowed.find((id) => id !== target?.model) || null
          : selectModelForRole(registry, 'verifier', { tier: analysis.tier, exclude: target ? [target.model] : [...usedModels] })?.id;
        verifier = alt || verifier;
      }
      const backupVerifier = allowed
        ? allowed.find((id) => id !== verifier && id !== target?.model) || null
        : selectModelForRole(registry, 'verifier', { tier: analysis.tier, exclude: [verifier, target?.model].filter(Boolean) })?.id || null;
      const verifierFallbacks = backupVerifier ? [backupVerifier] : [];
      // Independent: the verifier wrote none of the results it checks. Cross: it also contributed one perspective.
      const verificationKind = target ? (verifier !== target.model ? 'independent' : 'self') : usedModels.has(verifier) ? 'cross' : 'independent';
      if (target) {
        const staticCheck = ok.find((r) => r.type === 'static_check');
        const supporting = ok
          .filter((r) => r.id !== target.id)
          .map((r) => `<${r.id}>\n${r.text.slice(0, 1500)}\n</${r.id}>`)
          .join('\n');
        const loop = await verifyAndRevise({
          question: o.query,
          proposed: target.text + (staticCheck && staticCheck.id !== target.id ? `\n\n${staticCheck.text}` : ''),
          proposedModel: target.model,
          reasoning: supporting,
          evidence: allEvidence,
          kind,
          verifier,
          verifierFallbacks,
          reviser: target.model,
          generate: (args) =>
            client.generate(args).catch((e) => (e?.code === 'STEP_BUDGET_EXCEEDED' ? { ok: false, error: e.message } : Promise.reject(e))),
          cfg,
          onStatus: status,
        });
        if (loop.text && loop.text !== target.text) {
          target.text = loop.text;
          target.revised = true;
          target.model = loop.model || target.model;
        }
        verification = { ...loop.verdict, loops: loop.loops, history: loop.history, kind: verificationKind };
      } else {
        status('verifying');
        const verdict = await verify({
          question: o.query,
          proposed: resultsDigest(modelResults, { maxCharsPerResult: 1800 }),
          evidence: allEvidence,
          kind,
          model: verifier,
          fallbacks: verifierFallbacks,
          generate: (args) =>
            client.generate(args).catch((e) => (e?.code === 'STEP_BUDGET_EXCEEDED' ? { ok: false, error: e.message } : Promise.reject(e))),
          cfg,
        }).catch(() => ({ status: 'unverified', confidence: null, issues: [], corrections: [] }));
        verification = { ...verdict, loops: 1, kind: verificationKind };
      }
    }

    // ---- synthesis -------------------------------------------------------------------------------------------
    status('finalizing');
    const finalPick = allowed
      ? (() => {
          const others = allowed.filter((id) => id !== routed.finalizer);
          return others.length ? { id: others[0], fallbacks: others.slice(1) } : null;
        })()
      : selectModelForRole(registry, 'synthesizer', { tier: analysis.tier, exclude: [routed.finalizer] });
    const staticCheck = ok.find((r) => r.type === 'static_check');
    const codingNotes = analysis.codingRequired
      ? `For code: present the final change in fenced code blocks with file names, then how to test it.${staticCheck ? ` ${staticCheck.staticOk === false ? 'Static parse checks found problems that must be fixed in the final code: ' + staticCheck.text : 'Static parse checks passed for the produced code.'}` : ''} Tests were NOT executed here — say so, and give the exact commands to run them (or the Code workspace's Run action, which asks for approval).`
      : '';
    let final;
    // One routed model wrote the answer and is also the synthesis model: rewriting its own answer would only add a
    // model call. Deliver it directly when FAST needs no check (a web answer already cites its [Web N] sources), or
    // when a SMART answer passed an independent check.
    const soloResult = modelResults.length === 1 ? modelResults[0] : null;
    const direct =
      soloResult &&
      soloResult.model === routed.finalizer &&
      !(staticCheck && staticCheck.staticOk === false) &&
      ((routed.mode === 'FAST' && verification.status === 'not-required') ||
        (routed.mode === 'SMART' && verification.status === 'pass' && verification.kind === 'independent' && !web?.sources?.length));
    if (direct) {
      const text = soloResult.text.replace(/^\s*Final answer:\s*/im, '**Answer:** ');
      for (const piece of text.match(/[\s\S]{1,160}/g) || []) o.onToken?.(piece);
      final = { ok: true, text, model: soloResult.model, strategy: 'specialist-direct' };
    }
    try {
      if (!final) final = await this.synthesizeResult({
        question: o.query,
        baseMessages: o.baseMessages,
        results: executed.ordered,
        verification,
        consensus: executed.consensus,
        web,
        grounded: Boolean(o.grounded),
        freshnessRequired: analysis.freshnessRequired,
        codingNotes,
        model: routed.finalizer,
        fallbacks: finalPick ? [finalPick.id, ...finalPick.fallbacks].slice(0, 2) : [],
        generate: client.generate,
        cfg,
        think:
          effort !== 'low' &&
          Boolean(o.thinking) &&
          (effort === 'high' ? ['COMPLEX', 'EXPERT'].includes(analysis.tier) : analysis.tier === 'EXPERT'),
        onToken: o.onToken,
      });
    } catch (error) {
      if (o.signal?.aborted) throw error;
      this.#record({ o, analysis, routed, calls, executed, scheduler, verification, web, started, outcome: 'synthesis-failed' });
      throw error;
    }
    if (!final.ok) {
      this.#record({ o, analysis, routed, calls, executed, scheduler, verification, web, started, outcome: 'unavailable' });
      throw new OrchestrationUnavailableError(final.error || undefined);
    }
    const gpu = vramProbe ? await Promise.race([vramProbe, new Promise((resolve) => setTimeout(() => resolve(null), 300).unref?.())]) : null;
    const vram = gpu?.memoryUsedMiB != null ? { usedMiB: gpu.memoryUsedMiB, totalMiB: gpu.memoryTotalMiB } : null;
    const record = this.#record({ o, analysis, routed, calls, executed, scheduler, verification, web, started, vram, outcome: ['synthesized', 'specialist-direct'].includes(final.strategy) ? 'ok' : 'degraded' });
    this.#releaseSpecialists(routed, hardware, o, cfg);
    return {
      ok: true,
      text: final.text,
      strategy: final.strategy,
      analysis,
      route: publicRoute(routed),
      plan: { source: planned.source, plannerModel: planned.plannerModel || null, tasks: planned.tasks.map((t) => ({ id: t.id, type: t.type, dependsOn: t.dependsOn || [] })), layers: executed.order },
      tasks: executed.ordered.map((r) => ({ id: r.id, type: r.type, ok: r.ok, skipped: Boolean(r.skipped), model: r.model, ms: r.ms, confidence: r.confidence, escalatedFrom: r.escalatedFrom || null, revised: Boolean(r.revised), error: r.error || null })),
      verification: { status: verification.status, kind: verification.kind || null, confidence: verification.confidence ?? null, issues: (verification.issues || []).length, loops: verification.loops || 0, model: verification.model || null, ...(verification.reason ? { reason: verification.reason } : {}) },
      routing: analysis.routing ? publicRoutingDecision(analysis.routing, routed.resolution || null) : null,
      consensus: executed.consensus,
      web: web ? { available: web.available, ok: web.ok, sources: web.sources || [], error: web.ok ? null : web.error || null } : null,
      telemetry: record,
      calls,
    };
  }

  /** Unload specialists that were loaded only for this answer (small GPUs), keeping the answer model warm. */
  #releaseSpecialists(routed, hardware, o, cfg) {
    if (!this.unload || !routed?.allowedModels?.length) return;
    const mode = cfg.routing?.unloadSpecialists || 'auto';
    if (mode === 'off') return;
    const vramMiB = Math.max(0, ...((hardware?.gpus || []).map((g) => Number(g.vramMiB) || 0)));
    if (mode === 'auto' && !(vramMiB > 0 && vramMiB < 8192)) return;
    const keep = new Set([routed.finalizer, o.keepModel].filter(Boolean));
    for (const id of routed.allowedModels) if (!keep.has(id)) Promise.resolve(this.unload(id)).catch(() => {});
  }

  #record({ o, analysis, routed, calls, executed, scheduler, verification, web, started, outcome, vram = null }) {
    return this.telemetry.record({
      requestId: o.requestId,
      vram,
      mode: routed?.mode || null,
      score: analysis.routing?.complexity_score ?? null,
      taskType: analysis.routing?.task_type || null,
      intent: analysis.routing?.intent || analysis.intent || null,
      selectedModels: routed?.allowedModels || routed?.modelsPlanned || [],
      verifierModel: routed?.verifier || null,
      synthesisModel: routed?.finalizer || null,
      routingFallbacks: routed?.reasons && routed?.mode ? routed.reasons : [],
      verificationKind: verification?.kind || null,
      workflow: analysis.workflow,
      complexity: analysis.complexity,
      tier: analysis.tier,
      domain: analysis.domain,
      analyzerSource: analysis.source,
      modelsPlanned: routed.modelsPlanned,
      durationMs: Date.now() - started,
      tasks: executed?.stats.tasks ?? 0,
      failedTasks: executed?.stats.failed ?? 0,
      skippedTasks: executed?.stats.skipped ?? 0,
      parallelTasks: executed?.order?.reduce((n, layer) => n + (layer.length > 1 ? layer.length : 0), 0) ?? 0,
      escalations: executed?.stats.escalations ?? 0,
      scheduler: scheduler.stats(),
      steps: calls.length,
      calls,
      verification: verification?.status || 'not-required',
      verificationLoops: verification?.loops || 0,
      web: web ? { available: web.available, ok: web.ok, sources: (web.sources || []).length } : null,
      rag: { scopes: analysis.rag?.scopes || [], documents: (o.documents || []).length },
      outcome,
    });
  }
}

/** Per-role call timeout for a routed model (ROUTER_<ROLE>_TIMEOUT_SECONDS), never above the task timeout. */
function roleTimeout(cfg, routed, id) {
  const role = Object.entries(routed?.resolution?.roles || {}).find(([r, m]) => m === id && r !== 'verifier')?.[0];
  const ms = role ? cfg.routing?.roles?.[role]?.timeoutMs : null;
  return ms ? Math.min(Math.max(ms, 10_000), Math.max(cfg.timeouts.taskMs, ms)) : cfg.timeouts.taskMs;
}

export const adaptiveOrchestrator = new AdaptiveOrchestrator();

// Functional interface (spec names) over the default orchestrator.
export const analyzeQuery = (query, context) => adaptiveOrchestrator.analyzeQuery(query, context);
export const routeQuery = (analysis, options) => adaptiveOrchestrator.routeQuery(analysis, options);
export const createPlan = (query, analysis, options) => adaptiveOrchestrator.createPlan(query, analysis, options);
export const executePlan = (planned, ctx) => adaptiveOrchestrator.executePlan(planned, ctx);
export const verifyResult = (args) => adaptiveOrchestrator.verifyResult(args);
export const synthesizeResult = (args) => adaptiveOrchestrator.synthesizeResult(args);
export const runOrchestration = (options) => adaptiveOrchestrator.run(options);

/** Dry run for diagnostics: analysis + routing + the plan shape (no model calls). */
export async function explainOrchestration(query, context = {}, { getRegistry = getCapabilityRegistry } = {}) {
  const registry = await getRegistry();
  const analysis = analyzeQueryDeterministic(query, context);
  const routed = route(analysis, { registry });
  const planned = await plan(query, analysis, { route: routed });
  return {
    analysis,
    orchestrated: isOrchestratedWorkflow(analysis),
    route: publicRoute(routed),
    plan: planned.tasks.map((t) => ({ id: t.id, type: t.type, dependsOn: t.dependsOn || [] })),
    planSource: analysis.planningRequired && routed.planner ? 'llm (template fallback)' : 'template',
    registry: describeRegistry(registry),
  };
}
