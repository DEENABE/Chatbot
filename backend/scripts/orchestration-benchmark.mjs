#!/usr/bin/env node
/**
 * Adaptive orchestration benchmark.
 *
 *   node scripts/orchestration-benchmark.mjs            # fake models (deterministic latency), no Ollama needed
 *   node scripts/orchestration-benchmark.mjs --live     # real local Ollama with the installed models (slow!)
 *   node scripts/orchestration-benchmark.mjs --live --only=simple,medium
 *
 * Measures: analysis time, simple / medium / complex latency, parallel vs sequential execution, token usage,
 * model load time, process memory, and failure recovery (simulated timeout → fallback).
 */
import os from 'node:os';

process.env.ORCHESTRATOR_LOG = process.env.ORCHESTRATOR_LOG || 'off';
const live = process.argv.includes('--live');
const only = (process.argv.find((a) => a.startsWith('--only=')) || '').slice(7).split(',').filter(Boolean);
const want = (name) => !only.length || only.includes(name);

const { AdaptiveOrchestrator, analyzeQueryDeterministic, getCapabilityRegistry } = await import('../src/orchestration/index.js');
const { buildCapabilityRegistry } = await import('../src/orchestration/capabilityRegistry.js');
const { routeQuery } = await import('../src/orchestration/modelRouter.js');
const { OrchestrationTelemetry } = await import('../src/orchestration/telemetry.js');
const { ResourceScheduler } = await import('../src/orchestration/scheduler.js');
const { streamChat } = await import('../src/services/ollamaService.js');
const { resetModelHealth } = await import('../src/intelligence/modelRoles.js');

const GB = 1024 ** 3;
const FAKE_INSTALLED = [
  ['qwen3:14b', 9.3, ['completion', 'tools', 'thinking']],
  ['qwen3.5:9b', 6.6, ['completion', 'tools', 'thinking']],
  ['deepseek-r1:14b', 9.0, ['completion', 'tools', 'thinking']],
  ['gemma4:e4b', 6.6, ['completion', 'tools', 'thinking']],
  ['devstral:latest', 14.3, ['completion', 'tools']],
  ['granite4.2:8b', 5.0, ['completion', 'tools']],
  ['qwen2.5-coder:14b', 9.0, ['completion', 'tools']],
  ['phi4-mini:latest', 2.5, ['completion', 'tools']],
].map(([id, size, capabilities]) => ({ id, size: size * GB, capabilities, contextWindow: 32768 }));
// Rough per-call latency of the fake models (ms): bigger models are slower.
const FAKE_MS = { 'qwen3:14b': 220, 'qwen3.5:9b': 120, 'deepseek-r1:14b': 300, 'gemma4:e4b': 90, 'devstral:latest': 320, 'granite4.2:8b': 110, 'qwen2.5-coder:14b': 230, 'phi4-mini:latest': 60 };

function fakeChat({ failModels = new Set() } = {}) {
  return async ({ model, messages, onToken, signal }) => {
    await new Promise((resolve, reject) => {
      const t = setTimeout(resolve, FAKE_MS[model] || 150);
      signal?.addEventListener('abort', () => {
        clearTimeout(t);
        reject(signal.reason || Object.assign(new Error('aborted'), { name: 'TimeoutError' }));
      });
    });
    if (failModels.has(model)) throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    const prompt = messages.map((m) => m.content).join('\n');
    let text = 'A specific and well supported result with conclusions. Final answer: 45 s. Recommendation: Server-Sent Events — simple.';
    if (/independent verifier/.test(prompt)) text = '{"status":"pass","confidence":0.9,"issues":[],"corrections":[]}';
    else if (/decompose a user request/.test(prompt)) text = '{"tasks":[{"id":"a","type":"analysis","goal":"Analyse part one"},{"id":"b","type":"reasoning","goal":"Reason about part two"},{"id":"c","type":"calculation","goal":"Compute part three","dependsOn":["a"]}]}';
    else if (/implementation/.test(prompt)) text = '```js\nexport const add = (a, b) => a + b;\n```';
    for (const piece of text.match(/.{1,16}/gs)) onToken?.(piece);
    return { text, metrics: { eval_count: Math.ceil(text.length / 4), prompt_eval_count: Math.ceil(prompt.length / 4), load_duration: 0 } };
  };
}

const SCENARIOS = [
  { name: 'simple', query: 'What is RAM?' },
  { name: 'medium', query: 'Explain Windows virtual memory.' },
  { name: 'math', query: 'Solve the aptitude problem: A train 150 m long passes a pole in 15 seconds. How long will it take to cross a 300 m platform?' },
  { name: 'compare', query: 'Compare three technical approaches for live dashboard updates and recommend one: (1) REST polling, (2) WebSockets, (3) Server-Sent Events.' },
  { name: 'coding-complex', query: 'Find and fix this backend bug:\n```js\nexport function add(a, b) { return a - b; }\n```' },
  { name: 'latest', query: 'What is the latest AI model?' },
];

const mb = (n) => `${(n / 1024 / 1024).toFixed(0)} MB`;
const rows = [];

