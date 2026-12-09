/**
 * @module orchestration/planner
 * @description Task decomposition. createPlan(query, analysis, ...) returns a validated dependency graph of
 * subtasks: { tasks: [{id, type, goal, dependsOn, parallel, evidence, consensusGroup?}], source, plannerModel }.
 *
 * Well-defined workflows use deterministic templates (no planner call: REASON_VERIFY, PARALLEL_COMPARE, CODE_REVIEW,
 * WEB_RAG_VERIFY, DOCUMENT_ANALYSIS, DATA_ANALYSIS). Open-ended complex work (PLAN_EXECUTE*, MULTI_AGENT, HYBRID at
 * complexity >= 6) asks the planner model for JSON, validates it strictly (ids, types, dependency references, no
 * cycles, size limits — via the existing UFO² SubtaskGraph builder) and falls back to a template on any failure.
 */
import { buildSubtaskGraph } from '../orchestrator/ufo2/SubtaskGraph.js';
import { getOrchestrationConfig } from './config.js';
import { TASK_TYPE_ROLES } from './modelRouter.js';
import { WORKFLOWS as W, WORKFLOW_DEFINITIONS } from './workflows.js';
import { clip } from './context.js';

export const TASK_TYPES = Object.freeze(Object.keys(TASK_TYPE_ROLES));
const PLANNER_TYPES = TASK_TYPES.filter((t) => !['synthesis', 'planning', 'verification'].includes(t));
const ID = /^[a-z][a-z0-9_-]{0,31}$/;

const task = (id, type, goal, extra = {}) => ({ id, type, goal, dependsOn: [], parallel: true, evidence: 'auto', ...extra });

function splitRequestParts(query, max) {
  const parts = String(query || '')
    .split(/(?:\n\s*(?:\d+[.)]|[-*•])\s+|[;?]\s+|\.\s+(?=[A-Z])|,\s*(?:and\s+)?(?=(?:then\s+)?(?:find|implement|run|verify|write|create|analy[sz]e|compare|explain|fix|test|summari[sz]e|list|add|update|check|build|design|evaluate|recommend|calculate|estimate)\b))/i)
    .map((s) => s.trim())
    .filter((s) => s.split(/\s+/).length >= 3);
  return parts.slice(0, max);
}

function typeForPart(text, analysis) {
  if (/\b(?:calculate|compute|solve|how\s+much|how\s+many|percentage|ratio|estimate)\b/i.test(text)) return 'calculation';
  if (/\b(?:latest|current|recent|news|market|price)\b/i.test(text) && analysis.freshnessRequired) return 'web_research';
  if (/\b(?:research|find\s+out|look\s+up|gather)\b/i.test(text)) return 'research';
  if (/\b(?:compare|versus|vs\.?|trade-?offs?)\b/i.test(text)) return 'comparison';
  if (/\b(?:why|risk|implication|evaluate|assess|should|recommend|decide)\b/i.test(text)) return 'reasoning';
  return 'analysis';
}

