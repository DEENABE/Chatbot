// Query-based model routing — unit tests (no Ollama: the real analyzer → router → orchestrator run against fake
// models). Covers the 60-query evaluation set, the strict decision schema, the classifier interface, configurable
// thresholds and weights, role fallback when a model is missing, embedding models never generating, the large-model
// concurrency limit, and honest verification status.
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.ORCHESTRATOR_LOG = 'off';
process.env.ORCHESTRATOR_ANALYZER_LLM = 'off';
process.env.QUERY_ROUTING_ENABLED = 'true';
process.env.MULTI_MODEL_ENABLED = 'true';
process.env.ORCHESTRATOR_ENABLED = 'true';

const { evaluate, SPEC_MODELS } = await import('../scripts/routing-eval.mjs');
const { EVAL_QUERIES, CATEGORY_ROLE_HINTS } = await import('../scripts/routing-eval-queries.mjs');
const {
  decideRouting,
  validateRoutingDecision,
  parseRoutingDecision,
  fallbackRoutingDecision,
  resolveRoutingDecision,
  resolveWeights,
  modeForScore,
  setComplexityClassifier,
  extractRoutingFeatures,
  FEATURE_KEYS,
  DEFAULT_FEATURE_WEIGHTS,
} = await import('../src/orchestration/routingPolicy.js');
const { analyzeQueryDeterministic } = await import('../src/orchestration/queryAnalyzer.js');
const { buildCapabilityRegistry } = await import('../src/orchestration/capabilityRegistry.js');
const { buildModelRegistry, validateModelRegistry } = await import('../src/orchestration/modelRegistry.js');
const { ResourceScheduler } = await import('../src/orchestration/scheduler.js');
const { AdaptiveOrchestrator } = await import('../src/orchestration/index.js');
const { OrchestrationTelemetry } = await import('../src/orchestration/telemetry.js');
const { resetModelHealth } = await import('../src/intelligence/modelRoles.js');

const QWEN35 = 'hf.co/bartowski/Qwen_Qwen3.5-9B-GGUF:Q5_K_M';
const QWEN3 = 'hf.co/Qwen/Qwen3-14B-GGUF:Q5_K_M';
const DEEPSEEK = 'hf.co/bartowski/DeepSeek-R1-Distill-Qwen-14B-GGUF:Q5_K_M';
const PHI = 'hf.co/bartowski/microsoft_Phi-4-mini-instruct-GGUF:Q5_K_M';
const EMBEDDERS = ['embeddinggemma:latest', 'nomic-embed-text:latest'];
const registry = buildCapabilityRegistry(SPEC_MODELS, { hardware: null });
const decide = (query, context = {}) => decideRouting(analyzeQueryDeterministic(query, context), query, context);

// ---- the evaluation set --------------------------------------------------------------------------------------
const rows = await evaluate();
const byId = Object.fromEntries(rows.map((r) => [r.id, r]));

test('the evaluation set has at least 50 representative queries across the required categories', () => {
  assert.ok(EVAL_QUERIES.length >= 50, `${EVAL_QUERIES.length} queries`);
  const categories = new Set(EVAL_QUERIES.map((q) => q.category));
  for (const c of ['conversation', 'tamil', 'english', 'math', 'logic', 'coding', 'debugging', 'technical', 'architecture', 'database', 'rbac', 'rag', 'documents', 'memory', 'summary', 'extraction', 'multistep'])
    assert.ok(categories.has(c), `category ${c} is covered`);
});

test('every query lands in its expected (or an accepted alternative) execution mode', () => {
  const misses = rows.filter((r) => !r.acceptModes.includes(r.mode)).map((r) => `#${r.id} ${r.category}: expected ${r.acceptModes.join('|')}, got ${r.mode}`);
  assert.deepEqual(misses, []);
  const exact = rows.filter((r) => r.mode === r.expectMode).length;
  assert.ok(exact / rows.length >= 0.9, `exact agreement ${exact}/${rows.length}`);
});

test('FAST uses exactly one model and never a verifier or judge', () => {
  for (const r of rows.filter((x) => x.mode === 'FAST')) {
    assert.equal(r.executedModels.length, 1, `#${r.id}`);
    assert.equal(r.verifierCalls, 0, `#${r.id}`);
    assert.ok(r.modelCalls <= 1, `#${r.id}: ${r.calls.join(', ')}`);
  }
});

test('SMART uses one specialist; a second model only as an independent verifier when the task needs one', () => {
  for (const r of rows.filter((x) => x.mode === 'SMART')) {
    assert.equal(r.workerCalls, 1, `#${r.id}: one specialist`);
    assert.ok(r.executedModels.length <= 2, `#${r.id}`);
    if (!r.verificationRequired) assert.equal(r.verifierCalls, 0, `#${r.id}: no check when not required`);
    if (r.verifierCalls) assert.ok(r.verificationRequired, `#${r.id}: a check only when required`);
  }
});

