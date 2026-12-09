// Adaptive Multi-Model Orchestrator — unit and workflow tests (no Ollama needed: model calls use a fake chat()).
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.ORCHESTRATOR_ANALYZER_LLM = 'off';
process.env.ORCHESTRATOR_LOG = 'off';
// The workflow engine on its own (QUERY_ROUTING_ENABLED=false is still supported); routing has its own tests in
// tests/queryRoutingModes.test.mjs.
process.env.QUERY_ROUTING_ENABLED = 'false';

const { analyzeQueryDeterministic, analyzeQuery, parseLlmClassification, mergeLlmClassification } = await import('./queryAnalyzer.js');
const { buildCapabilityRegistry, selectModelForRole, scoreModelForRole } = await import('./capabilityRegistry.js');
const { routeQuery } = await import('./modelRouter.js');
const { selectWorkflow, WORKFLOWS } = await import('./workflows.js');
const { ResourceScheduler, memoryBudgetFromHardware } = await import('./scheduler.js');
const { createModelClient, extractJson, classifyModelError, StepBudgetExceededError } = await import('./modelClient.js');
const { validatePlan, createPlan, templatePlan } = await import('./planner.js');
const { executePlan, assessConfidence } = await import('./executor.js');
const { normalizeVerdict, verifyAndRevise } = await import('./verifier.js');
const { synthesisBody } = await import('./synthesizer.js');
const { rewriteWebQuery, validateSources, isPrivateAddress, retrieveWebEvidence, extractReadableText } = await import('./webRetrieval.js');
const { runStaticChecks, bracketBalance } = await import('./staticChecks.js');
const { createToolGateway } = await import('./toolGateway.js');
const { AdaptiveOrchestrator, isOrchestratedWorkflow, safeStatus } = await import('./index.js');
const { getOrchestrationConfig, complexityTier } = await import('./config.js');
const { OrchestrationTelemetry } = await import('./telemetry.js');
const { recordModelFailure, resetModelHealth } = await import('../intelligence/modelRoles.js');
const { analysisCache, classificationCache } = await import('./cache.js');

const GB = 1024 ** 3;
// The installed Chanakya model set (sizes from `ollama list`).
const INSTALLED = [
  ['qwen3:14b', 9.3, ['completion', 'tools', 'thinking']],
  ['qwen3.5:9b', 6.6, ['completion', 'tools', 'thinking', 'vision']],
  ['deepseek-r1:14b', 9.0, ['completion', 'tools', 'thinking']],
  ['gemma4:e4b', 6.6, ['completion', 'vision', 'tools', 'thinking']],
  ['devstral:latest', 14.3, ['completion', 'tools']],
  ['granite4.2:8b', 5.0, ['completion', 'tools']],
  ['qwen2.5-coder:14b', 9.0, ['completion', 'tools']],
  ['embeddinggemma:latest', 0.6, ['embedding']],
  ['phi4-mini:latest', 2.5, ['completion', 'tools']],
  ['nomic-embed-text:latest', 0.27, ['embedding']],
].map(([id, size, capabilities]) => ({ id, size: size * GB, capabilities, contextWindow: 32768, family: id.split(':')[0] }));

const registry = () => buildCapabilityRegistry(INSTALLED, { hardware: null });
const cfg = () => getOrchestrationConfig();
const distinct = (route) =>
  new Set([route.planner, route.primary, route.solver, route.verifier, route.finalizer, route.researcher, route.reviewer, route.extractor, ...(route.workers || [])].filter(Boolean));

const analyze = (q, ctx = {}) => analyzeQueryDeterministic(q, ctx);

// ---------------------------------------------------------------------------------------------------------------
// Query Analyzer + workflow selection (the required scenarios)
// ---------------------------------------------------------------------------------------------------------------
test('SIMPLE: "What is RAM?" → complexity 0-2, DIRECT, one fast model', () => {
  const a = analyze('What is RAM?');
  assert.ok(a.complexity <= 2, `complexity ${a.complexity}`);
  assert.equal(a.tier, 'SIMPLE');
  assert.equal(a.workflow, WORKFLOWS.DIRECT);
  assert.equal(a.multiModelRequired, false);
  assert.equal(a.ragRequired, false);
  const r = routeQuery(a, { registry: registry() });
  assert.equal(r.primary, 'qwen3.5:9b');
  assert.equal(distinct(r).size, 1);
});

test('MEDIUM: "Explain Docker." → 3-5, single model, RAG optional (not required)', () => {
  const a = analyze('Explain Docker.');
  assert.equal(a.tier, 'MEDIUM');
  assert.ok([WORKFLOWS.DIRECT, WORKFLOWS.RAG_ANSWER].includes(a.workflow));
  assert.equal(isOrchestratedWorkflow(a), false);
  assert.equal(distinct(routeQuery(a, { registry: registry() })).size, 1);
});

test('MATH: aptitude problem → reasoning model + independent verification', () => {
  for (const q of [
    'Solve this aptitude problem.',
    'Solve this aptitude problem: A train 150 m long passes a pole in 15 seconds. How long will it take to cross a 300 m platform?',
  ]) {
    const a = analyze(q);
    assert.equal(a.workflow, WORKFLOWS.REASON_VERIFY, q);
    assert.ok(a.complexity >= 6);
    assert.equal(a.verificationRequired, true);
    const r = routeQuery(a, { registry: registry() });
    assert.equal(r.solver, 'deepseek-r1:14b');
    assert.notEqual(r.verifier, r.solver, 'verifier is independent of the solver');
    assert.equal(r.verifier, 'qwen3:14b');
    assert.equal(r.finalizer, 'qwen3:14b');
  }
  // Plain arithmetic stays trivial (the deterministic calculator answers it upstream).
  assert.equal(analyze('what is 23*47').tier, 'SIMPLE');
});

test('CODING: "Write a Python REST API." → coding specialist, single model', () => {
  const a = analyze('Write a Python REST API.');
  assert.equal(a.codingRequired, true);
  assert.equal(a.codingTask, 'generation');
  assert.equal(a.workflow, WORKFLOWS.DIRECT);
  const r = routeQuery(a, { registry: registry() });
  assert.equal(r.primary, 'qwen2.5-coder:14b');
});