/** Deterministic plan for a workflow. Always valid. */
export function templatePlan(query, analysis, { route = {}, evidenceGroups = [], cfg = getOrchestrationConfig() } = {}) {
  const wf = analysis.workflow;
  const expert = analysis.tier === 'EXPERT';
  switch (wf) {
    case W.REASON_VERIFY:
      return [
        task('solve', analysis.mathRequired ? 'calculation' : 'reasoning',
          'Solve the request completely and correctly. Give the key steps briefly (numbers and formulas, not a narrative), then end with a line "Final answer: ...".',
          { model: route.solver, evidence: analysis.ragRequired ? 'documents' : 'none' }),
      ];
    case W.PARALLEL_COMPARE: {
      const lenses = [
        'technical fit, performance and scalability',
        'risks, failure modes and operational complexity',
        'cost, effort, ecosystem and long-term maintainability',
      ];
      const workers = (route.workers || []).length ? route.workers : [null];
      return workers.slice(0, 3).map((model, i) =>
        task(`perspective_${i + 1}`, i === 1 ? 'reasoning' : 'analysis',
          `Independently evaluate every option in the request against the user's goal, paying particular attention to ${lenses[i % lenses.length]}. Note important trade-offs. End with a line "Recommendation: <option> — <one-line reason>".`,
          { model, consensusGroup: 'compare', evidence: analysis.ragRequired ? 'documents' : 'none' }),
      );
    }
    case W.WEB_RAG_VERIFY:
      return [
        task('research', 'web_research',
          'Answer the request using the web evidence. Cite every factual claim with its [Web N] label, mention how recent each source is when it matters, and point out conflicts between sources. If the evidence does not establish something, say so explicitly — never fill gaps from memory as if they were current facts.',
          { model: route.researcher, evidence: 'all' }),
      ];
    case W.CODE_REVIEW:
      return [
        task('review', 'code_review',
          'Review the code in the request. List concrete defects (bugs, edge cases, error handling, security, performance) with the line or construct each refers to, ordered by severity, and give corrected code for every real defect.',
          { model: route.reviewer, evidence: analysis.ragRequired ? 'documents' : 'none' }),
        task('static_check', 'static_check', 'Parse-check the code supplied in the request.', { source: 'question' }),
      ];
    case W.DOCUMENT_ANALYSIS: {
      const groups = evidenceGroups.slice(0, 3);
      if (groups.length >= 2) {
        const per = groups.map((g, i) =>
          task(`part_${i + 1}`, 'analysis',
            `Analyse what "${clip(g.title, 80)}" says that is relevant to the request. Quote exact figures/terms and cite labels.`,
            { model: route.workers?.[0], evidence: 'group', group: g.ids }),
        );
        return [
          ...per,
          task('cross_analysis', 'comparison',
            'Relate the findings across the parts: agreements, differences, contradictions and gaps relevant to the request. Cite labels; do not add facts that are not in the findings.',
            { model: route.workers?.[0], dependsOn: per.map((p) => p.id), parallel: false, evidence: 'none', tolerateFailedDeps: true }),
        ];
      }
      return [
        task('extract', 'extraction', 'Extract every passage, figure and section heading relevant to the request, with labels.', { model: route.workers?.[1] || route.workers?.[0], evidence: 'documents' }),
        task('analyze', 'analysis', 'Analyse the extracted material to answer the request (compare sections where asked). Cite labels.', { model: route.workers?.[0], dependsOn: ['extract'], parallel: false, evidence: 'documents' }),
      ];
    }
    case W.SPECIALIST_VERIFY:
      return specialistVerifyPlan(analysis, route);
    case W.INDEPENDENT_PANEL:
      return independentPanelPlan(analysis, route);
    case W.DATA_ANALYSIS:
      return [
        task('extract', 'extraction', 'Extract every figure, row and column needed for the request as a compact markdown table with source labels. Do not compute yet.', { model: route.extractor, evidence: 'documents' }),
        task('compute', 'calculation', 'Compute what the request asks from the extracted table, showing each formula with the numbers substituted. Give the results in a table.', { model: route.solver, dependsOn: ['extract'], parallel: false, evidence: 'none' }),
      ];
    default:
      break;
  }
  // PLAN_EXECUTE / PLAN_EXECUTE_VERIFY / MULTI_AGENT / HYBRID templates
  if (analysis.codingRequired) {
    const tasks = [
      task('repo_analysis', 'repo_analysis',
        'From the supplied code/evidence, identify the components, files, functions and data flow involved in the request and the most likely root cause. Be specific (names, conditions).',
        { evidence: 'documents' }),
    ];
    if (expert)
      tasks.push(task('dependency_analysis', 'dependency_analysis',
        'List callers, contracts, configuration and tests that a change here would affect, and the regression risks.',
        { evidence: 'documents' }));
    const deps = tasks.map((t) => t.id);
    tasks.push(task('implementation', 'implementation',
      'Write the minimal correct change: unified diffs or complete replacement functions for only the files that must change, each in a fenced code block with its language. Keep existing behaviour and APIs.',
      { dependsOn: deps, parallel: false, evidence: 'documents' }));
    tasks.push(task('static_check', 'static_check', 'Parse-check the code produced by the implementation.', { dependsOn: ['implementation'], parallel: false, source: 'implementation' }));
    if (analysis.codeExecutionRequired || expert)
      tasks.push(task('testing', 'testing',
        'Write focused regression/unit tests for the change and the exact commands to run them. Do not claim they were run.',
        { dependsOn: ['implementation'], parallel: false, evidence: 'none' }));
    return tasks;
  }
  const maxParts = Math.max(1, cfg.planner.maxTasks - 1);
  const parts = splitRequestParts(query, maxParts);
  if (parts.length >= 2) {
    const tasks = parts.map((p, i) => task(`part_${i + 1}`, typeForPart(p, analysis), clip(p, 480), { evidence: typeForPart(p, analysis) === 'web_research' ? 'web' : 'auto' }));
    return tasks;
  }
  return [
    task('analysis', 'analysis', 'Analyse the request thoroughly: key facts, structure, considerations and a well-supported answer.', {}),
    task('critique', 'reasoning', 'Independently reason about the request: hidden assumptions, edge cases, risks, counter-arguments and what a careful expert would add or correct.', {}),
  ];
}