test('MULTI runs exactly two specialists and no judge', () => {
  for (const r of rows.filter((x) => x.mode === 'MULTI')) {
    assert.equal(r.executedModels.length, 2, `#${r.id}`);
    assert.equal(r.workerCalls, 2, `#${r.id}`);
    assert.equal(r.verifierCalls, 0, `#${r.id}`);
  }
});

test('EXPERT runs at most three models with one cross-verification', () => {
  const expert = rows.filter((x) => x.mode === 'EXPERT');
  assert.ok(expert.length >= 3);
  for (const r of expert) {
    assert.ok(r.executedModels.length <= 3, `#${r.id}`);
    assert.ok(r.workerCalls <= 3, `#${r.id}`);
    assert.equal(r.verifierCalls, 1, `#${r.id}`);
  }
});

test('no query ever runs every installed chat model, and embedding models never generate', () => {
  for (const r of rows) {
    assert.ok(r.executedModels.length < 4, `#${r.id} ran ${r.executedModels.length} models`);
    for (const c of r.calls) assert.ok(!/EmbeddingGemma|Nomic|embed/i.test(c), `#${r.id}: ${c}`);
  }
});

test('task roles: maths and logic go to DeepSeek R1, extraction and short summaries to Phi-4 mini', () => {
  for (const id of [12, 13, 14, 29, 39, 40, 41]) assert.equal(byId[id].calls[0], 'worker:DeepSeek R1 14B', `#${id}`);
  for (const id of [54, 55, 56]) assert.deepEqual(byId[id].executedModels, ['Phi-4 mini'], `#${id}`);
  for (const id of [1, 4, 15, 26, 52]) assert.deepEqual(byId[id].executedModels, ['Qwen3.5 9B'], `#${id}`);
  assert.deepEqual(new Set(byId[24].executedModels), new Set(['Qwen3.5 9B', 'Qwen3 14B', 'DeepSeek R1 14B']));
  assert.deepEqual(new Set(byId[22].executedModels), new Set(['Qwen3.5 9B', 'Qwen3 14B']));
  for (const q of EVAL_QUERIES.filter((x) => CATEGORY_ROLE_HINTS[x.category])) {
    const d = decide(q.query, { documentCount: q.documents || 0, hasAttachments: Boolean(q.documents) });
    assert.ok(d.selected_models.every((role) => CATEGORY_ROLE_HINTS[q.category].includes(role)), `#${q.id}: ${d.selected_models}`);
  }
});

test('a decision is valid against the strict schema and carries no query text', () => {
  for (const q of EVAL_QUERIES) {
    const d = decide(q.query, { documentCount: q.documents || 0, hasAttachments: Boolean(q.documents) });
    const v = validateRoutingDecision(d);
    assert.ok(v.ok, `#${q.id}: ${v.errors.join('; ')}`);
    assert.ok(Number.isInteger(d.complexity_score) && d.complexity_score >= 0 && d.complexity_score <= 100);
    for (const k of FEATURE_KEYS) assert.ok(d.features[k] >= 0 && d.features[k] <= 1, `#${q.id} ${k}`);
    if (q.query.length > 20) assert.ok(!JSON.stringify(d).includes(q.query.slice(0, 20)), `#${q.id}: decision must not echo the query`);
  }
});

// ---- schema: never trust malformed routing JSON --------------------------------------------------------------
test('malformed or unsafe routing JSON is rejected', () => {
  const good = decide('Compare REST and GraphQL.');
  assert.ok(validateRoutingDecision(good).ok);
  const bad = [
    'not json',
    '[]',
    null,
    { ...good, extra: 1 },
    { ...good, execution_mode: 'turbo' },
    { ...good, complexity_score: 140 },
    { ...good, complexity_score: 42.5 },
    { ...good, selected_models: [] },
    { ...good, selected_models: ['embedding_primary'] },
    { ...good, selected_models: ['primary_model', 'primary_model'] },
    { ...good, execution_mode: 'fast', selected_models: ['primary_model'], verification_required: true, verifier_model: 'reasoning_model' },
    { ...good, execution_mode: 'multi', selected_models: ['primary_model'] },
    { ...good, execution_mode: 'multi', selected_models: ['primary_model', 'technical_model'], judge_required: true },
    { ...good, execution_mode: 'expert', selected_models: ['primary_model', 'technical_model', 'reasoning_model', 'light_model'] },
    { ...good, verification_required: true, verifier_model: null },
    { ...good, features: { ...good.features, reasoningDepth: 3 } },
    { ...good, task_type: 'launch_rockets' },
  ];
  for (const b of bad) assert.equal(parseRoutingDecision(typeof b === 'string' ? b : JSON.stringify(b)), null, JSON.stringify(b)?.slice(0, 80));
  assert.deepEqual(parseRoutingDecision(JSON.stringify(good)), good);
});

