/**
 * Hybrid intent router:
 *
 *   query -> validation -> normalisation -> multi-intent split
 *         -> heuristic token match   (direct exit for obvious commands; SVM is not called)
 *         -> TF-IDF + LinearSVC with calibrated probabilities
 *         -> confidence evaluation    (accept, or ...)
 *         -> model fallback (Qwen via the existing Ollama client), validated
 *         -> safe default             (the caller keeps its existing routing)
 *
 * Output is routing INFORMATION only: intent, sub-intent, confidence, target agent, entities and, for multi-step
 * requests, ordered steps with requiresPlanning. It never executes anything and never grants tool access; the
 * existing admission policy, Agent Orchestrator and permission gates stay in charge of every action.
 */
import { randomUUID } from 'node:crypto';
import { intentRegistry } from '../intent/intentRegistry.js';
import { ROUTING_SOURCES, validateQuery } from '../intent/intentSchema.js';
import { heuristicEngine } from '../heuristic/heuristicEngine.js';
import { activeClassifier } from '../ml/modelStore.js';
import { analyzeQuery } from './queryNormalizer.js';
import { evaluateConfidence, DECISIONS } from './confidenceEvaluator.js';
import { splitClauses, combineSteps } from './multiIntent.js';
import { createFallbackRouter } from './fallbackRouter.js';
import { routerConfig, effectiveThresholds } from '../config.js';
import { commandReference } from '../../orchestrator/CommandReference.js';

const ms = (start) => Math.round((performance.now() - start) * 1000) / 1000;
const round = (value) => Math.round(value * 1000) / 1000;

const svmSummary = (svm) =>
  svm && {
    intent: svm.intent,
    probability: round(svm.probability),
    margin: round(svm.margin),
    rawMax: round(svm.rawMax),
    coverage: round(svm.coverage),
    top: svm.ranked
      .slice(0, 3)
      .map((item) => ({ intent: item.intent, probability: round(item.probability) })),
  };
const heuristicSummary = (h) =>
  h && {
    intent: h.intent,
    confidence: round(h.confidence),
    direct: h.direct,
    conflict: h.conflict,
    rules: h.matchedRules.map((rule) => rule.id),
  };

/**
 * @param {object} [deps] injectable for tests
 * @param {object} [deps.registry]
 * @param {object} [deps.heuristics] heuristicEngine()
 * @param {Function} [deps.classifier] () => classifier|null
 * @param {object} [deps.fallback] createFallbackRouter() instance
 * @param {Function} [deps.config] () => routerConfig()
 */