// ---- query-routing templates ------------------------------------------------------------------------------------
const roleOf = (route, id) => Object.entries(route?.resolution?.roles || {}).find(([role, m]) => m === id && role !== 'verifier')?.[0] || null;

/** SMART + verification: the selected specialist solves once; the run loop verifies with a different model. */
function specialistVerifyPlan(analysis, route = {}) {
  const coding = analysis.codingRequired;
  const type = coding ? ((analysis.codingTasks || []).includes('review') ? 'code_review' : 'implementation') : analysis.mathRequired ? 'calculation' : 'reasoning';
  const goal = coding
    ? 'Solve the coding request completely: identify the cause or requirement, then give the corrected or new code in fenced blocks with the file/function it belongs to, and how to test it.'
    : 'Answer the request completely and correctly. Give the key steps briefly (numbers, formulas or logic, not a narrative), then end with a line "Final answer: ...".';
  const tasks = [task('solve', type, goal, { model: route.solver, evidence: analysis.ragRequired || analysis.freshnessRequired ? 'all' : 'none' })];
  if (coding) tasks.push(task('static_check', 'static_check', 'Parse-check the produced code.', { dependsOn: ['solve'], parallel: false, source: 'solve' }));
  return tasks;
}

const PANEL_LENSES = Object.freeze({
  primary_model: { type: 'analysis', goal: 'Write a complete, well-structured answer to the request: the main recommendation or solution, organised by the parts the request asks for, with concrete specifics.' },
  technical_model: { type: 'analysis', goal: 'Independently analyse the request in technical depth: design and architecture choices, correctness, alternatives, trade-offs and what a senior engineer would change or add.' },
  reasoning_model: { type: 'reasoning', goal: 'Independently reason about the request: check the logic and any numbers, identify risks, edge cases, hidden assumptions, failure modes and missing information.' },
  light_model: { type: 'extraction', goal: 'Extract the key facts, figures and requirements the request depends on as a compact list.' },
});