test('COMPLEX CODING: "Find and fix this backend bug" → planner + coding agent + coder + verifier', () => {
  const a = analyze('Find and fix this backend bug:\n```js\nfunction add(a, b) { return a - b; }\n```');
  assert.ok(a.complexity >= 6);
  assert.equal(a.workflow, WORKFLOWS.PLAN_EXECUTE_VERIFY);
  assert.ok(a.codingTasks.includes('modification') || a.codingTasks.includes('debugging'));
  const r = routeQuery(a, { registry: registry() });
  assert.equal(r.planner, 'qwen3:14b');
  assert.deepEqual(r.workers, ['devstral:latest', 'qwen2.5-coder:14b']);
  assert.equal(r.verifier, 'deepseek-r1:14b');
  assert.equal(r.finalizer, 'qwen3:14b');
  assert.ok(distinct(r).size <= cfg().modelBudget.COMPLEX);
});

test('EXPERT CODING: analyze backend, fix, run tests, verify → expert multi-agent with code execution flagged', () => {
  const a = analyze('Analyze my backend, find the document chat bug, implement a fix, run tests, and verify.');
  assert.equal(a.tier, 'EXPERT');
  assert.ok([WORKFLOWS.MULTI_AGENT, WORKFLOWS.PLAN_EXECUTE_VERIFY].includes(a.workflow));
  assert.equal(a.codeExecutionRequired, true);
  assert.ok(a.rag.scopes.includes('project'));
  const r = routeQuery(a, { registry: registry() });
  assert.equal(r.planner, 'qwen3:14b');
  assert.ok(r.workers.includes('devstral:latest'));
  assert.ok(distinct(r).size <= cfg().modelBudget.EXPERT);
});

test('DOCUMENT: "Analyze this PDF and compare sections." → document retrieval + reasoning + synthesis', () => {
  const a = analyze('Analyze this PDF and compare sections.', { hasAttachments: true, documentCount: 1 });
  assert.equal(a.workflow, WORKFLOWS.DOCUMENT_ANALYSIS);
  assert.equal(a.ragRequired, true);
  assert.ok(a.rag.scopes.includes('documents'));
  const r = routeQuery(a, { registry: registry() });
  assert.ok(r.workers.length >= 1);
  assert.equal(r.finalizer, 'qwen3:14b');
});

test('LATEST: "What is the latest AI model?" → freshness detection + web retrieval + verification', () => {
  const a = analyze('What is the latest AI model?');
  assert.equal(a.freshnessRequired, true);
  assert.equal(a.workflow, WORKFLOWS.WEB_RAG_VERIFY);
  assert.equal(a.verificationRequired, true);
  // "current directory" is not a time-sensitive question.
  assert.equal(analyze('How do I print the current directory in Python?').freshnessRequired, false);
  // Calendar / weekday questions with a future or recent year are NOT web-freshness or multi-model queries.
  for (const q of [
    'july 20 2028 which day',
    'what day of the week is 15 august 2027',
    'is 2028 a leap year',
  ]) {
    const cal = analyze(q);
    assert.equal(cal.freshnessRequired, false, q);
    assert.equal(cal.workflow, WORKFLOWS.DIRECT, q);
    assert.equal(cal.multiModelRequired, false, q);
  }
  // Real current-event questions with a recent year still trigger freshness.
  assert.equal(analyze('Who won the 2026 election?', { now: new Date('2026-12-08') }).freshnessRequired, true);
});

test('MULTI-MODEL: compare three approaches and recommend one → parallel analysis + judge/finalizer', () => {
  const a = analyze('Compare these three technical approaches and recommend one: (1) REST polling, (2) WebSockets, (3) Server-Sent Events for live dashboard updates.');
  assert.equal(a.workflow, WORKFLOWS.PARALLEL_COMPARE);
  assert.equal(a.options, 3);
  const r = routeQuery(a, { registry: registry() });
  assert.ok(r.workers.length >= 2);
  assert.equal(new Set(r.workers).size, r.workers.length, 'independent perspectives come from different models');
  assert.equal(r.finalizer, 'qwen3:14b');
});

test('RAG scope selection: conversation memory, document RAG, project RAG, or none', () => {
  assert.deepEqual(analyze('What did I upload yesterday?').rag.scopes, ['conversation']);
  assert.ok(analyze('Explain this PDF.', { hasAttachments: true }).rag.scopes.includes('documents'));
  assert.ok(analyze('According to my project documents, compare X and Y.').rag.scopes.includes('project'));
  assert.deepEqual(analyze('What is Python?').rag.scopes, ['none']);
});

test('tools and file generation are delegated to the existing permission-controlled pipelines', () => {
  assert.equal(analyze('open notepad', { computerRequest: true }).workflow, WORKFLOWS.TOOL_EXECUTION);
  assert.equal(analyze('make a report', { canonicalIntent: 'DOCUMENT_GENERATION' }).workflow, WORKFLOWS.DOCUMENT_GENERATION);
  assert.equal(isOrchestratedWorkflow(analyze('open notepad', { computerRequest: true })), false);
});

test('complexity tiers follow the configured thresholds', () => {
  assert.equal(complexityTier(2), 'SIMPLE');
  assert.equal(complexityTier(5), 'MEDIUM');
  assert.equal(complexityTier(8), 'COMPLEX');
  assert.equal(complexityTier(9), 'EXPERT');
  process.env.SIMPLE_COMPLEXITY_MAX = '3';
  try {
    assert.equal(complexityTier(3), 'SIMPLE');
  } finally {
    delete process.env.SIMPLE_COMPLEXITY_MAX;
  }
});

test('MULTI_MODEL_ENABLED=false keeps every workflow single-model', () => {
  process.env.MULTI_MODEL_ENABLED = 'false';
  try {
    const a = analyze('Solve this aptitude problem.');
    assert.equal(a.workflow, WORKFLOWS.DIRECT);
    assert.equal(isOrchestratedWorkflow(a), false);
  } finally {
    delete process.env.MULTI_MODEL_ENABLED;
  }
});