async function runScenario(orch, registry, s) {
  const analysis = analyzeQueryDeterministic(s.query, {});
  const t0 = performance.now();
  analyzeQueryDeterministic(s.query, {});
  const analysisMs = performance.now() - t0;
  const route = routeQuery(analysis, { registry });
  const started = Date.now();
  let firstToken = 0;
  let tokens = { prompt: 0, output: 0 };
  let models = [];
  let calls = 0;
  let loadMs = 0;
  let peak = 1;
  if (['DIRECT', 'RAG_ANSWER'].includes(analysis.workflow)) {
    const res = await orch.chat({
      model: route.primary,
      messages: [{ role: 'user', content: s.query }],
      options: { num_predict: live ? 300 : 64, num_ctx: 4096 },
      // Like the chat route for trivial turns: no hidden thinking, so the measured time is the visible answer.
      ...(registry.models.find((m) => m.id === route.primary)?.thinking ? { think: false } : {}),
      onToken: () => {
        if (!firstToken) firstToken = Date.now();
      },
    });
    tokens = { prompt: res.metrics?.prompt_eval_count || 0, output: res.metrics?.eval_count || 0 };
    models = [route.primary];
    calls = 1;
    loadMs = res.metrics?.load_duration ? Math.round(res.metrics.load_duration / 1e6) : 0;
  } else {
    const res = await orch.run({ query: s.query, analysis, registry, onToken: () => (firstToken ||= Date.now()) });
    tokens = res.telemetry.tokens;
    models = res.telemetry.modelsUsed;
    calls = res.telemetry.modelCalls;
    loadMs = res.telemetry.modelLoadMs;
    peak = res.telemetry.peakParallel;
  }
  rows.push({
    scenario: s.name,
    tier: `${analysis.complexity}/${analysis.tier}`,
    workflow: analysis.workflow,
    analysisMs: analysisMs.toFixed(2),
    totalMs: Date.now() - started,
    firstTokenMs: firstToken ? firstToken - started : null,
    calls,
    models: models.join(' '),
    peakParallel: peak,
    tokensIn: tokens.prompt,
    tokensOut: tokens.output,
    loadMs,
  });
}

const rssBefore = process.memoryUsage().rss;
const freeBefore = os.freemem();
let registry;
let orch;
if (live) {
  // Probe GPUs first (as the chat route does via routeChatModel); otherwise the cached profile reports CPU-only.
  const { getHardwareProfile } = await import('../src/services/gpuProfile.js');
  await getHardwareProfile({ refresh: true });
  registry = await getCapabilityRegistry({ refresh: true });
  orch = new AdaptiveOrchestrator({ chat: streamChat, telemetry: new OrchestrationTelemetry() });
  console.log(`Live mode: ${registry.models.filter((m) => m.completion).length} completion models installed; memory budget ${registry.memoryBudgetBytes ? mb(registry.memoryBudgetBytes) : 'n/a'}.`);
} else {
  registry = buildCapabilityRegistry(FAKE_INSTALLED, { hardware: null });
  orch = new AdaptiveOrchestrator({ chat: fakeChat(), getRegistry: async () => registry, hardware: () => null, telemetry: new OrchestrationTelemetry(), web: async () => ({ available: false, ok: false, evidence: [], sources: [] }) });
  console.log('Fake mode: deterministic per-model latency (see FAKE_MS); use --live for real Ollama numbers.');
}

for (const s of SCENARIOS) if (want(s.name)) await runScenario(orch, registry, s);
console.table(rows);

if (!live && want('parallel')) {
  // Same 3 independent workers, unlimited vs MAX_PARALLEL_MODELS=1.
  const work = async (maxParallelModels) => {
    const s = new ResourceScheduler({ maxParallelModels, minFreeMemoryBytes: 0 });
    const chat = fakeChat();
    const started = Date.now();
    await Promise.all(['qwen3:14b', 'deepseek-r1:14b', 'granite4.2:8b'].map((m) => s.run(m, () => chat({ model: m, messages: [{ role: 'user', content: 'x' }] }))));
    return Date.now() - started;
  };
  console.log(`Parallel vs sequential (3 independent workers): parallel ${await work(3)} ms, sequential ${await work(1)} ms`);
}

if (!live && want('failure')) {
  resetModelHealth();
  process.env.ORCHESTRATOR_TASK_TIMEOUT_SECONDS = '5';
  const failing = new AdaptiveOrchestrator({ chat: fakeChat({ failModels: new Set(['deepseek-r1:14b']) }), getRegistry: async () => registry, hardware: () => null, telemetry: new OrchestrationTelemetry(), web: async () => ({ available: false, ok: false, evidence: [], sources: [] }) });
  const started = Date.now();
  const res = await failing.run({ query: SCENARIOS[2].query, onToken: () => {} });
  console.log(`Failure recovery (solver model times out): answered=${res.ok} in ${Date.now() - started} ms via ${res.tasks.find((t) => t.id === 'solve')?.model}; failed calls=${res.telemetry.failedCalls}, fallbacks=${res.telemetry.fallbacks}`);
  delete process.env.ORCHESTRATOR_TASK_TIMEOUT_SECONDS;
}

console.log(`Process memory: RSS ${mb(rssBefore)} → ${mb(process.memoryUsage().rss)}; system free RAM ${mb(freeBefore)} → ${mb(os.freemem())}`);