test('router fallback: the primary model alone, never all models', () => {
  const f = fallbackRoutingDecision('analysis failed');
  assert.ok(validateRoutingDecision(f).ok);
  assert.equal(f.execution_mode, 'fast');
  assert.deepEqual(f.selected_models, ['primary_model']);
  const res = resolveRoutingDecision(f, registry);
  assert.deepEqual(res.models, [QWEN35]);
  assert.equal(res.verifier, null);
});

// ---- classifier interface, thresholds and weights ------------------------------------------------------------
test('the score uses several features, not length: a long simple request stays FAST', () => {
  const long = `Tell me a fun fact about octopuses. ${'Please keep it friendly and light. '.repeat(40)}`;
  const d = decide(long);
  assert.equal(d.execution_mode, 'fast');
  assert.ok(d.raw_score <= 30, `raw score ${d.raw_score}`);
  const { features } = extractRoutingFeatures(analyzeQueryDeterministic(long), long);
  for (const k of ['technicalComplexity', 'architecture', 'comparison', 'verification']) assert.equal(features[k], 0, k);
  assert.ok(features.reasoningDepth <= 0.3);
});

test('thresholds are configurable', () => {
  const t = { fastMax: 30, smartMax: 60, multiMax: 80 };
  assert.deepEqual([0, 30, 31, 60, 61, 80, 81, 100].map((s) => modeForScore(s, t)), ['FAST', 'FAST', 'SMART', 'SMART', 'MULTI', 'MULTI', 'EXPERT', 'EXPERT']);
  const before = process.env.ROUTER_FAST_MAX;
  process.env.ROUTER_FAST_MAX = '3';
  try {
    assert.equal(decide('Write a Python function to reverse a string.').execution_mode, 'smart', 'raw score 7 is above a FAST max of 3');
  } finally {
    if (before === undefined) delete process.env.ROUTER_FAST_MAX;
    else process.env.ROUTER_FAST_MAX = before;
  }
});

test('feature weights are re-normalised to 100 and invalid overrides are ignored', () => {
  const w = resolveWeights({ reasoningDepth: 40, subtasks: -5, bogus: 99 });
  assert.equal(Math.round(Object.values(w).reduce((a, b) => a + b, 0)), 100);
  assert.ok(w.reasoningDepth > DEFAULT_FEATURE_WEIGHTS.reasoningDepth);
  assert.equal(Object.keys(w).length, FEATURE_KEYS.length);
});

test('a custom classifier can be installed; a failing one falls back to the rules', () => {
  try {
    setComplexityClassifier({ name: 'always-high', classify: () => ({ score: 95, confidence: 0.6 }) });
    const d = decide('What is the capital of Australia?');
    assert.equal(d.classifier, 'always-high');
    assert.ok(d.raw_score >= 81);
    setComplexityClassifier({ name: 'broken', classify: () => { throw new Error('model file missing'); } });
    const r = decide('What is the capital of Australia?');
    assert.equal(r.classifier, 'rules');
    assert.equal(r.execution_mode, 'fast');
    setComplexityClassifier({ name: 'garbage', classify: () => ({ score: 'high' }) });
    assert.equal(decide('hi').classifier, 'rules');
  } finally {
    setComplexityClassifier(null);
  }
});

// ---- model registry: availability, fallbacks, embeddings -----------------------------------------------------
test('registry: every role resolves to its installed model; embedding models carry no generation parameters', () => {
  const entries = buildModelRegistry(registry, [{ name: QWEN35, size_vram: 4.4e9, size: 7.3e9 }], { activeEmbedding: 'embeddinggemma:latest' });
  const map = Object.fromEntries(entries.map((e) => [e.id, e]));
  assert.equal(map.primary_model.ollamaName, QWEN35);
  assert.equal(map.primary_model.status, 'loaded');
  assert.equal(map.technical_model.status, 'unloaded');
  assert.equal(map.reasoning_model.ollamaName, DEEPSEEK);
  assert.equal(map.light_model.ollamaName, PHI);
  for (const e of entries.filter((x) => x.kind === 'embedding')) assert.equal(e.generation, null);
  assert.ok(map.technical_model.resources.large, '14B Q5 is a large model');
  const v = validateModelRegistry(entries, { activeEmbedding: 'embeddinggemma:latest' });
  assert.ok(v.ok);
  assert.deepEqual(v.missing, []);
});