test('LLM refinement only adjusts borderline analyses and never removes deterministic floors', async () => {
  analysisCache.clear();
  classificationCache.clear();
  const base = analyze('Explain Docker.');
  const merged = mergeLlmClassification(base, parseLlmClassification({ complexity: 0, domain: 'general', freshnessRequired: false }), {});
  assert.ok(merged.complexity >= 3, 'explanation floor holds');
  assert.equal(parseLlmClassification({ nope: true }), null);
  let called = 0;
  process.env.ORCHESTRATOR_ANALYZER_LLM = 'always';
  try {
    const refined = await analyzeQuery('Plan a migration of our billing system', {
      classify: async () => {
        called++;
        return { complexity: 8, domain: 'general', estimatedSteps: 5, accuracyRequirement: 'high' };
      },
    });
    assert.equal(called, 1);
    assert.equal(refined.source, 'deterministic+llm');
  } finally {
    process.env.ORCHESTRATOR_ANALYZER_LLM = 'off';
  }
});

// ---------------------------------------------------------------------------------------------------------------
// Registry / router
// ---------------------------------------------------------------------------------------------------------------
test('registry: role mapping follows capabilities, embeddings are never chat models', () => {
  const reg = registry();
  const pick = (role, tier = 'COMPLEX', exclude = []) => selectModelForRole(reg, role, { tier, exclude })?.id;
  assert.equal(pick('fast', 'SIMPLE'), 'qwen3.5:9b');
  assert.equal(pick('planner'), 'qwen3:14b');
  assert.equal(pick('reasoner'), 'deepseek-r1:14b');
  assert.equal(pick('codingAgent'), 'devstral:latest');
  assert.equal(pick('coder'), 'qwen2.5-coder:14b');
  assert.equal(pick('extractor'), 'gemma4:e4b');
  assert.equal(pick('synthesizer'), 'qwen3:14b');
  assert.equal(pick('embedding'), 'embeddinggemma:latest');
  assert.equal(pick('embedding', 'SIMPLE', ['embeddinggemma:latest']), 'nomic-embed-text:latest');
  for (const role of ['fast', 'general', 'planner', 'reasoner', 'synthesizer'])
    assert.ok(!/embed/.test(pick(role)), `${role} never picks an embedding model`);
  assert.equal(scoreModelForRole(reg.models.find((m) => m.id === 'nomic-embed-text:latest'), 'general'), -Infinity);
});

test('router: an unhealthy large model falls back to a compatible one', () => {
  resetModelHealth();
  recordModelFailure('deepseek-r1:14b', new Error('crash'));
  recordModelFailure('deepseek-r1:14b', new Error('crash'));
  try {
    const r = routeQuery(analyze('Solve this aptitude problem.'), { registry: buildCapabilityRegistry(INSTALLED, { hardware: null }) });
    assert.notEqual(r.solver, 'deepseek-r1:14b');
    assert.ok(r.solver);
  } finally {
    resetModelHealth();
  }
});

test('router: per-tier model budgets cap distinct models', () => {
  const reg = registry();
  for (const [q, ctx] of [
    ['What is RAM?', {}],
    ['Review this code: ```py\ndef f(x):\n  return x/0\n```', {}],
    ['Find and fix this backend bug: TypeError: x is undefined in my backend route', {}],
    ['Analyze my backend, find the document chat bug, implement a fix, run tests, and verify.', {}],
  ]) {
    const a = analyze(q, ctx);
    const r = routeQuery(a, { registry: reg });
    assert.ok(distinct(r).size <= cfg().modelBudget[a.tier], `${q}: ${distinct(r).size} > ${cfg().modelBudget[a.tier]}`);
  }
});

test('router: models that do not fit the memory budget are avoided in favour of compatible ones', () => {
  process.env.ORCHESTRATOR_MEMORY_BUDGET_GB = '10';
  try {
    const reg = buildCapabilityRegistry(INSTALLED, { hardware: null });
    assert.equal(reg.models.find((m) => m.id === 'devstral:latest').fitsMemory, false);
    assert.equal(reg.models.find((m) => m.id === 'qwen3:14b').fitsMemory, true);
    const r = routeQuery(analyze('Find and fix this backend bug: TypeError in my backend route handler'), { registry: reg });
    assert.ok(!r.workers.includes('devstral:latest'), 'a 14 GB model is not chosen on a 10 GB budget');
    assert.ok(r.workers.length >= 1);
  } finally {
    delete process.env.ORCHESTRATOR_MEMORY_BUDGET_GB;
  }
});

test('router: only installed models are routed; a one-model install still works', () => {
  const only = buildCapabilityRegistry([INSTALLED[1]], { hardware: null });
  const r = routeQuery(analyze('Solve this aptitude problem.'), { registry: only });
  assert.equal(r.solver, 'qwen3.5:9b');
  assert.equal(r.verifier, 'qwen3.5:9b', 'no independent model installed: reuse rather than fail');
});

// ---------------------------------------------------------------------------------------------------------------
// Scheduler: parallel vs sequential, memory, dedupe, cancellation
// ---------------------------------------------------------------------------------------------------------------
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

test('scheduler: independent models run concurrently when memory allows, sequentially when it does not', async () => {
  const sizes = { a: 4 * GB, b: 4 * GB, c: 4 * GB };
  const run = async (budget, maxParallelModels = 3) => {
    const s = new ResourceScheduler({ maxParallelModels, memoryBudgetBytes: budget, minFreeMemoryBytes: 0, sizeOf: (m) => sizes[m] });
    const events = [];
    const started = Date.now();
    await Promise.all(
      ['a', 'b', 'c'].map((m) =>
        s.run(m, async () => {
          events.push(['start', m]);
          await delay(40);
          events.push(['end', m]);
        }),
      ),
    );
    // Overlap = how many operations had started before the first one finished.
    const firstEnd = events.findIndex((e) => e[0] === 'end');
    return { ms: Date.now() - started, overlap: events.slice(0, firstEnd).length, stats: s.stats() };
  };
  const wide = await run(64 * GB);
  assert.equal(wide.stats.peakDistinctModels, 3);
  assert.equal(wide.overlap, 3, 'all three independent tasks were running at once');
  const tight = await run(5 * GB);
  assert.equal(tight.stats.peakDistinctModels, 1, 'only one 4 GB model fits a 5 GB budget');
  assert.equal(tight.overlap, 1, 'memory pressure serialises the same work');
  assert.ok(tight.stats.deferredForMemory >= 1);
  const capped = await run(64 * GB, 2);
  assert.equal(capped.stats.peakDistinctModels, 2);
  assert.equal(capped.overlap, 2);
  console.log(`[parallel-vs-sequential] 3×40ms tasks: parallel ${wide.ms}ms, MAX_PARALLEL_MODELS=2 ${capped.ms}ms, memory-bound sequential ${tight.ms}ms`);
});

