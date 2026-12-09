#!/usr/bin/env node
/**
 * Query-based routing evaluation: runs the real analyzer → router → orchestrator for a fixed set of queries with
 * fake models (no Ollama needed) and reports, per query, the classification, execution mode, selected models, the
 * models actually called, whether a verifier/judge ran, and an estimated latency on a single 6 GB GPU.
 *
 *   node scripts/routing-eval.mjs                 # table
 *   node scripts/routing-eval.mjs --json=out.json # also write the raw results
 *   node scripts/routing-eval.mjs --baseline      # the same queries with query routing switched off ("before")
 *
 * Estimated latency = Σ per-call model time + a reload penalty whenever the next call needs a different model than
 * the one that ran before it (one model resident at a time, as on the development laptop). The per-model times are
 * rough figures for that laptop (RTX 3050 6 GB, 14B models partly on the CPU) and only make runs comparable.
 */
import fs from 'node:fs';

process.env.ORCHESTRATOR_LOG = process.env.ORCHESTRATOR_LOG || 'off';
process.env.ORCHESTRATOR_ANALYZER_LLM = process.env.ORCHESTRATOR_ANALYZER_LLM || 'auto';
const BASELINE = process.argv.includes('--baseline');
if (BASELINE) process.env.QUERY_ROUTING_ENABLED = 'false';

const { AdaptiveOrchestrator, analyzeQueryDeterministic, isOrchestratedWorkflow } = await import('../src/orchestration/index.js');
const { buildCapabilityRegistry } = await import('../src/orchestration/capabilityRegistry.js');
const { routeQuery } = await import('../src/orchestration/modelRouter.js');
const { OrchestrationTelemetry } = await import('../src/orchestration/telemetry.js');
const { resetModelHealth } = await import('../src/intelligence/modelRoles.js');
const { EVAL_QUERIES } = await import('./routing-eval-queries.mjs');
const { modelLabel } = await import('../src/orchestration/routingPolicy.js');

const GB = 1024 ** 3;
// The models installed on the development machine (names and sizes from Ollama /api/tags).
const QWEN35 = 'hf.co/bartowski/Qwen_Qwen3.5-9B-GGUF:Q5_K_M';
const QWEN3 = 'hf.co/Qwen/Qwen3-14B-GGUF:Q5_K_M';
const DEEPSEEK = 'hf.co/bartowski/DeepSeek-R1-Distill-Qwen-14B-GGUF:Q5_K_M';
const PHI = 'hf.co/bartowski/microsoft_Phi-4-mini-instruct-GGUF:Q5_K_M';
export const SPEC_MODELS = [
  [QWEN35, 7.48, ['completion', 'tools', 'thinking']],
  [QWEN3, 9.79, ['completion', 'tools', 'thinking']],
  [DEEPSEEK, 9.79, ['completion', 'thinking']],
  [PHI, 2.65, ['completion', 'tools']],
  ['embeddinggemma:latest', 0.58, ['embedding']],
  ['nomic-embed-text:latest', 0.26, ['embedding']],
].map(([id, size, capabilities]) => ({ id, size: size * GB, capabilities, contextWindow: 32768 }));

// Seconds per call (rough, development laptop: the 14B models are partly on the CPU) and the cost of swapping the
// resident model. `--calls=bench.json` replaces them with measured figures from scripts/routing-benchmark.mjs.
let CALL_S = { [QWEN35]: 9, [QWEN3]: 28, [DEEPSEEK]: 45, [PHI]: 4 };
const callsArg = process.argv.find((a) => a.startsWith('--calls='));
if (callsArg) CALL_S = { ...CALL_S, ...JSON.parse(fs.readFileSync(callsArg.slice(8), 'utf8')).secondsPerCall };
const RELOAD_S = 7;

