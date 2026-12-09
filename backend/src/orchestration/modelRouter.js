/**
 * @module orchestration/modelRouter
 * @description Capability-based Model Router: analysis + workflow → which model plays which role.
 *
 *   routeQuery({complexity: 8, domain: 'coding', workflow: 'PLAN_EXECUTE_VERIFY', ...})
 *     → { planner: 'qwen3:14b', workers: ['devstral:latest', 'qwen2.5-coder:14b'],
 *         verifier: 'deepseek-r1:14b', finalizer: 'qwen3:14b', ... }
 *
 * Every pick is `selectModelForRole` over the central capability registry (capability scores × role requirement
 * vector − cost for the tier + configured preference + residency, minus unhealthy / non-fitting models). Nothing
 * here inspects the query text. A per-tier model budget caps how many DISTINCT models a request may load: once the
 * budget is reached, further roles reuse the best already-chosen model.
 */
import { getOrchestrationConfig } from './config.js';
import { registryEntry, scoreModelForRole, selectModelForRole } from './capabilityRegistry.js';
import { WORKFLOWS as W } from './workflows.js';
import { resolveRoutingDecision } from './routingPolicy.js';

/** Task type → registry role. Types without a model (deterministic steps) map to null. */
export const TASK_TYPE_ROLES = Object.freeze({
  analysis: 'analyst',
  research: 'researcher',
  web_research: 'researcher',
  reasoning: 'reasoner',
  calculation: 'math',
  comparison: 'analyst',
  extraction: 'extractor',
  retrieval: 'extractor',
  coding: 'coder',
  implementation: 'coder',
  testing: 'coder',
  repo_analysis: 'codingAgent',
  dependency_analysis: 'codingAgent',
  code_review: 'reviewer',
  verification: 'verifier',
  synthesis: 'synthesizer',
  planning: 'planner',
  general: 'general',
  static_check: null,
  tool: null,
});

export class ModelAllocator {
  constructor(registry, { tier = 'MEDIUM', cfg = getOrchestrationConfig(), budget } = {}) {
    this.registry = registry;
    this.tier = tier;
    this.cfg = cfg;
    this.budget = budget ?? cfg.modelBudget[tier] ?? 2;
    this.chosen = new Set();
    this.fallbacks = {};
    this.reasons = [];
  }

  /** Best model for `role`, honouring the distinct-model budget. `exclude` forces independence (e.g. verifier ≠ solver). */
  assign(role, { exclude = [], label = role } = {}) {
    if (!role) return null;
    const fresh = selectModelForRole(this.registry, role, { tier: this.tier, exclude, cfg: this.cfg });
    if (!fresh) {
      // Exclusion may leave nothing (e.g. only one model installed): independence is preferred, not required.
      const any = exclude.length ? selectModelForRole(this.registry, role, { tier: this.tier, cfg: this.cfg }) : null;
      if (!any) return null;
      this.reasons.push(`${label}: no independent model installed, reusing ${any.id}`);
      return this.#accept(label, any);
    }
    if (this.chosen.has(fresh.id) || this.chosen.size < this.budget) return this.#accept(label, fresh);
    // Budget reached: reuse the best already-loaded choice for this role (not excluded if possible).
    const reuse = [...this.chosen]
      .map((id) => ({ id, score: scoreModelForRole(registryEntry(this.registry, id), role, { tier: this.tier, cfg: this.cfg }) }))
      .filter((r) => Number.isFinite(r.score))
      .sort((a, b) => Number(exclude.includes(a.id)) - Number(exclude.includes(b.id)) || b.score - a.score)[0];
    if (!reuse) return this.#accept(label, fresh);
    this.reasons.push(`${label}: model budget (${this.budget}) reached, reusing ${reuse.id} instead of ${fresh.id}`);
    this.fallbacks[label] = [fresh.id, ...(fresh.fallbacks || [])].filter((id) => id !== reuse.id).slice(0, 3);
    return reuse.id;
  }