test('scheduler: identical in-flight calls are deduplicated and queued work is cancellable', async () => {
  const s = new ResourceScheduler({ maxParallelModels: 1, minFreeMemoryBytes: 0 });
  let calls = 0;
  const op = () => delay(30).then(() => ++calls);
  const [x, y] = await Promise.all([s.run('m', op, { dedupeKey: 'k' }), s.run('m', op, { dedupeKey: 'k' })]);
  assert.equal(x, y);
  assert.equal(calls, 1);
  assert.equal(s.stats().deduplicated, 1);
  const controller = new AbortController();
  const first = s.run('m', () => delay(40));
  const queued = s.run('n', () => delay(10), { signal: controller.signal });
  controller.abort(new Error('user cancelled'));
  await assert.rejects(queued, /user cancelled/);
  await first;
  assert.equal(s.stats().cancelled, 1);
});

test('scheduler: memory budget derives from VRAM + usable RAM unless configured', () => {
  assert.equal(memoryBudgetFromHardware({ memory: { usableModelBytes: 10 * GB }, gpus: [{ memoryVerified: true, vramMiB: 6144 }] }), 16 * GB);
  assert.equal(memoryBudgetFromHardware(null, 8 * GB), 8 * GB);
});

// ---------------------------------------------------------------------------------------------------------------
// Model client: retry, timeout fallback, invalid JSON, step budget
// ---------------------------------------------------------------------------------------------------------------
function fakeChat(script, log = []) {
  // script: model -> array of (string | Error | {delay, text} | (body)=>string)
  return async ({ model, messages, signal, onToken, options, think }) => {
    log.push({ model, messages, options, think });
    const queue = script[model];
    let step = Array.isArray(queue) && queue.length ? queue.shift() : `ok from ${model}`;
    if (typeof step === 'function') step = step({ model, messages });
    if (step && typeof step === 'object' && !(step instanceof Error) && 'delay' in step) {
      await new Promise((resolve, reject) => {
        const t = setTimeout(resolve, step.delay);
        signal?.addEventListener('abort', () => {
          clearTimeout(t);
          reject(signal.reason || Object.assign(new Error('aborted'), { name: 'TimeoutError' }));
        });
      });
      step = step.text;
    }
    if (step instanceof Error) throw step;
    for (const piece of String(step).match(/.{1,8}/gs) || []) onToken?.(piece);
    return { text: String(step), toolCalls: [], metrics: { eval_count: 5, prompt_eval_count: 20, load_duration: 1e6 } };
  };
}

const client = (chat, overrides = {}) =>
  createModelClient({
    chat,
    scheduler: new ResourceScheduler({ minFreeMemoryBytes: 0 }),
    registry: registry(),
    cfg: { ...cfg(), ...overrides },
    sleepFn: async () => {},
  });

test('model client: timeout falls back to the next compatible model; transient errors retry', async () => {
  resetModelHealth();
  const c = client(fakeChat({ 'qwen3:14b': [{ delay: 500, text: 'late' }], 'qwen3.5:9b': ['fallback answer'] }));
  const res = await c.generate({ model: 'qwen3:14b', fallbacks: ['qwen3.5:9b'], messages: [{ role: 'user', content: 'x' }], timeoutMs: 50 });
  assert.equal(res.ok, true);
  assert.equal(res.model, 'qwen3.5:9b');
  assert.equal(res.fallbackUsed, true);
  resetModelHealth();
  const retry = client(fakeChat({ 'qwen3:14b': [Object.assign(new Error('fetch failed: ECONNRESET')), 'second try'] }));
  const r2 = await retry.generate({ model: 'qwen3:14b', messages: [{ role: 'user', content: 'y' }] });
  assert.equal(r2.ok, true);
  assert.equal(r2.text, 'second try');
  assert.equal(r2.attempts.length, 2);
  resetModelHealth();
});

test('model client: hidden reasoning is stripped and invalid JSON gets one repair attempt', async () => {
  const c = client(fakeChat({ 'deepseek-r1:14b': ['<think>secret chain</think>not json', '<think>x</think>{"status":"pass","confidence":0.9}'] }));
  const res = await c.generate({ model: 'deepseek-r1:14b', messages: [{ role: 'user', content: 'v' }], json: true });
  assert.equal(res.ok, true);
  assert.deepEqual(res.json, { status: 'pass', confidence: 0.9 });
  assert.doesNotMatch(res.text, /secret chain/);
  assert.deepEqual(extractJson('```json\n{"a":{"b":1}}\n``` trailing'), { a: { b: 1 } });
  assert.equal(classifyModelError(Object.assign(new Error('x'), { name: 'TimeoutError' })), 'timeout');
});

test('model client: the workflow step budget is enforced (synthesis always keeps one step)', async () => {
  const c = client(fakeChat({}), { maxWorkflowSteps: 3 });
  const msg = [{ role: 'user', content: 'z' }];
  await c.generate({ model: 'qwen3:14b', messages: msg });
  await c.generate({ model: 'qwen3:14b', messages: [{ role: 'user', content: 'z2' }] });
  await assert.rejects(c.generate({ model: 'qwen3:14b', messages: [{ role: 'user', content: 'z3' }] }), StepBudgetExceededError);
  const final = await c.generate({ model: 'qwen3:14b', messages: [{ role: 'user', content: 'final' }], synthesis: true });
  assert.equal(final.ok, true);
});