function fakeChat(calls) {
  return async ({ model, messages, onToken, signal }) => {
    const prompt = messages.map((m) => m.content).join('\n');
    const kind = /independent verifier/.test(prompt)
      ? 'verifier'
      : /decompose a user request/.test(prompt)
        ? 'planner'
        : /classify a user request for a routing system/.test(prompt)
          ? 'classifier'
          : /Write ONE final answer to the QUESTION/.test(prompt)
            ? 'finalizer'
            : 'worker';
    calls.push({ model, kind });
    await new Promise((resolve, reject) => {
      const t = setTimeout(resolve, 2);
      signal?.addEventListener('abort', () => {
        clearTimeout(t);
        reject(signal.reason || new Error('aborted'));
      });
    });
    let text = 'A specific and well supported result with clear conclusions and steps. Final answer: 45 s. Recommendation: Server-Sent Events — simple.';
    if (kind === 'verifier') text = '{"status":"pass","confidence":0.9,"issues":[],"corrections":[]}';
    else if (kind === 'planner') text = '{"tasks":[{"id":"a","type":"analysis","goal":"Analyse part one of the request"},{"id":"b","type":"reasoning","goal":"Reason about part two of the request"},{"id":"c","type":"calculation","goal":"Compute part three of the request","dependsOn":["a"]}]}';
    else if (kind === 'classifier') text = '{"complexity":5,"domain":"general","intent":"explain","reasoningRequired":true,"mathRequired":false,"codingRequired":false,"ragRequired":false,"freshnessRequired":false,"accuracyRequirement":"normal","ambiguity":2,"estimatedSteps":2}';
    else if (/implementation/.test(prompt)) text = '```js\nexport const add = (a, b) => a + b;\n```';
    for (const piece of text.match(/.{1,24}/gs)) onToken?.(piece);
    return { text, metrics: { eval_count: Math.ceil(text.length / 4), prompt_eval_count: Math.ceil(prompt.length / 4) } };
  };
}

function estimateSeconds(calls, residentBefore) {
  let total = 0;
  let resident = residentBefore;
  for (const c of calls) {
    if (c.model !== resident) total += RELOAD_S;
    total += CALL_S[c.model] ?? 15;
    resident = c.model;
  }
  return total;
}

const short = (id) => (id ? modelLabel(id) : '');