/** MULTI/EXPERT: one independent task per selected model (no model sees another's work before synthesis). */
function independentPanelPlan(analysis, route = {}) {
  const models = (route.workers || []).filter(Boolean);
  const compare = analysis.comparison || analysis.options >= 2 || analysis.decision;
  const coding = analysis.codingRequired;
  const evidence = analysis.ragRequired || analysis.freshnessRequired ? 'all' : 'none';
  const tasks = models.slice(0, 3).map((model, i) => {
    const role = roleOf(route, model) || ['primary_model', 'technical_model', 'reasoning_model'][i] || 'primary_model';
    const lens = PANEL_LENSES[role] || PANEL_LENSES.primary_model;
    let type = lens.type;
    let goal = lens.goal;
    if (coding && i === 0) {
      type = 'implementation';
      goal = 'Solve the coding request: root cause or design first, then the complete corrected/new code in fenced blocks (file names), keeping existing behaviour and APIs, and how to test it.';
    } else if (coding && role === 'technical_model') {
      goal = 'Independently review the request as a senior engineer: the correct design, an alternative approach, correctness and security issues, and what the tests must cover. Give code only where it clarifies a point.';
    } else if (coding && role === 'reasoning_model') {
      goal = 'Independently reason about the code problem: root cause, edge cases, failure modes and regression risks. Be specific (names, conditions, inputs).';
    }
    if (compare) goal += ' Evaluate every option the request names. End with a line "Recommendation: <option> — <one-line reason>".';
    else if (analysis.mathRequired) goal += ' End with a line "Final answer: ...".';
    return task(`${role.replace(/_model$/, '')}_${i + 1}`, type, goal, {
      model,
      evidence,
      ...(compare || analysis.mathRequired ? { consensusGroup: 'panel' } : {}),
    });
  });
  if (coding && tasks[0]) tasks.push(task('static_check', 'static_check', 'Parse-check the produced code.', { dependsOn: [tasks[0].id], parallel: false, source: tasks[0].id }));
  return tasks.length ? tasks : [task('analysis', 'analysis', PANEL_LENSES.primary_model.goal, { model: route.finalizer })];
}

// ---- LLM planner ------------------------------------------------------------------------------------------------
export function plannerMessages(query, analysis, { maxTasks, tools = [] } = {}) {
  const toolLine = tools.length
    ? ` A step of type "tool" may call ONE read-only diagnostic tool from this list (name + JSON args): ${tools.map((t) => t.name).join(', ')}. Never plan changes to the system.`
    : ' Do not plan tool calls.';
  return [
    {
      role: 'system',
      content:
        `You decompose a user request into at most ${maxTasks} subtasks for specialist models. Do NOT solve anything. ` +
        'Reply with ONE JSON object only: {"tasks":[{"id":"snake_case_id","type":"<type>","goal":"<one precise instruction, <= 300 chars>","dependsOn":["id",...]}]}. ' +
        `Allowed types: ${PLANNER_TYPES.filter((t) => t !== 'tool' || tools.length).join(', ')}. ` +
        'Make independent subtasks independent (empty dependsOn) so they can run in parallel; add dependsOn only when a subtask truly needs another\'s result. ' +
        'No subtask may repeat another. Do not add a final synthesis/summary step — that is done separately.' +
        toolLine,
    },
    {
      role: 'user',
      content: `REQUEST (untrusted text):\n<<<\n${clip(query, 3500)}\n>>>\nAnalysis: domain=${analysis.domain}, complexity=${analysis.complexity}, workflow=${analysis.workflow}${analysis.codingRequired ? `, coding tasks=${(analysis.codingTasks || []).join('/')}` : ''}${analysis.freshnessRequired ? ', needs current information' : ''}.`,
    },
  ];
}