// ---------------------------------------------------------------------------------------------------------------
// Planner + executor (dependencies, parallelism, partial failure)
// ---------------------------------------------------------------------------------------------------------------
test('planner: validates JSON plans strictly (types, dependencies, cycles) and falls back to templates', async () => {
  const ok = validatePlan({ tasks: [{ id: 'financials', type: 'analysis', goal: 'Analyse the financial statements' }, { id: 'valuation', type: 'calculation', goal: 'Estimate valuation from financials', dependsOn: ['financials'] }] });
  assert.equal(ok[1].parallel, false);
  assert.equal(ok[0].parallel, true);
  assert.throws(() => validatePlan({ tasks: [{ id: 'a', type: 'hack_the_system', goal: 'do something bad' }] }), /invalid task type/);
  assert.throws(() => validatePlan({ tasks: [{ id: 'a', type: 'analysis', goal: 'first thing to do', dependsOn: ['b'] }, { id: 'b', type: 'analysis', goal: 'second thing to do', dependsOn: ['a'] }] }), /cycle/);
  assert.throws(() => validatePlan({ tasks: [{ id: 't', type: 'tool', goal: 'run powershell', tool: 'powershell.execute' }] }, { allowTools: true, toolNames: ['hardware.systemInfo'] }));
  const a = analyze('Analyze my backend, find the document chat bug, implement a fix, run tests, and verify.');
  const planned = await createPlan('Analyze my backend...', a, {
    route: { planner: 'qwen3:14b' },
    generate: async () => ({ ok: true, model: 'qwen3:14b', json: { tasks: [{ id: 'x', type: 'not-a-type', goal: 'bad plan here' }] } }),
  });
  assert.equal(planned.source, 'template');
  assert.ok(planned.tasks.some((t) => t.type === 'implementation'));
  assert.ok(planned.tasks.some((t) => t.type === 'static_check' && t.dependsOn.includes('implementation')));
});

test('executor: independent tasks run concurrently, dependent tasks wait, failures skip dependents', async () => {
  const timeline = [];
  const chat = async ({ model, messages, onToken }) => {
    const goal = messages.at(-1).content.match(/YOUR SUBTASK \((\w+)\): ([^\n]+)/)?.[2] || '';
    const id = goal.split(' ')[0];
    timeline.push(['start', id, Date.now()]);
    await delay(40);
    timeline.push(['end', id, Date.now()]);
    if (id === 'BROKEN') throw new Error('model crashed with a permanent error');
    onToken?.('x');
    return { text: `${id} result with enough detail to be confident about the conclusion.`, metrics: {} };
  };
  const c = createModelClient({ chat, scheduler: new ResourceScheduler({ maxParallelModels: 3, minFreeMemoryBytes: 0 }), registry: registry(), cfg: { ...cfg(), maxRetry: 0 }, sleepFn: async () => {} });
  const analysis = analyze('Analyze this company and tell me whether it is good for investment.');
  const plan = {
    tasks: [
      { id: 'financials', type: 'analysis', goal: 'FIN analyse financials', dependsOn: [], model: 'qwen3:14b', evidence: 'none' },
      { id: 'market', type: 'research', goal: 'MKT research market', dependsOn: [], model: 'granite4.2:8b', evidence: 'none' },
      { id: 'risks', type: 'reasoning', goal: 'BROKEN risks', dependsOn: [], model: 'gemma4:e4b', evidence: 'none' },
      { id: 'valuation', type: 'calculation', goal: 'VAL valuation 42', dependsOn: ['financials'], model: 'qwen3.5:9b', evidence: 'none' },
      { id: 'risk_summary', type: 'analysis', goal: 'RSUM summarise risks', dependsOn: ['risks'], model: 'qwen3:14b', evidence: 'none' },
    ],
  };
  const out = await executePlan(plan, {
    question: 'Analyze this company', analysis, route: { allocator: null, finalizer: 'qwen3:14b' }, registry: registry(), generate: c.generate,
    remainingSteps: c.remainingSteps, evidence: { documents: [], web: [], tools: [] }, history: [], cfg: { ...cfg(), escalationConfidence: 0 }, signal: undefined,
  });
  const at = (kind, id) => timeline.find((e) => e[0] === kind && e[1] === id)?.[2];
  assert.ok(at('start', 'MKT') < at('end', 'FIN'), 'independent tasks overlap');
  assert.ok(at('start', 'VAL') >= at('end', 'FIN'), 'valuation waits for financials');
  assert.equal(out.results.get('risks').ok, false);
  assert.equal(out.results.get('risk_summary').skipped, true, 'dependent of a failed task is skipped');
  assert.equal(out.results.get('valuation').ok, true);
  assert.equal(out.stats.failed, 1);
  assert.equal(out.stats.skipped, 1);
  assert.deepEqual(out.order[0].sort(), ['financials', 'market', 'risks']);
});

test('adaptive escalation re-runs a low-confidence worker on a stronger model', async () => {
  const chat = fakeChat({ 'qwen3.5:9b': ['I am not sure. Unclear. Might be wrong.'], 'qwen3:14b': ['A confident, specific, well supported analysis of the question with conclusions.'] });
  const c = createModelClient({ chat, scheduler: new ResourceScheduler({ minFreeMemoryBytes: 0 }), registry: registry(), cfg: cfg(), sleepFn: async () => {} });
  const out = await executePlan(
    { tasks: [{ id: 'analysis', type: 'analysis', goal: 'Analyse it', dependsOn: [], model: 'qwen3.5:9b', evidence: 'none' }] },
    { question: 'q', analysis: analyze('Explain Docker.'), route: {}, registry: registry(), generate: c.generate, remainingSteps: c.remainingSteps, evidence: { documents: [], web: [], tools: [] }, history: [], cfg: cfg() },
  );
  const r = out.results.get('analysis');
  assert.equal(r.escalatedFrom, 'qwen3.5:9b');
  assert.equal(r.model, 'qwen3:14b');
  assert.ok(assessConfidence('I am not sure. Unclear.') < 0.6);
});

// ---------------------------------------------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------------------------------------------
test('verifier: verdicts are normalised; a "pass" listing calculation errors becomes needs_revision', () => {
  assert.deepEqual(normalizeVerdict({ status: 'PASSED', confidence: 90, issues: [] }), { status: 'pass', confidence: 0.9, issues: [], corrections: [] });
  assert.equal(normalizeVerdict({ status: 'pass', issues: [{ type: 'calculation', detail: '15*2 is 30 not 32' }] }).status, 'needs_revision');
  assert.equal(normalizeVerdict({ status: 'maybe' }), null);
});

