/**
 * @module orchestration/workflows
 * @description Workflow catalogue and selection. A workflow names the *shape* of the work (how many models, in what
 * order, with or without planning/verification/synthesis); the router then fills each role with a model.
 *
 * Definitions:
 *   planner:    true | 'auto' (LLM planner when complexity >= 6) | false (deterministic template)
 *   verify:     true | 'auto' (complexity >= 6 or high accuracy) | false
 *   multiModel: true | 'auto' | false — whether more than one model may run
 *   delegate:   the request is handed to an existing Chanakya pipeline that owns it (tools, document engine)
 *   roles:      router roles the workflow needs (see capabilityRegistry ROLE_REQUIREMENTS)
 */

export const WORKFLOWS = Object.freeze({
  DIRECT: 'DIRECT',
  RAG_ANSWER: 'RAG_ANSWER',
  REASON_VERIFY: 'REASON_VERIFY',
  PARALLEL_COMPARE: 'PARALLEL_COMPARE',
  WEB_RAG_VERIFY: 'WEB_RAG_VERIFY',
  PLAN_EXECUTE: 'PLAN_EXECUTE',
  PLAN_EXECUTE_VERIFY: 'PLAN_EXECUTE_VERIFY',
  CODE_REVIEW: 'CODE_REVIEW',
  DOCUMENT_ANALYSIS: 'DOCUMENT_ANALYSIS',
  DATA_ANALYSIS: 'DATA_ANALYSIS',
  MULTI_AGENT: 'MULTI_AGENT',
  TOOL_EXECUTION: 'TOOL_EXECUTION',
  DOCUMENT_GENERATION: 'DOCUMENT_GENERATION',
  HYBRID: 'HYBRID',
  // Query-based routing shapes (routingPolicy.js): SMART with an independent check, MULTI/EXPERT panels.
  SPECIALIST_VERIFY: 'SPECIALIST_VERIFY',
  INDEPENDENT_PANEL: 'INDEPENDENT_PANEL',
});

const W = WORKFLOWS;

export const WORKFLOW_DEFINITIONS = Object.freeze({
  [W.DIRECT]: { planner: false, verify: false, multiModel: false, roles: ['primary'], description: 'One model answers directly (streamed).' },
  [W.RAG_ANSWER]: { planner: false, verify: false, multiModel: false, roles: ['primary'], description: 'One model answers from selected retrieved context.' },
  [W.REASON_VERIFY]: { planner: false, verify: true, multiModel: true, roles: ['solver', 'verifier', 'finalizer'], description: 'Reasoning model solves, an independent model verifies, revise loop, final answer.' },
  // verify:false — agreement is checked instead; only a conflict between the perspectives triggers a re-check.
  [W.PARALLEL_COMPARE]: { planner: false, verify: false, multiModel: true, roles: ['workers', 'verifier', 'finalizer'], description: 'Independent models analyse in parallel; agreement check; conflicts re-checked; judge/finalizer.' },
  [W.WEB_RAG_VERIFY]: { planner: false, verify: true, multiModel: true, roles: ['researcher', 'verifier', 'finalizer'], description: 'Freshness-aware web retrieval, source validation, reasoning, verification.' },
  [W.PLAN_EXECUTE]: { planner: 'auto', verify: false, multiModel: true, roles: ['planner', 'workers', 'finalizer'], description: 'Decompose into subtasks, execute (parallel where independent), synthesise.' },
  [W.PLAN_EXECUTE_VERIFY]: { planner: 'auto', verify: true, multiModel: true, roles: ['planner', 'workers', 'verifier', 'finalizer'], description: 'Plan, execute, verify (revise on failure), synthesise.' },
  [W.CODE_REVIEW]: { planner: false, verify: true, multiModel: true, roles: ['reviewer', 'verifier', 'finalizer'], description: 'Coding specialist reviews; reasoning model checks findings; synthesis.' },
  [W.DOCUMENT_ANALYSIS]: { planner: false, verify: 'auto', multiModel: true, roles: ['workers', 'verifier', 'finalizer'], description: 'Per-section/document analysis in parallel, cross-document reasoning, grounded synthesis.' },
  [W.DATA_ANALYSIS]: { planner: false, verify: true, multiModel: true, roles: ['extractor', 'solver', 'verifier', 'finalizer'], description: 'Extract figures, compute, recompute-verify, synthesise.' },
  [W.MULTI_AGENT]: { planner: true, verify: true, multiModel: true, roles: ['planner', 'workers', 'verifier', 'finalizer'], description: 'Expert decomposition into specialist agents, verification and synthesis.' },
  [W.TOOL_EXECUTION]: { planner: false, verify: false, multiModel: false, roles: ['primary'], delegate: 'tools', description: 'Existing permission-controlled tool pipeline (diagnose-first, approval for risky actions).' },
  [W.DOCUMENT_GENERATION]: { planner: false, verify: false, multiModel: false, roles: ['primary'], delegate: 'document-engine', description: 'Existing document intelligence engine creates the file.' },
  [W.HYBRID]: { planner: 'auto', verify: true, multiModel: true, roles: ['planner', 'workers', 'verifier', 'finalizer'], description: 'Several evidence sources (documents + web + reasoning) combined.' },
  [W.SPECIALIST_VERIFY]: { planner: false, verify: true, multiModel: true, roles: ['solver', 'verifier', 'finalizer'], description: 'SMART: one specialist answers, a different model checks it (bounded revision), one final answer.' },
  [W.INDEPENDENT_PANEL]: { planner: false, verify: 'routing', multiModel: true, roles: ['workers', 'verifier', 'finalizer'], description: 'MULTI/EXPERT: 2-3 selected specialists analyse independently, outputs compared, cross-verified in EXPERT, one synthesis.' },
});