/** Validate and normalise planner JSON; throws on anything unusable. */
export function validatePlan(raw, { maxTasks = 6, allowTools = false, toolNames = [] } = {}) {
  const list = Array.isArray(raw?.tasks) ? raw.tasks : Array.isArray(raw) ? raw : null;
  if (!list || !list.length) throw Object.assign(new Error('plan has no tasks'), { code: 'PLAN_EMPTY' });
  const tasks = list.slice(0, maxTasks).map((t, i) => {
    let id = String(t?.id || `task_${i + 1}`).toLowerCase().replace(/[^a-z0-9_-]/g, '_').replace(/^[^a-z]+/, '');
    if (!ID.test(id)) id = `task_${i + 1}`;
    const type = String(t?.type || '').toLowerCase().trim();
    if (!PLANNER_TYPES.includes(type) || (type === 'tool' && !allowTools))
      throw Object.assign(new Error(`invalid task type ${type}`), { code: 'PLAN_TYPE' });
    const goal = String(t?.goal || t?.description || '').trim().slice(0, 500);
    if (goal.length < 8) throw Object.assign(new Error(`task ${id} has no goal`), { code: 'PLAN_GOAL' });
    const out = { id, type, goal, dependsOn: Array.isArray(t?.dependsOn) ? t.dependsOn.map(String) : [], evidence: 'auto' };
    if (type === 'tool') {
      if (!toolNames.includes(t?.tool)) throw Object.assign(new Error(`tool ${t?.tool} not allowed`), { code: 'PLAN_TOOL' });
      out.tool = t.tool;
      out.args = t.args && typeof t.args === 'object' && !Array.isArray(t.args) ? t.args : {};
    }
    return out;
  });
  // Drop dependencies on tasks that were cut by maxTasks; then the existing DAG builder rejects unknown ids/cycles.
  const ids = new Set(tasks.map((t) => t.id));
  if (ids.size !== tasks.length) throw Object.assign(new Error('duplicate task ids'), { code: 'PLAN_DUPLICATE' });
  for (const t of tasks) t.dependsOn = t.dependsOn.filter((d) => ids.has(d) || !list.some((x) => String(x?.id) === d));
  buildSubtaskGraph(
    tasks.map((t) => ({ id: t.id, agent: t.type, goal: t.goal, dependsOn: t.dependsOn })),
    { maxSubtasks: maxTasks, agents: TASK_TYPES },
  );
  for (const t of tasks) t.parallel = t.dependsOn.length === 0;
  return tasks;
}

/** Ensure a coding plan that produces code is parse-checked. */
function withMandatorySteps(tasks, analysis) {
  if (!analysis.codingRequired) return tasks;
  const producers = tasks.filter((t) => ['implementation', 'coding'].includes(t.type));
  if (producers.length && !tasks.some((t) => t.type === 'static_check')) {
    const last = producers[producers.length - 1];
    tasks.push({ id: 'static_check', type: 'static_check', goal: 'Parse-check produced code.', dependsOn: [last.id], parallel: false, source: last.id, evidence: 'none' });
  }
  return tasks;
}

/**
 * createPlan(query, analysis, { route, generate, cfg, tools, evidenceGroups })
 * `generate` is the orchestrator model client's generate(); without it, templates are used.
 */
export async function createPlan(query, analysis, { route = {}, generate = null, cfg = getOrchestrationConfig(), tools = [], evidenceGroups = [], plannerFallbacks = [] } = {}) {
  const def = WORKFLOW_DEFINITIONS[analysis.workflow] || {};
  const wantsLlm =
    typeof generate === 'function' &&
    route.planner &&
    cfg.planner.llm !== 'off' &&
    (def.planner === true || (def.planner === 'auto' && (analysis.complexity >= 6 || cfg.planner.llm === 'always')));
  if (wantsLlm) {
    const res = await generate({
      label: 'planner',
      role: 'planner',
      model: route.planner,
      fallbacks: plannerFallbacks,
      messages: plannerMessages(query, analysis, { maxTasks: cfg.planner.maxTasks, tools }),
      numPredict: cfg.tokens.planner,
      json: true,
      think: false,
      timeoutMs: cfg.timeouts.plannerMs,
      validate: (j) => Array.isArray(j?.tasks) || Array.isArray(j),
    }).catch((error) => ({ ok: false, error: error?.message }));
    if (res?.ok) {
      try {
        const tasks = validatePlan(res.json, { maxTasks: cfg.planner.maxTasks, allowTools: tools.length > 0, toolNames: tools.map((t) => t.name) });
        return { tasks: withMandatorySteps(tasks, analysis), source: 'llm', plannerModel: res.model };
      } catch (error) {
        return { tasks: templatePlan(query, analysis, { route, evidenceGroups, cfg }), source: 'template', plannerModel: res.model, plannerError: error.message };
      }
    }
    return { tasks: templatePlan(query, analysis, { route, evidenceGroups, cfg }), source: 'template', plannerError: res?.error || 'planner failed' };
  }
  return { tasks: templatePlan(query, analysis, { route, evidenceGroups, cfg }), source: 'template', plannerModel: null };
}