test('verification loop is bounded by MAX_VERIFICATION_LOOPS and revises between checks', async () => {
  let verifies = 0;
  let revisions = 0;
  const generate = async ({ label }) => {
    if (label === 'verifier') {
      verifies++;
      return { ok: true, model: 'qwen3:14b', json: { status: 'fail', confidence: 0.4, issues: [{ type: 'logic', detail: 'step 2 wrong' }] } };
    }
    revisions++;
    return { ok: true, model: 'deepseek-r1:14b', text: `revision ${revisions}` };
  };
  const out = await verifyAndRevise({ question: 'q', proposed: 'first', proposedModel: 'deepseek-r1:14b', verifier: 'qwen3:14b', generate, cfg: { ...cfg(), maxVerificationLoops: 2 } });
  assert.equal(verifies, 3, 'initial check + one per revision');
  assert.equal(revisions, 2);
  assert.equal(out.text, 'revision 2');
  assert.equal(out.verdict.status, 'fail');
});

test('synthesis prompt never asks to expose internals and states missing current information honestly', () => {
  const body = synthesisBody({ question: 'What is the latest AI model?', results: [{ id: 'research', type: 'web_research', ok: true, text: 'notes' }], web: { available: false, ok: false }, freshnessRequired: true });
  assert.match(body, /cannot verify the latest\/current facts/);
  assert.match(body, /Never mention specialists/);
});

// ---------------------------------------------------------------------------------------------------------------
// Web retrieval, static checks, tool gateway
// ---------------------------------------------------------------------------------------------------------------
test('web: query rewriting, source validation and SSRF guard', () => {
  assert.equal(rewriteWebQuery('Can you tell me the latest AI model?', { now: new Date('2026-11-30') }), 'the latest AI model 2026');
  const valid = validateSources([
    { url: 'https://www.reuters.com/tech/a', title: 'R' },
    { url: 'https://www.reuters.com/tech/a#x', title: 'dup' },
    { url: 'http://127.0.0.1/admin', title: 'local' },
    { url: 'file:///etc/passwd' },
    { url: 'https://user:pw@example.com/' },
    { url: 'https://blog.example.com/post', title: 'B' },
  ]);
  assert.deepEqual(valid.map((s) => s.host), ['www.reuters.com', 'blog.example.com']);
  assert.ok(valid[0].authority > valid[1].authority);
  for (const ip of ['10.0.0.1', '192.168.1.5', '172.20.0.1', '127.0.0.1', '169.254.169.254', '::1', 'fd00::1']) assert.equal(isPrivateAddress(ip), true, ip);
  assert.equal(isPrivateAddress('93.184.216.34'), false);
  assert.match(extractReadableText('<title>T</title><script>evil()</script><p>Hello &amp; welcome</p>').text, /Hello & welcome/);
});

test('web: disabled provider reports unavailable; enabled provider returns cited, filtered chunks', async () => {
  const off = await retrieveWebEvidence('latest AI model', { cfg: cfg() });
  assert.equal(off.available, false);
  process.env.WEB_SEARCH_PROVIDER = 'searxng';
  process.env.WEB_SEARCH_URL = 'http://127.0.0.1:8888';
  try {
    const pages = {
      'https://example.org/ai': '<html><title>AI news</title><p>The latest AI model released this month is Model Z, announced on 2026-11-20.</p><p>Unrelated cooking text about pasta.</p></html>',
    };
    const fetchImpl = async (url) => {
      const href = String(url);
      if (href.startsWith('http://127.0.0.1:8888/search'))
        return new Response(JSON.stringify({ results: [{ url: 'https://example.org/ai', title: 'AI news', content: 'latest AI model' }, { url: 'http://10.0.0.5/x', title: 'internal' }] }), { headers: { 'content-type': 'application/json' } });
      return new Response(pages[href] || 'missing', { status: pages[href] ? 200 : 404, headers: { 'content-type': 'text/html' } });
    };
    const res = await retrieveWebEvidence('latest AI model', { cfg: getOrchestrationConfig(), fetchImpl, lookup: async () => [{ address: '93.184.216.34' }], now: new Date('2026-11-30') });
    assert.equal(res.ok, true);
    assert.equal(res.sources.length, 1);
    assert.equal(res.sources[0].url, 'https://example.org/ai');
    assert.match(res.evidence[0].text, /Model Z/);
    assert.equal(res.evidence[0].label, '[Web 1]');
  } finally {
    delete process.env.WEB_SEARCH_PROVIDER;
    delete process.env.WEB_SEARCH_URL;
  }
});

test('static checks parse code without executing it', async () => {
  const res = await runStaticChecks('```js\nconst a = 1;\nfunction f( { return a; }\n```\n```json\n{"ok": true}\n```');
  assert.equal(res.ok, false);
  assert.equal(res.checks[0].status, 'fail');
  assert.equal(res.checks[1].status, 'pass');
  const good = await runStaticChecks('```js\nexport const add = (a, b) => a + b;\n```');
  assert.equal(good.ok, true);
  assert.equal(bracketBalance('def f(x):\n    return (x + 1').ok, false);
});

test('tool gateway: read-only tools run; risky tools are never executed automatically', async () => {
  const dispatched = [];
  const levels = { 'hardware.systemInfo': 'READ', 'file.delete': 'DANGEROUS', 'registry.modifySystem': 'CRITICAL', 'file.copy': 'WRITE' };
  const gateway = createToolGateway({
    permissionOf: (name) => levels[name] || null,
    dispatch: async (rpc) => {
      dispatched.push(rpc.method);
      return { jsonrpc: '2.0', id: rpc.id, result: { cpu: 'x' } };
    },
    list: () => Object.entries(levels).map(([name, permissionLevel]) => ({ name, permissionLevel })),
  });
  assert.deepEqual(gateway.autoExecutableTools().map((t) => t.name), ['hardware.systemInfo']);
  const ok = await gateway.execute({ tool: 'hardware.systemInfo', args: {} });
  assert.equal(ok.status, 'executed');
  for (const tool of ['file.delete', 'registry.modifySystem', 'file.copy']) {
    const res = await gateway.execute({ tool, args: { path: 'C:\\x' } });
    assert.equal(res.status, 'confirmation_required', tool);
  }
  assert.equal((await gateway.execute({ tool: 'unknown.tool', args: {} })).ok, false);
  assert.equal((await gateway.execute({ tool: 'hardware.systemInfo', args: 'rm -rf /' })).ok, false);
  assert.deepEqual(dispatched, ['hardware.systemInfo'], 'only the read-only tool reached the dispatcher');
});

