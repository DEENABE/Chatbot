/**
 * @module orchestration/executor
 * @description Executes a validated plan as a dependency graph.
 *
 *   - Independent tasks (no unmet dependencies) are started together; the ResourceScheduler decides how many
 *     actually run at once (memory/parallelism aware), so "parallel" never means "load every model at once".
 *   - A task starts only after everything it depends on finished (A → B → C is strictly sequential).
 *   - A failed task skips its dependents, unless a dependent declares `tolerateFailedDeps` (e.g. a cross-section
 *     comparison can still use the sections that succeeded). The request never crashes because one worker failed.
 *   - Adaptive escalation: a worker result with low confidence is re-run once on a stronger model for that role.
 *   - The workflow deadline aborts running workers; whatever finished is still returned for synthesis.
 */
import { buildSubtaskGraph } from '../orchestrator/ufo2/SubtaskGraph.js';
import { agreement } from '../intelligence/answerMerger.js';
import { selectModelForRole, scoreModelForRole, registryEntry } from './capabilityRegistry.js';
import { TASK_TYPE_ROLES } from './modelRouter.js';
import { TASK_TYPES } from './planner.js';
import { clip, normalizeEvidence, selectEvidence, selectHistory, workerMessages } from './context.js';
import { runStaticChecks } from './staticChecks.js';
import { StepBudgetExceededError } from './modelClient.js';