export function createHybridRouter(deps = {}) {
  const registry = deps.registry || intentRegistry();
  const heuristics =
    deps.heuristics || heuristicEngine({ knownIntents: new Set(registry.all().map((i) => i.id)) });
  const getConfig = deps.config || routerConfig;
  const enabledIntents = new Set(registry.ids());
  const classifierState = () =>
    deps.classifier
      ? { classifier: deps.classifier(), version: deps.classifier()?.version ?? null }
      : activeClassifier({ enabledIntents });
  const fallback =
    deps.fallback ||
    createFallbackRouter({
      registry,
      complete: deps.complete,
      resolveModel: deps.resolveModel,
      config: () => getConfig().qwen,
    });

  /** Local stages for one piece of text (no model call). */
  function localStages(text, analyzed, classifier, thresholds, timings) {
    let start = performance.now();
    const heuristic = heuristics.evaluate(text, analyzed);
    timings.heuristicMs += ms(start);
    if (heuristic.direct && registry.isEnabled(heuristic.intent))
      return {
        heuristic,
        svm: null,
        verdict: {
          decision: DECISIONS.ACCEPT,
          intent: heuristic.intent,
          subIntent: heuristic.subIntent,
          confidence: heuristic.confidence,
          source: ROUTING_SOURCES.HEURISTIC,
          tier: 'direct',
          reasons: ['heuristic-direct'],
        },
      };
    start = performance.now();
    const svm = classifier ? classifier.predict(analyzed.text) : null;
    timings.svmMs += ms(start);
    const verdict = evaluateConfidence({ heuristic, svm, thresholds });
    return { heuristic, svm, verdict };
  }

  function finish(base, fields) {
    const intent =
      fields.intent && registry.isEnabled(fields.intent) ? fields.intent : registry.fallbackIntent;
    const entry = registry.get(intent);
    return {
      ...base,
      ...fields,
      intent,
      subIntent:
        fields.subIntent && registry.isSubIntent(intent, fields.subIntent)
          ? fields.subIntent
          : null,
      confidence: round(fields.confidence ?? 0),
      targetAgent: entry.targetAgent,
      preferredRole: entry.preferredRole || null,
      requiresComputer: !!entry.requiresComputer,
      requiresPlanning: !!fields.requiresPlanning,
      steps: fields.steps || [],
      latencyMs: ms(base.startedAt),
      startedAt: undefined,
    };
  }

  /**
   * @param {string} message
   * @param {{signal?:AbortSignal, correlationId?:string, allowFallback?:boolean, resolveModel?:Function}} [options]
   *   resolveModel: async () => model tag for the fallback (the chat route passes the user's configured model).
   */
  async function route(
    message,
    { signal, correlationId = randomUUID(), allowFallback = true, resolveModel = null } = {},
  ) {
    const config = getConfig();
    const timings = { heuristicMs: 0, svmMs: 0, qwenMs: 0 };
    const base = {
      correlationId,
      startedAt: performance.now(),
      timings,
      modelVersion: null,
      reasons: [],
    };
    const checked = validateQuery(message);
    if (!checked.ok)
      return finish(base, {
        decision: 'invalid',
        source: ROUTING_SOURCES.INVALID_INPUT,
        intent: registry.fallbackIntent,
        confidence: 0,
        reasons: [checked.error],
        entities: {},
        candidates: [],
        stages: {},
      });

    const { classifier, version } = classifierState();
    base.modelVersion = version ?? null;
    const thresholds = effectiveThresholds(classifier?.thresholds);
    const analyzed = analyzeQuery(checked.text);
    if (checked.truncated) base.reasons.push('classified-on-first-4000-characters');
    if (analyzed.empty)
      return finish(base, {
        decision: 'invalid',
        source: ROUTING_SOURCES.INVALID_INPUT,
        intent: registry.fallbackIntent,
        confidence: 0,
        reasons: ['no words to classify'],
        entities: {},
        candidates: [],
        stages: {},
      });
    const entities = heuristics.extractEntities(analyzed);
    const useFallback = allowFallback && config.qwen.enabled;

    // ---- a command cited as an example / test is a question about it, not the command ---------------------------
    // Checked on the ORIGINAL text: normalisation removes the quotes that mark "open notepad" as cited.
    const reference = commandReference(checked.text);
    if (reference)
      return finish(base, {
        decision: 'accepted',
        source: ROUTING_SOURCES.HEURISTIC,
        intent: 'GENERAL_CHAT',
        subIntent: null,
        confidence: 0.9,
        entities,
        candidates: [],
        stages: { heuristic: { rules: [`command-reference:${reference.reason}`] } },
        reasons: [...base.reasons, 'command-reference', reference.reason],
      });

    // ---- multi-intent -------------------------------------------------------------------------------------------
    const clauses = splitClauses(checked.text);
    if (clauses.length > 1) {
      const steps = clauses.map((clause) => {
        const clauseAnalyzed = analyzeQuery(clause);
        const { verdict } = localStages(clause, clauseAnalyzed, classifier, thresholds, timings);
        const intent = verdict.intent;
        return {
          text: clause,
          intent,
          subIntent:
            verdict.subIntent ||
            (intent ? heuristics.inferSubIntent(intent, clauseAnalyzed) : null),
          confidence: verdict.confidence ?? 0,
          source: verdict.decision === DECISIONS.ACCEPT ? verdict.source : 'uncertain',
          certain: verdict.decision === DECISIONS.ACCEPT,
          entities: heuristics.extractEntities(clauseAnalyzed),
        };
      });
      const combined = combineSteps(steps, registry);
      if (combined) {
        const stages = {
          multiIntent: {
            clauses: clauses.length,
            uncertainSteps: steps.filter((s) => !s.certain).length,
          },
        };
        if (steps.every((step) => step.certain))
          return finish(base, {
            ...combined,
            decision: 'accepted',
            source: ROUTING_SOURCES.MULTI_INTENT,
            entities,
            candidates: [],
            stages,
            reasons: [...base.reasons, 'multi-intent'],
          });
        if (useFallback) {
          const start = performance.now();
          const qwen = await fallback.classify({
            text: checked.text,
            candidates: [],
            signal,
            correlationId,
            resolveModel,
          });
          timings.qwenMs = ms(start);
          stages.qwen = {
            ok: qwen.ok,
            error: qwen.error,
            attempts: qwen.attempts,
            latencyMs: qwen.latencyMs,
          };
          if (
            qwen.ok &&
            qwen.value.confidence >= config.qwen.minConfidence &&
            qwen.value.steps.length > 1
          )
            return finish(base, {
              ...qwen.value,
              decision: 'accepted',
              source: ROUTING_SOURCES.QWEN,
              entities: { ...entities, ...qwen.value.entities },
              candidates: [],
              stages,
              reasons: [...base.reasons, 'multi-intent', 'qwen-steps'],
            });
        }
        // Local steps are still the best description; uncertain ones are marked so the planner re-reads them.
        return finish(base, {
          ...combined,
          decision: 'accepted',
          source: ROUTING_SOURCES.MULTI_INTENT,
          entities,
          candidates: [],
          stages,
          reasons: [...base.reasons, 'multi-intent', 'some-steps-uncertain'],
        });
      }
    }

    // ---- single intent ------------------------------------------------------------------------------------------
    const { heuristic, svm, verdict } = localStages(
      checked.text,
      analyzed,
      classifier,
      thresholds,
      timings,
    );
    const stages = { heuristic: heuristicSummary(heuristic), svm: svmSummary(svm) };
    const candidates = svm
      ? svm.ranked
          .slice(0, 3)
          .map((item) => ({ intent: item.intent, probability: round(item.probability) }))
      : heuristic.candidates
          .slice(0, 3)
          .map((item) => ({ intent: item.intent, probability: round(item.score) }));
    const reasons = [...base.reasons, ...verdict.reasons];
    if (!classifier) reasons.push('classifier-unavailable');

    if (verdict.decision === DECISIONS.ACCEPT)
      return finish(base, {
        decision: 'accepted',
        intent: verdict.intent,
        subIntent: verdict.subIntent || heuristics.inferSubIntent(verdict.intent, analyzed),
        confidence: verdict.confidence,
        source: verdict.source,
        tier: verdict.tier,
        entities,
        candidates,
        stages,
        reasons,
      });

    if (useFallback) {
      const start = performance.now();
      const qwen = await fallback.classify({
        text: checked.text,
        candidates,
        signal,
        correlationId,
        resolveModel,
      });
      timings.qwenMs = ms(start);
      stages.qwen = {
        ok: qwen.ok,
        error: qwen.error,
        attempts: qwen.attempts,
        latencyMs: qwen.latencyMs,
        intent: qwen.value?.intent,
        confidence: qwen.value?.confidence,
      };
      if (qwen.ok && qwen.value.confidence >= config.qwen.minConfidence)
        return finish(base, {
          ...qwen.value,
          decision: 'accepted',
          subIntent: qwen.value.subIntent || heuristics.inferSubIntent(qwen.value.intent, analyzed),
          entities: { ...entities, ...qwen.value.entities },
          source: ROUTING_SOURCES.QWEN,
          candidates,
          stages,
          reasons: [...reasons, 'qwen-fallback'],
        });
      reasons.push(
        qwen.ok ? 'qwen-low-confidence' : `qwen-${qwen.error?.split(':')[0] || 'failed'}`,
      );
    } else reasons.push(allowFallback ? 'fallback-disabled' : 'fallback-not-allowed');

    // Safe default: no confident label. The caller keeps its existing routing; the best guess is reported only.
    return finish(base, {
      decision: 'safe-default',
      source: ROUTING_SOURCES.SAFE_DEFAULT,
      intent: registry.fallbackIntent,
      bestGuess: verdict.intent ?? null,
      confidence: 0,
      ood: !!verdict.ood,
      ambiguous: !!verdict.ambiguous,
      entities,
      candidates,
      stages,
      reasons,
    });
  }

  return { route, registry, heuristics };
}

let shared = null;
/** Process-wide router (models and rules loaded once). */
export function hybridRouter(deps) {
  if (deps) return createHybridRouter(deps);
  if (!shared) shared = createHybridRouter();
  return shared;
}
export function resetHybridRouter() {
  shared = null;
}