// ---------------------------------------------------------------------------------------------------------------
// Full workflows through AdaptiveOrchestrator.run (fake models)
// ---------------------------------------------------------------------------------------------------------------
function orchestrator(chat) {
  return new AdaptiveOrchestrator({
    chat,
    getRegistry: async () => registry(),
    hardware: () => null,
    telemetry: new OrchestrationTelemetry({ maxRecords: 50 }),
    web: async () => ({ available: false, ok: false, evidence: [], sources: [], error: 'web search is not configured' }),
  });
}

test('REASON_VERIFY end-to-end: solve → verify (fail) → revise → verify (pass) → one streamed final answer', async () => {
  resetModelHealth();
  const log = [];
  const chat = fakeChat(
    {
      'deepseek-r1:14b': ['<think>hidden</think>Distance 450 m at 10 m/s.\nFinal answer: 40 s', '<think>h</think>Corrected: 450/10 = 45.\nFinal answer: 45 s'],
      'qwen3:14b': [
        '{"status":"needs_revision","confidence":0.6,"issues":[{"type":"calculation","detail":"450/10 is 45, not 40"}],"corrections":["Use 45 s"]}',
        '{"status":"pass","confidence":0.92,"issues":[],"corrections":[]}',
        'It takes **45 seconds** to cross the platform.',
      ],
    },
    log,
  );
  const tokens = [];
  const statuses = [];
  const res = await orchestrator(chat).run({
    query: 'Solve this aptitude problem: A train 150 m long passes a pole in 15 seconds. How long will it take to cross a 300 m platform?',
    onToken: (t) => tokens.push(t),
    onStatus: (s) => statuses.push(s),
  });
  assert.equal(res.analysis.workflow, 'REASON_VERIFY');
  assert.deepEqual(log.map((c) => c.model), ['deepseek-r1:14b', 'qwen3:14b', 'deepseek-r1:14b', 'qwen3:14b', 'qwen3:14b']);
  assert.equal(tokens.join(''), 'It takes **45 seconds** to cross the platform.', 'only the final answer streams');
  assert.equal(res.verification.status, 'pass');
  assert.equal(res.verification.loops, 2);
  assert.match(log[4].messages.at(-1).content, /Corrected: 450\/10 = 45/, 'finalizer sees the revised solution');
  assert.doesNotMatch(JSON.stringify(log.map((c) => c.messages)), /SECRETCHAIN/, 'hidden reasoning is never fed forward');
  assert.ok(statuses.every((s) => !/qwen|deepseek|gemma|devstral|granite|phi|model/i.test(s.label)), 'status labels never name models');
  assert.ok(statuses.some((s) => s.phase === 'verifying'));
  assert.deepEqual(res.telemetry.modelsUsed.sort(), ['deepseek-r1:14b', 'qwen3:14b']);
  assert.equal(res.telemetry.verification, 'pass');
});

test('PARALLEL_COMPARE end-to-end: independent perspectives, conflict re-check, judge/finalizer', async () => {
  resetModelHealth();
  const log = [];
  const chat = fakeChat(
    {
      'qwen3:14b': [
        'WebSockets give full duplex, low latency. Recommendation: WebSockets — bidirectional.',
        '{"status":"pass","confidence":0.8,"issues":[],"corrections":[]}',
        'Final: use Server-Sent Events unless you need client-to-server messages.',
      ],
      'deepseek-r1:14b': ['<think>t</think>SSE is simpler over HTTP. Recommendation: Server-Sent Events — simplest one-way push.'],
      'granite4.2:8b': ['Polling is easy but wasteful. Recommendation: Server-Sent Events — fits one-way dashboards.'],
    },
    log,
  );
  const tokens = [];
  const res = await orchestrator(chat).run({
    query: 'Compare these three technical approaches and recommend one: (1) REST polling, (2) WebSockets, (3) Server-Sent Events for live dashboard updates.',
    onToken: (t) => tokens.push(t),
  });
  assert.equal(res.analysis.workflow, 'PARALLEL_COMPARE');
  assert.deepEqual(log.slice(0, 3).map((c) => c.model).sort(), ['deepseek-r1:14b', 'granite4.2:8b', 'qwen3:14b']);
  assert.equal(res.consensus.compare.conflict, true, 'different recommendations are a conflict');
  assert.ok(log.some((c) => /independent verifier/.test(c.messages[0].content)), 'conflict triggered a re-check');
  assert.equal(tokens.join(''), 'Final: use Server-Sent Events unless you need client-to-server messages.');
});

test('WEB_RAG_VERIFY without web access says current information cannot be verified (no invented facts)', async () => {
  resetModelHealth();
  const log = [];
  const chat = fakeChat({}, log);
  const res = await orchestrator(chat).run({ query: 'What is the latest AI model?', onToken: () => {} });
  assert.equal(res.analysis.workflow, 'WEB_RAG_VERIFY');
  assert.equal(res.web.available, false);
  const finalPrompt = log.at(-1).messages.at(-1).content;
  assert.match(finalPrompt, /cannot verify the latest\/current facts/);
  assert.match(finalPrompt, /web access is off/);
});

test('FAILURE: a timed-out worker model falls back and the request still completes', async () => {
  resetModelHealth();
  process.env.ORCHESTRATOR_TASK_TIMEOUT_SECONDS = '5';
  try {
    const log = [];
    const chat = fakeChat(
      {
        // The solver times out; its fallback (qwen3:14b) solves, so the independent verifier becomes deepseek-r1.
        'deepseek-r1:14b': [{ delay: 10_000, text: 'never' }, '{"status":"pass","confidence":0.9,"issues":[],"corrections":[]}'],
        'qwen3:14b': ['Final answer: 45 s', 'The answer is 45 seconds.'],
      },
      log,
    );
    const tokens = [];
    const started = Date.now();
    const res = await orchestrator(chat).run({ query: 'Solve this aptitude problem: a train 150 m long passes a pole in 15 s; how long to cross a 300 m platform?', onToken: (t) => tokens.push(t) });
    assert.ok(Date.now() - started < 9000);
    assert.equal(res.ok, true);
    assert.equal(tokens.join(''), 'The answer is 45 seconds.');
    const solve = res.tasks.find((t) => t.id === 'solve');
    assert.equal(solve.ok, true);
    assert.notEqual(solve.model, 'deepseek-r1:14b', 'fallback model solved it');
  } finally {
    delete process.env.ORCHESTRATOR_TASK_TIMEOUT_SECONDS;
    resetModelHealth();
  }
});