const HEDGES = /\b(?:i'?m\s+not\s+sure|not\s+certain|cannot\s+determine|can'?t\s+determine|unclear|insufficient\s+(?:information|data|evidence)|might\s+be|possibly|i\s+(?:do\s+not|don'?t)\s+know|unable\s+to)\b/gi;
const REFUSAL = /^(?:i\s+(?:can(?:no|')t|am\s+unable\s+to)\s+(?:help|assist|answer))/i;

/** Heuristic 0..1 confidence of a worker output (no model call). */
export function assessConfidence(text, taskType = 'analysis') {
  const s = String(text || '').trim();
  if (!s) return 0;
  let c = 0.85;
  c -= Math.min(0.45, ((s.match(HEDGES) || []).length) * 0.15);
  if (REFUSAL.test(s)) c -= 0.45;
  if (s.length < 60 && !['calculation', 'static_check'].includes(taskType)) c -= 0.25;
  if (taskType === 'calculation' && !/\d/.test(s)) c -= 0.35;
  if (['implementation', 'coding'].includes(taskType) && !/```/.test(s)) c -= 0.3;
  if (!/[.!?)`|\]]\s*$/.test(s) && s.length > 200) c -= 0.1; // looks cut off
  return Math.max(0, Math.min(1, Number(c.toFixed(2))));
}

/** The next stronger model for a role than `currentId`, or null. */
export function escalationTarget(registry, role, currentId, { exclude = [] } = {}) {
  const current = registryEntry(registry, currentId);
  const currentScore = current ? scoreModelForRole(current, role, { tier: 'EXPERT' }) : -Infinity;
  const better = selectModelForRole(registry, role, { tier: 'EXPERT', exclude: [currentId, ...exclude] });
  if (!better) return null;
  const betterScore = scoreModelForRole(registryEntry(registry, better.id), role, { tier: 'EXPERT' });
  return betterScore > currentScore + 0.25 ? better.id : null;
}

function evidenceFor(task, ctx) {
  const docs = ctx.evidence?.documents || [];
  const web = ctx.evidence?.web || [];
  const tools = ctx.evidence?.tools || [];
  let pool;
  switch (task.evidence) {
    case 'none':
      return [];
    case 'documents':
      pool = docs;
      break;
    case 'web':
      pool = web;
      break;
    case 'group':
      pool = docs.filter((e) => (task.group || []).includes(e.id));
      break;
    case 'all':
      pool = [...web, ...docs, ...tools];
      break;
    default:
      pool = ctx.analysis?.ragRequired || ctx.analysis?.freshnessRequired ? [...web, ...docs, ...tools] : tools;
  }
  const topK = task.type === 'extraction' || task.evidence === 'group' ? 6 : 4;
  return selectEvidence(pool, `${task.goal} ${ctx.question}`, { topK });
}

/**
 * executePlan(plan, ctx) → { results: Map<id, result>, order, stats }
 * ctx: { question, analysis, route, registry, generate, evidence:{documents,web,tools}, history, toolGateway,
 *        signal, cfg, onStatus }
 */
export async function executePlan(plan, ctx) {
  const tasks = (plan?.tasks || []).slice(0, ctx.cfg.planner.maxTasks + 2);
  const graph = buildSubtaskGraph(
    tasks.map((t) => ({ id: t.id, agent: t.type, goal: String(t.goal || t.type).slice(0, 500), dependsOn: t.dependsOn || [] })),
    { maxSubtasks: ctx.cfg.planner.maxTasks + 2, agents: TASK_TYPES },
  );
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const status = new Map(tasks.map((t) => [t.id, 'pending']));
  const results = new Map();
  const running = new Map();
  let escalations = 0;
  let maxConcurrentOffered = 0;
  const history = selectHistory(ctx.history || [], ctx.question, { maxMessages: 2, maxChars: 1200 });

  const depsSatisfied = (t) =>
    (t.dependsOn || []).every((d) => status.get(d) === 'done' || (t.tolerateFailedDeps && ['failed', 'skipped'].includes(status.get(d))));
  const depsBlocked = (t) => !t.tolerateFailedDeps && (t.dependsOn || []).some((d) => ['failed', 'skipped'].includes(status.get(d)));
  const tolerantButEmpty = (t) => t.tolerateFailedDeps && (t.dependsOn || []).length && (t.dependsOn || []).every((d) => status.get(d) !== 'done');

  async function runModelTask(t) {
    const role = TASK_TYPE_ROLES[t.type] ?? 'general';
    const model = t.model || ctx.route.allocator?.forTaskType(t.type, { label: `task:${t.id}` }) || ctx.route.finalizer;
    const pick = selectModelForRole(ctx.registry, role, { tier: ctx.analysis.tier, exclude: [model] });
    // Query routing: a failed specialist falls back only to models this request already selected (no new loads).
    // In an independent panel (MULTI/EXPERT) it does not fall back at all: another panel member would only repeat
    // its own perspective (duplicate execution); the run continues with the other specialists' results.
    const allowed = Array.isArray(ctx.route?.allowedModels) ? ctx.route.allowedModels : null;
    const panel = allowed && ['MULTI', 'EXPERT'].includes(ctx.route?.mode);
    const fallbacks = panel ? [] : (allowed
      ? [...(pick ? [pick.id, ...pick.fallbacks] : []), ...allowed].filter((id) => allowed.includes(id))
      : [...(pick ? [pick.id, ...pick.fallbacks] : [])]
    )
      .filter((id, i, list) => id !== model && list.indexOf(id) === i)
      .slice(0, allowed ? 1 : 2);
    const dependencyOutputs = (t.dependsOn || [])
      .map((d) => results.get(d))
      .filter((r) => r?.ok && r.text)
      .map((r) => ({ id: r.id, text: r.text }));
    let toolEvidence = [];
    const evidence = evidenceFor(t, ctx);
    const messages = workerMessages({
      task: t,
      question: ctx.question,
      evidence: [...evidence, ...toolEvidence],
      dependencyOutputs,
      history: t.type === 'repo_analysis' || t.type === 'analysis' ? history : [],
    });
    const think = ['reasoning', 'calculation', 'code_review', 'dependency_analysis'].includes(t.type);
    const numPredict = ['implementation', 'coding', 'testing'].includes(t.type) ? Math.round(ctx.cfg.tokens.worker * 1.6) : ctx.cfg.tokens.worker;
    let res = await ctx.generate({ label: `task:${t.id}`, role, model, fallbacks, messages, numPredict, think });
    let confidence = res.ok ? assessConfidence(res.text, t.type) : 0;
    let escalatedFrom = null;
    if (res.ok && confidence < ctx.cfg.escalationConfidence && ctx.remainingSteps() > 2) {
      const target = escalationTarget(ctx.registry, role, res.model);
      // Routed requests never escalate to a model outside their selection.
      const stronger = target && !panel && (!allowed || allowed.includes(target)) ? target : null;
      if (stronger) {
        const again = await ctx
          .generate({ label: `task:${t.id}:escalated`, role, model: stronger, fallbacks: [], messages, numPredict, think })
          .catch((e) => (e instanceof StepBudgetExceededError ? { ok: false } : Promise.reject(e)));
        const againConfidence = again.ok ? assessConfidence(again.text, t.type) : 0;
        if (again.ok && againConfidence >= confidence) {
          escalatedFrom = res.model;
          res = again;
          confidence = againConfidence;
        }
        escalations++;
      }
    }
    return {
      id: t.id,
      type: t.type,
      goal: t.goal,
      ok: res.ok,
      text: res.ok ? res.text : '',
      model: res.model,
      ms: res.ms,
      confidence,
      escalatedFrom,
      fallbackUsed: res.fallbackUsed,
      error: res.ok ? null : res.error,
      evidenceLabels: evidence.map((e) => e.label),
    };
  }

  async function runTask(t) {
    if (t.type === 'static_check') {
      const sourceText = t.source && t.source !== 'question' ? results.get(t.source)?.text || '' : ctx.question;
      const checked = await runStaticChecks(sourceText);
      return { id: t.id, type: t.type, goal: t.goal, ok: true, text: checked.summary, checks: checked.checks, staticOk: checked.ok, model: null, ms: 0, confidence: 1 };
    }
    if (t.type === 'tool') {
      if (!ctx.toolGateway?.available) return { id: t.id, type: t.type, goal: t.goal, ok: false, text: '', error: 'tools unavailable', model: null };
      const out = await ctx.toolGateway.execute({ tool: t.tool, args: t.args }, { signal: ctx.signal, userId: ctx.userId });
      const text = out.ok ? `Tool ${out.tool} result:\n${out.result}` : `Tool ${out.tool || t.tool} was not run: ${out.error}`;
      if (out.ok) ctx.evidence.tools = [...(ctx.evidence.tools || []), ...normalizeEvidence([{ text: out.result, title: out.tool }], { kind: 'tool', labelPrefix: 'Tool' })];
      return { id: t.id, type: t.type, goal: t.goal, ok: out.ok, text, tool: out, model: null, ms: out.ms, confidence: out.ok ? 1 : 0, error: out.ok ? null : out.error };
    }
    return runModelTask(t);
  }

  const pending = () => tasks.filter((t) => status.get(t.id) === 'pending');
  while (true) {
    if (ctx.signal?.aborted) break;
    // Skip tasks whose dependencies failed (or tolerate-failures tasks with nothing to work from).
    for (const t of pending()) {
      if (depsBlocked(t) || (tolerantButEmpty(t) && (t.dependsOn || []).every((d) => ['failed', 'skipped'].includes(status.get(d))))) {
        status.set(t.id, 'skipped');
        results.set(t.id, { id: t.id, type: t.type, goal: t.goal, ok: false, skipped: true, text: '', error: 'dependency failed' });
      }
    }
    const ready = pending().filter(depsSatisfied);
    for (const t of ready) {
      status.set(t.id, 'running');
      const p = runTask(t).then(
        (r) => ({ id: t.id, r }),
        (error) => ({ id: t.id, error }),
      );
      running.set(t.id, p);
    }
    maxConcurrentOffered = Math.max(maxConcurrentOffered, running.size);
    if (ready.length && ctx.onStatus) {
      const modelTasks = ready.filter((t) => !['static_check', 'tool'].includes(t.type)).length;
      if (modelTasks) ctx.onStatus('working', modelTasks > 1 ? `Running ${modelTasks} tasks` : 'Working on the request');
    }
    if (!running.size) break;
    const { id, r, error } = await Promise.race(running.values());
    running.delete(id);
    if (error) {
      if (ctx.signal?.aborted && !(error instanceof StepBudgetExceededError)) {
        // Deadline or cancellation: stop scheduling, keep what finished.
        status.set(id, 'failed');
        results.set(id, { id, type: byId.get(id).type, goal: byId.get(id).goal, ok: false, text: '', error: 'stopped' });
        continue;
      }
      status.set(id, 'failed');
      results.set(id, { id, type: byId.get(id).type, goal: byId.get(id).goal, ok: false, text: '', error: error instanceof StepBudgetExceededError ? 'step budget reached' : String(error?.message || error).slice(0, 200) });
      continue;
    }
    status.set(id, r.ok ? 'done' : 'failed');
    results.set(id, r);
  }
  // Anything still running when the deadline fired has been aborted; wait for those promises to settle.
  for (const [id, p] of running) {
    const settled = await p;
    status.set(id, settled.r?.ok ? 'done' : 'failed');
    results.set(id, settled.r || { id, type: byId.get(id).type, goal: byId.get(id).goal, ok: false, text: '', error: 'stopped' });
  }
  for (const t of pending()) {
    status.set(t.id, 'skipped');
    results.set(t.id, { id: t.id, type: t.type, goal: t.goal, ok: false, skipped: true, text: '', error: ctx.signal?.aborted ? 'stopped' : 'not reached' });
  }

  // Agreement within consensus groups (same question answered independently). Different subtasks are never compared.
  const consensus = {};
  for (const t of tasks.filter((x) => x.consensusGroup)) {
    (consensus[t.consensusGroup] ||= []).push(results.get(t.id));
  }
  const conflicts = {};
  for (const [group, list] of Object.entries(consensus)) {
    const ok = list.filter((r) => r?.ok);
    if (ok.length < 2) continue;
    let lowest = 1;
    for (let i = 0; i < ok.length; i++) for (let j = i + 1; j < ok.length; j++) lowest = Math.min(lowest, agreement(ok[i].text, ok[j].text));
    const recs = ok.map((r) => (r.text.match(/Recommendation:\s*([^\n—–-]{1,80})/i)?.[1] || '').trim().toLowerCase()).filter(Boolean);
    const distinctRecs = new Set(recs.map((x) => x.replace(/[^a-z0-9 ]/g, '').split(' ').slice(0, 3).join(' ')));
    conflicts[group] = {
      agreement: Number(lowest.toFixed(3)),
      recommendations: recs,
      conflict: distinctRecs.size > 1 || lowest < 0.12,
    };
  }

  const list = graph.order.flat().map((id) => results.get(id)).filter(Boolean);
  return {
    results,
    ordered: list,
    order: graph.order,
    consensus: conflicts,
    stats: {
      tasks: tasks.length,
      done: list.filter((r) => r.ok).length,
      failed: list.filter((r) => !r.ok && !r.skipped).length,
      skipped: list.filter((r) => r.skipped).length,
      parallelLayers: graph.order.filter((layer) => layer.length > 1).length,
      maxConcurrentOffered,
      escalations,
    },
  };
}

/** Compact, clipped text of the successful results for verification/synthesis. */
export function resultsDigest(ordered, { maxCharsPerResult = 3000 } = {}) {
  return ordered
    .filter((r) => r.ok && r.text)
    .map((r) => `<${r.id} type="${r.type}">\n${clip(r.text, maxCharsPerResult)}\n</${r.id}>`)
    .join('\n\n');
}