export async function evaluate({ models = SPEC_MODELS, queries = EVAL_QUERIES } = {}) {
  resetModelHealth?.();
  const registry = buildCapabilityRegistry(models, { hardware: null });
  const rows = [];
  for (const q of queries) {
    const context = { history: [], hasAttachments: Boolean(q.documents), documentCount: q.documents || 0, ...(q.context || {}) };
    const calls = [];
    const orchestrator = new AdaptiveOrchestrator({
      chat: fakeChat(calls),
      getRegistry: async () => registry,
      hardware: () => null,
      telemetry: new OrchestrationTelemetry({ maxRecords: 10 }),
      web: async () => ({ available: false, ok: false, evidence: [], sources: [] }),
    });
    let analysis = analyzeQueryDeterministic(q.query, context);
    let orchestrated = isOrchestratedWorkflow(analysis);
    // The chat route's single-model path: the primary model it would call.
    const singleRoute = routeQuery(analysis, { registry });
    let error = null;
    if (orchestrated) {
      analysis = await orchestrator.refineAnalysis(analysis, q.query, { ...context, registry });
      orchestrated = isOrchestratedWorkflow(analysis);
    }
    if (orchestrated) {
      try {
        await orchestrator.run({
          query: q.query,
          analysis,
          registry,
          baseMessages: [{ role: 'system', content: 'You are Chanakya.' }, { role: 'user', content: q.query }],
          documents: q.documents ? [{ text: 'Clause 4.2: The notice period is 60 days. Section 3 says A; section 5 says B.', filename: 'contract.pdf', score: 0.8 }] : [],
          onToken: () => {},
        });
      } catch (e) {
        error = e.message;
      }
    } else {
      calls.push({ model: singleRoute.primary, kind: 'single' });
    }
    const executed = [...new Set(calls.filter((c) => c.kind !== 'classifier').map((c) => c.model))];
    rows.push({
      id: q.id,
      category: q.category,
      query: q.query,
      expectMode: q.expect || null,
      acceptModes: [q.expect, ...(q.accept || [])].filter(Boolean),
      complexity: analysis.complexity,
      score: analysis.routing?.complexity_score ?? null,
      rawScore: analysis.routing?.raw_score ?? null,
      mode: analysis.routing ? String(analysis.routing.execution_mode).toUpperCase() : null,
      taskType: analysis.routing?.task_type ?? null,
      verificationRequired: analysis.routing?.verification_required ?? null,
      tier: analysis.tier,
      domain: analysis.domain,
      intent: analysis.intent,
      workflow: analysis.workflow,
      orchestrated,
      selected: analysis.routing ? (singleRoute.allowedModels || []).map(short) : null,
      selectedRoles: analysis.routing?.selected_models || null,
      executedModels: executed.map(short),
      modelCalls: calls.length,
      classifierCalls: calls.filter((c) => c.kind === 'classifier').length,
      plannerCalls: calls.filter((c) => c.kind === 'planner').length,
      verifierCalls: calls.filter((c) => c.kind === 'verifier').length,
      finalizerCalls: calls.filter((c) => c.kind === 'finalizer').length,
      workerCalls: calls.filter((c) => c.kind === 'worker' || c.kind === 'single').length,
      calls: calls.map((c) => `${c.kind}:${short(c.model)}`),
      estSeconds: estimateSeconds(calls, singleRoute.primary),
      error,
    });
  }
  return rows;
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}` || process.argv[1]?.endsWith('routing-eval.mjs')) {
  const rows = await evaluate();
  const pad = (s, n) => String(s ?? '').padEnd(n).slice(0, n);
  console.log(`${pad('#', 3)} ${pad('category', 12)} ${pad('expect', 7)} ${pad('mode', 7)} ${pad('score', 5)} ${pad('raw', 4)} ${pad('task', 22)} ${pad('workflow', 18)} ${pad('calls', 5)} ${pad('vfy', 4)} ${pad('est s', 6)} models`);
  for (const r of rows)
    console.log(`${pad(r.id, 3)} ${pad(r.category, 12)} ${pad(r.expectMode || '-', 7)} ${pad((r.mode || '-') + (r.mode && !r.acceptModes.includes(r.mode) ? '*' : r.mode && r.mode !== r.expectMode ? '~' : ''), 7)} ${pad(r.score ?? '-', 5)} ${pad(r.rawScore ?? '-', 4)} ${pad(r.taskType || '-', 22)} ${pad(r.workflow, 18)} ${pad(r.modelCalls, 5)} ${pad(r.verifierCalls, 4)} ${pad(r.estSeconds, 6)} ${r.executedModels.join(', ')}${r.error ? `  ERROR ${r.error}` : ''}`);
  const total = rows.reduce((s, r) => s + r.estSeconds, 0);
  const calls = rows.reduce((s, r) => s + r.modelCalls, 0);
  console.log(`\n${BASELINE ? '[baseline: query routing off] ' : ''}${rows.length} queries · ${calls} model calls · est. ${total}s total`);
  if (!BASELINE) {
    const exact = rows.filter((r) => r.mode === r.expectMode).length;
    const ok = rows.filter((r) => r.acceptModes.includes(r.mode)).length;
    console.log(`mode agreement: ${exact}/${rows.length} exact, ${ok}/${rows.length} within the accepted modes (* = outside, ~ = accepted alternative)`);
  }
  const byMode = {};
  for (const r of rows) {
    const m = (byMode[r.mode || r.workflow] ||= { queries: 0, calls: 0, est: 0, maxModels: 0 });
    m.queries += 1;
    m.calls += r.modelCalls;
    m.est += r.estSeconds;
    m.maxModels = Math.max(m.maxModels, r.executedModels.length);
  }
  for (const [m, v] of Object.entries(byMode))
    console.log(`  ${pad(m, 18)} ${pad(v.queries, 3)} queries · ${(v.calls / v.queries).toFixed(1)} calls avg · max ${v.maxModels} models · est. ${Math.round(v.est / v.queries)}s avg`);
  const out = process.argv.find((a) => a.startsWith('--json='));
  if (out) fs.writeFileSync(out.slice(7), JSON.stringify(rows, null, 2));
}