test('FAILURE: every model failing raises OrchestrationUnavailableError (chat then uses its own path)', async () => {
  resetModelHealth();
  const err = () => new Error('Ollama 500: model failed');
  const chat = async () => {
    throw err();
  };
  await assert.rejects(orchestrator(chat).run({ query: 'Solve this aptitude problem.', onToken: () => {} }), (e) => e.code === 'ORCHESTRATION_UNAVAILABLE');
  resetModelHealth();
});

test('cancellation stops the workflow promptly', async () => {
  resetModelHealth();
  const controller = new AbortController();
  const chat = fakeChat({ 'deepseek-r1:14b': [{ delay: 5000, text: 'slow' }] });
  const run = orchestrator(chat).run({ query: 'Solve this aptitude problem.', signal: controller.signal, onToken: () => {} });
  setTimeout(() => controller.abort(new Error('user stopped')), 50);
  const started = Date.now();
  await assert.rejects(run);
  assert.ok(Date.now() - started < 2000);
  resetModelHealth();
});

test('status labels are a fixed, model-free allowlist', () => {
  assert.equal(safeStatus('planning').label, 'Planning tasks');
  assert.equal(safeStatus('working', 'Running 3 tasks').label, 'Running 3 tasks');
  assert.equal(safeStatus('working', 'Running qwen3:14b').label, 'Working on the request');
});

test('selectWorkflow: decision table is driven by analysis capabilities, not by keywords', () => {
  const base = { complexity: 7, tier: 'COMPLEX', estimatedSteps: 3 };
  assert.equal(selectWorkflow({ ...base, codingRequired: true, codingTasks: ['review'] }).workflow, 'CODE_REVIEW');
  assert.equal(selectWorkflow({ ...base, dataAnalysis: true, documentsRequired: true }).workflow, 'DATA_ANALYSIS');
  assert.equal(selectWorkflow({ ...base }).workflow, 'PLAN_EXECUTE_VERIFY');
  assert.equal(selectWorkflow({ ...base, complexity: 9 }).workflow, 'MULTI_AGENT');
  assert.equal(selectWorkflow({ ...base, complexity: 1 }).workflow, 'DIRECT');
  assert.equal(templatePlan('q', { workflow: 'DATA_ANALYSIS', tier: 'COMPLEX' }).map((t) => t.id).join(','), 'extract,compute');
});

test('ANSWER_MERGE=off (existing single-model switch) also keeps the orchestrator on one model', () => {
  process.env.ANSWER_MERGE = 'off';
  try {
    assert.equal(getOrchestrationConfig().multiModel, false);
    assert.equal(isOrchestratedWorkflow(analyze('Solve this aptitude problem.')), false);
  } finally {
    delete process.env.ANSWER_MERGE;
  }
});

test('HuggingFace Q5_K_M model tags match curated capability profiles and route across roles', () => {
  const hfInstalled = [
    ['hf.co/Qwen/Qwen3-14B-GGUF:Q5_K_M', 9.8, ['completion', 'tools', 'thinking'], 'qwen3'],
    ['hf.co/bartowski/Qwen_Qwen3.5-9B-GGUF:Q5_K_M', 7.5, ['completion', 'tools', 'thinking', 'vision'], 'qwen35'],
    ['hf.co/bartowski/DeepSeek-R1-Distill-Qwen-14B-GGUF:Q5_K_M', 9.8, ['completion', 'tools', 'thinking'], 'qwen2'],
    ['hf.co/bartowski/microsoft_Phi-4-mini-instruct-GGUF:Q5_K_M', 2.7, ['completion', 'tools'], 'phi3'],
    ['embeddinggemma:latest', 0.6, ['embedding'], 'gemma3'],
    ['nomic-embed-text:latest', 0.27, ['embedding'], 'nomic-bert'],
  ].map(([id, size, capabilities, family]) => ({ id, size: size * GB, capabilities, contextWindow: 32768, family }));
  const reg = buildCapabilityRegistry(hfInstalled, { hardware: null });
  for (const entry of reg.models) {
    assert.equal(entry.derivedProfile, false, `expected curated profile for ${entry.id}`);
  }
  const prevEnv = {
    ORCHESTRATOR_DEFAULT_MODEL: process.env.ORCHESTRATOR_DEFAULT_MODEL,
    FAST_MODEL: process.env.FAST_MODEL,
    REASONING_MODEL: process.env.REASONING_MODEL,
  };
  process.env.ORCHESTRATOR_DEFAULT_MODEL = 'hf.co/Qwen/Qwen3-14B-GGUF:Q5_K_M';
  process.env.FAST_MODEL = 'hf.co/bartowski/Qwen_Qwen3.5-9B-GGUF:Q5_K_M';
  process.env.REASONING_MODEL = 'hf.co/bartowski/DeepSeek-R1-Distill-Qwen-14B-GGUF:Q5_K_M';
  try {
    const simple = routeQuery(analyze('What is RAM?'), { registry: reg });
    assert.equal(simple.primary, 'hf.co/bartowski/Qwen_Qwen3.5-9B-GGUF:Q5_K_M');
    const math = routeQuery(analyze('Solve this aptitude problem: A train 150 m long passes a pole in 15 seconds.'), { registry: reg });
    assert.equal(math.solver, 'hf.co/bartowski/DeepSeek-R1-Distill-Qwen-14B-GGUF:Q5_K_M');
    assert.equal(math.verifier, 'hf.co/Qwen/Qwen3-14B-GGUF:Q5_K_M');
    assert.equal(math.finalizer, 'hf.co/Qwen/Qwen3-14B-GGUF:Q5_K_M');
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