test('a missing model is reported and its tasks fall back to another installed model', () => {
  const without = buildCapabilityRegistry(SPEC_MODELS.filter((m) => m.id !== DEEPSEEK), { hardware: null });
  const entries = buildModelRegistry(without, []);
  const v = validateModelRegistry(entries);
  assert.ok(v.missing.some((m) => m.role === 'reasoning_model'));
  assert.ok(v.warnings.some((w) => /reasoning_model/.test(w)));
  const d = decide('Find the derivative of x^3 * sin(x).');
  const res = resolveRoutingDecision(d, without);
  assert.ok(res.models.length >= 1 && !res.models.includes(DEEPSEEK));
  assert.ok(res.models.every((m) => !EMBEDDERS.includes(m)));
  assert.ok(res.fallbacks.length >= 1, 'the fallback is recorded');
});

test('a one-model install still answers every mode with that model, and verification is honestly unavailable', () => {
  const one = buildCapabilityRegistry(SPEC_MODELS.filter((m) => m.id === QWEN35 || EMBEDDERS.includes(m.id)), { hardware: null });
  for (const q of ['hi', 'Find the derivative of x^3 * sin(x).', 'Design an enterprise architecture for a multi-tenant SaaS billing platform: services, data model, event flow, security and disaster recovery.']) {
    const res = resolveRoutingDecision(decide(q), one);
    assert.deepEqual(res.models, [QWEN35], q);
    if (res.mode !== 'FAST') assert.notEqual(res.verification, 'independent', `${q}: no independent verifier exists`);
  }
});

test('embedding models are never resolved for any generation role', () => {
  const embedOnly = buildCapabilityRegistry(SPEC_MODELS.filter((m) => EMBEDDERS.includes(m.id)), { hardware: null });
  const res = resolveRoutingDecision(decide('hi'), embedOnly);
  assert.deepEqual(res.models, []);
});

// ---- resources -----------------------------------------------------------------------------------------------
test('scheduler: two large (14B) models never run at the same time; small ones may', async () => {
  const sizes = { [QWEN3]: 10.5e9, [DEEPSEEK]: 10.5e9, [QWEN35]: 7.3e9, [PHI]: 2.8e9 };
  const s = new ResourceScheduler({ maxParallelModels: 3, maxLargeConcurrent: 1, largeModelBytes: 9 * 1024 ** 3, sizeOf: (m) => sizes[m], freeMemory: () => 64e9 });
  let activeLarge = 0;
  let peakLarge = 0;
  const op = (m) => async () => {
    if (sizes[m] >= 9 * 1024 ** 3) peakLarge = Math.max(peakLarge, ++activeLarge);
    await new Promise((r) => setTimeout(r, 20));
    if (sizes[m] >= 9 * 1024 ** 3) activeLarge--;
    return m;
  };
  await Promise.all([s.run(QWEN3, op(QWEN3)), s.run(DEEPSEEK, op(DEEPSEEK)), s.run(PHI, op(PHI))]);
  assert.equal(peakLarge, 1);
  assert.ok(s.stats().deferredForLargeModel >= 1);
});

test('SMART verification that cannot run is marked incomplete, never claimed', async () => {
  resetModelHealth();
  const one = buildCapabilityRegistry(SPEC_MODELS.filter((m) => m.id === DEEPSEEK), { hardware: null });
  const calls = [];
  const orch = new AdaptiveOrchestrator({
    chat: async ({ model, messages, onToken }) => {
      calls.push(model);
      const t = /independent verifier/.test(messages.map((m) => m.content).join('\n')) ? '{"status":"pass","confidence":0.9,"issues":[],"corrections":[]}' : 'Step: 2x = 10.\nFinal answer: 5';
      onToken?.(t);
      return { text: t, metrics: {} };
    },
    getRegistry: async () => one,
    hardware: () => null,
    telemetry: new OrchestrationTelemetry({ maxRecords: 5 }),
    web: async () => ({ available: false, ok: false, evidence: [], sources: [] }),
    unload: null,
    liveGpu: null,
  });
  const query = 'Find the derivative of x^3 * sin(x).';
  const analysis = analyzeQueryDeterministic(query, {});
  assert.equal(analysis.workflow, 'SPECIALIST_VERIFY');
  const result = await orch.run({ query, analysis, registry: one, baseMessages: [{ role: 'user', content: query }], onToken: () => {} });
  assert.equal(result.verification.status, 'incomplete');
  assert.match(result.verification.reason, /independent verifier/);
  assert.ok(result.text.length > 0);
});