/**
 * Choose the workflow from an analysis (decision table over capabilities needed, not over words).
 * @returns {{workflow:string, reason:string, definition:object}}
 */
export function selectWorkflow(analysis, context = {}) {
  const a = analysis || {};
  const c = Number(a.complexity) || 0;
  const multiModelOff = context.cfg && context.cfg.multiModel === false;
  const pick = (workflow, reason) => ({ workflow, reason, definition: WORKFLOW_DEFINITIONS[workflow] });

  // Owned by existing pipelines: never re-implemented here.
  if (a.toolRequired) return pick(W.TOOL_EXECUTION, 'computer/system actions use the permission-controlled tool pipeline');
  if (a.documentGeneration) return pick(W.DOCUMENT_GENERATION, 'file creation uses the document engine');

  if (multiModelOff) return pick(a.ragRequired ? W.RAG_ANSWER : W.DIRECT, 'multi-model execution disabled');

  const coding = a.codingRequired;
  const codeChange = (a.codingTasks || []).some((k) => ['modification', 'repo_analysis', 'feature'].includes(k));
  const codeAnalysis = (a.codingTasks || []).some((k) => ['debugging', 'refactoring', 'testing'].includes(k));
  const codeReview = (a.codingTasks || []).includes('review');

  // Several independent evidence sources → hybrid.
  if (a.freshnessRequired && (a.documentsRequired || coding) && c >= 6)
    return pick(W.HYBRID, 'current information combined with documents/code');
  if (a.freshnessRequired) {
    if (c >= 6 && (a.decision || a.signals?.deepAnalysis) && a.estimatedSteps >= 2)
      return pick(W.HYBRID, 'decision/analysis that needs current information: decompose, research, verify');
    if (c >= 8 && a.estimatedSteps >= 3) return pick(W.HYBRID, 'multi-part question needing current information');
    return pick(W.WEB_RAG_VERIFY, 'time-sensitive question needs current information and verification');
  }

  if (coding) {
    if (c >= 9) return pick(W.MULTI_AGENT, 'expert multi-part software engineering request');
    if (codeChange && c >= 6) return pick(W.PLAN_EXECUTE_VERIFY, 'code change: plan → analyse → implement → check → verify');
    if (codeReview) return pick(W.CODE_REVIEW, 'code review');
    if (codeAnalysis && c >= 6) return pick(W.PLAN_EXECUTE_VERIFY, 'debugging needs analysis, a fix and verification');
    if (codeAnalysis) return pick(W.CODE_REVIEW, 'focused debugging/refactoring by the coding specialist with a check');
    return pick(W.DIRECT, 'code generation/explanation by the coding specialist');
  }

  if (a.dataAnalysis) return pick(W.DATA_ANALYSIS, 'figures from structured data need extraction, computation and a recompute check');
  if (a.documentsRequired) {
    if (a.documentComparison || c >= 6) return pick(W.DOCUMENT_ANALYSIS, 'multi-section/document analysis');
    return pick(W.RAG_ANSWER, 'answer from the selected document context');
  }

  if (a.mathRequired && a.mathDifficulty === 'reasoning') return pick(W.REASON_VERIFY, 'multi-step mathematics/aptitude needs a reasoning model and verification');
  if (a.comparison && (a.options >= 2 || a.decision) && c >= 6)
    return pick(W.PARALLEL_COMPARE, 'compare options independently, then judge');

  if (c >= 9) return pick(W.MULTI_AGENT, 'expert request: decomposition into specialist subtasks');
  if (c >= 7 && a.estimatedSteps >= 3) return pick(W.PLAN_EXECUTE_VERIFY, 'complex multi-step request');
  if (c >= 6 && (a.accuracyRequirement === 'high' || a.decision)) return pick(W.REASON_VERIFY, 'high-accuracy reasoning');
  if (c >= 6 && a.estimatedSteps >= 2) return pick(W.PLAN_EXECUTE, 'multi-part request');
  if (c >= 6) return pick(W.REASON_VERIFY, 'complex reasoning with verification');
  if (a.ragRequired) return pick(W.RAG_ANSWER, 'answer from memory/conversation context');
  return pick(W.DIRECT, c <= 2 ? 'simple question: one fast model' : 'single capable model is sufficient');
}

/** Workflows that produce a single streamed answer from one model (the chat route's existing path). */
export const SINGLE_MODEL_WORKFLOWS = Object.freeze(new Set([W.DIRECT, W.RAG_ANSWER, W.TOOL_EXECUTION, W.DOCUMENT_GENERATION]));