  #accept(label, pick) {
    this.chosen.add(pick.id);
    this.fallbacks[label] = pick.fallbacks || [];
    this.reasons.push(pick.reason.replace(/^[^ ]+/, label));
    return pick.id;
  }

  forTaskType(type, opts = {}) {
    return this.assign(TASK_TYPE_ROLES[type] ?? 'general', { ...opts, label: opts.label || `task:${type}` });
  }

  models() {
    return [...this.chosen];
  }
}

function primaryRole(analysis) {
  if (analysis.codingRequired)
    return (analysis.codingTasks || []).some((k) => ['repo_analysis', 'modification', 'feature'].includes(k)) ? 'codingAgent' : 'coder';
  if (analysis.mathRequired && analysis.tier !== 'SIMPLE') return 'math';
  if (analysis.tier === 'SIMPLE') return 'fast';
  if (analysis.tier === 'MEDIUM') return analysis.reasoningRequired || analysis.documentsRequired ? 'general' : 'fast';
  return 'general';
}

/**
 * routeQuery(analysis, { registry }) → model assignment for the analysis' workflow.
 * Pure over the registry (no I/O), so it is deterministic and testable.
 */
export function routeQuery(analysis, { registry, cfg = getOrchestrationConfig() } = {}) {
  if (analysis?.routing && cfg.routing?.enabled !== false) return routeFromDecision(analysis, { registry, cfg });
  const tier = analysis.tier || 'MEDIUM';
  const alloc = new ModelAllocator(registry, { tier, cfg });
  const route = {
    workflow: analysis.workflow,
    tier,
    planner: null,
    primary: null,
    solver: null,
    workers: [],
    verifier: null,
    finalizer: null,
    researcher: null,
    extractor: null,
    reviewer: null,
  };
  const wf = analysis.workflow;
  const comparisonRoles = () => {
    // Diverse, independent perspectives: strongest analyst, strongest reasoner, then a domain specialist.
    const first = alloc.assign('analyst', { label: 'worker:analysis' });
    const second = alloc.assign('reasoner', { exclude: [first], label: 'worker:reasoning' });
    const thirdRole = analysis.codingRequired ? 'coder' : 'secondary';
    const third = alloc.budget >= 4 ? alloc.assign(thirdRole, { exclude: [first, second], label: `worker:${thirdRole}` }) : null;
    return [...new Set([first, second, third].filter(Boolean))];
  };

  switch (wf) {
    case W.DIRECT:
    case W.RAG_ANSWER:
    case W.TOOL_EXECUTION:
    case W.DOCUMENT_GENERATION: {
      const role = wf === W.TOOL_EXECUTION ? 'tools' : primaryRole(analysis);
      route.primary = alloc.assign(role, { label: 'primary' }) || alloc.assign('general', { label: 'primary' });
      route.finalizer = route.primary;
      break;
    }
    case W.REASON_VERIFY: {
      route.solver = alloc.assign(analysis.mathRequired ? 'math' : 'reasoner', { label: 'solver' });
      route.verifier = alloc.assign('verifier', { exclude: [route.solver], label: 'verifier' });
      route.finalizer = alloc.assign('synthesizer', { label: 'finalizer' });
      route.workers = [route.solver].filter(Boolean);
      break;
    }
    case W.PARALLEL_COMPARE: {
      route.workers = comparisonRoles();
      route.verifier = alloc.assign('verifier', { label: 'verifier' });
      route.finalizer = alloc.assign('synthesizer', { label: 'finalizer' });
      break;
    }
    case W.WEB_RAG_VERIFY: {
      route.researcher = alloc.assign('researcher', { label: 'researcher' });
      route.verifier = alloc.assign('verifier', { exclude: [route.researcher], label: 'verifier' });
      route.finalizer = alloc.assign('synthesizer', { label: 'finalizer' });
      route.workers = [route.researcher].filter(Boolean);
      break;
    }
    case W.CODE_REVIEW: {
      route.reviewer = alloc.assign('reviewer', { label: 'reviewer' });
      route.verifier = alloc.assign('verifier', { exclude: [route.reviewer], label: 'verifier' });
      route.finalizer = alloc.assign('synthesizer', { label: 'finalizer' });
      route.workers = [route.reviewer].filter(Boolean);
      break;
    }
    case W.DOCUMENT_ANALYSIS: {
      const analyst = alloc.assign('analyst', { label: 'worker:analysis' });
      const extractor = alloc.assign('extractor', { label: 'worker:extraction' });
      route.workers = [...new Set([analyst, extractor].filter(Boolean))];
      route.verifier = alloc.assign('verifier', { exclude: [analyst], label: 'verifier' });
      route.finalizer = alloc.assign('synthesizer', { label: 'finalizer' });
      break;
    }
    case W.DATA_ANALYSIS: {
      route.extractor = alloc.assign('extractor', { label: 'extractor' });
      route.solver = alloc.assign('math', { label: 'solver' });
      route.verifier = alloc.assign('verifier', { exclude: [route.solver], label: 'verifier' });
      route.finalizer = alloc.assign('synthesizer', { label: 'finalizer' });
      route.workers = [...new Set([route.extractor, route.solver].filter(Boolean))];
      break;
    }
    case W.PLAN_EXECUTE:
    case W.PLAN_EXECUTE_VERIFY:
    case W.MULTI_AGENT:
    case W.HYBRID:
    default: {
      route.planner = alloc.assign('planner', { label: 'planner' });
      if (analysis.codingRequired) {
        const agent = alloc.assign('codingAgent', { label: 'worker:repo_analysis' });
        const coder = alloc.assign('coder', { label: 'worker:implementation' });
        route.workers = [...new Set([agent, coder].filter(Boolean))];
      } else {
        const analyst = alloc.assign('analyst', { label: 'worker:analysis' });
        const reasoner = alloc.assign('reasoner', { label: 'worker:reasoning' });
        route.workers = [...new Set([analyst, reasoner].filter(Boolean))];
      }
      if (wf !== W.PLAN_EXECUTE) {
        const solverish = route.workers[route.workers.length - 1];
        route.verifier = alloc.assign('verifier', { exclude: [solverish], label: 'verifier' });
      }
      route.finalizer = alloc.assign('synthesizer', { label: 'finalizer' });
      break;
    }
  }
  route.allocator = alloc;
  route.modelsPlanned = alloc.models();
  route.budget = alloc.budget;
  route.fallbacks = alloc.fallbacks;
  route.reasons = alloc.reasons;
  return route;
}

/**
 * Route for a query-routing decision: the decision's roles resolved to installed models. Every model the request may
 * load is in `allowedModels` (FAST 1, SMART ≤ 2, MULTI 2, EXPERT ≤ 3); nothing outside it is ever called.
 */
export function routeFromDecision(analysis, { registry, cfg = getOrchestrationConfig() } = {}) {
  const res = resolveRoutingDecision(analysis.routing, registry, { routing: cfg.routing });
  const first = res.models[0] || null;
  return {
    workflow: analysis.workflow,
    tier: analysis.tier || 'MEDIUM',
    mode: res.mode,
    planner: null,
    primary: first,
    solver: first,
    workers: [...res.models],
    verifier: res.verifier,
    finalizer: res.synthesizer || first,
    researcher: first,
    extractor: null,
    reviewer: first,
    resolution: res,
    allowedModels: res.allowed,
    judgeAllowed: res.mode === 'EXPERT',
    allocator: { forTaskType: () => first, assign: () => first, models: () => [...res.allowed] },
    modelsPlanned: [...res.allowed],
    budget: res.allowed.length,
    fallbacks: {},
    reasons: res.fallbacks,
  };
}

/** Public, UI/telemetry-safe route view. */
export function publicRoute(route) {
  if (!route) return null;
  const { allocator, ...rest } = route;
  return rest;
}
