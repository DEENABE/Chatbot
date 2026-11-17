#!/usr/bin/env node
/**
 * Evaluation + benchmark for the hybrid intent router. Uses ONLY held-out data: the generated test split
 * (sentence structures never seen in training) and the hand-written challenge set (never used for training).
 *
 *   node src/router/ml/evaluation.js [--qwen <model>] [--qwen-timeout 20000] [--out ../docs/intent-router]
 *
 * Reports: SVM-only metrics (accuracy, macro P/R/F1, per-intent, confusion, calibration), heuristic fast-path
 * coverage/precision, hybrid router accuracy / fallback rate / latency, challenge-set breakdown (typos, look-alike
 * keywords, ambiguous, multi-intent, out-of-distribution), comparison with the existing rules router, and
 * concurrency/latency benchmarks. With --qwen, uncertain queries also go to the real local model via Ollama.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { loadDataset, loadChallenge, datasetStats } from './dataset/datasetTools.js';
import { activeClassifier, activeVersionName } from './modelStore.js';
import {
  classificationReport,
  calibrationReport,
  confusionMarkdown,
  percentile,
  round,
} from './metrics.js';
import { normalizeQuery } from '../services/queryNormalizer.js';
import { createHybridRouter } from '../services/hybridRouter.js';
import { heuristicEngine } from '../heuristic/heuristicEngine.js';
import { intentRegistry } from '../intent/intentRegistry.js';
import { routerConfig } from '../config.js';

const ABBR = {
  APP_CONTROL: 'APP',
  BROWSER_CONTROL: 'BRW',
  CODING: 'COD',
  DOCUMENT_INTELLIGENCE: 'DOC',
  FILE_MANAGEMENT: 'FIL',
  GENERAL_CHAT: 'CHT',
  GENERAL_KNOWLEDGE: 'GK',
  MEMORY: 'MEM',
  SYSTEM_INFORMATION: 'SYS',
  TEACHING: 'TCH',
  TRANSLATION: 'TRN',
  WINDOWS_REPAIR: 'REP',
  UNKNOWN: 'UNK',
};

/** Coarse agent groups both routers can be compared on. */
function coarseOfIntent(intent, registry) {
  if (!intent || intent === 'UNKNOWN') return 'general-chat';
  if (registry.requiresComputer(intent)) return 'computer-action';
  return (
    { WINDOWS_REPAIR: 'windows-repair', DOCUMENT_INTELLIGENCE: 'document-intelligence' }[intent] ||
    'general-chat'
  );
}
const coarseOfAgent = (agentId) =>
  ['app-automation', 'os-control', 'software-install'].includes(agentId)
    ? 'computer-action'
    : agentId;

async function legacyAgent(text) {
  const { computerTask } = await import('../../orchestrator/ComputerTaskPolicy.js');
  const { classifyIntent } = await import('../../services/intentRouter.js');
  let computerRequest = null;
  try {
    computerRequest = computerTask(text);
  } catch {}
  return classifyIntent({ message: text, computerRequest }).agentId;
}

export async function evaluate({ qwenModel = null, qwenTimeout = 20000, log = console.log } = {}) {
  const registry = intentRegistry();
  const rows = loadDataset();
  const test = rows.filter((row) => row.split === 'test');
  const challenge = loadChallenge();
  const loadStart = performance.now();
  const state = activeClassifier({ enabledIntents: new Set(registry.ids()) });
  const loadMs = round(performance.now() - loadStart, 2);
  if (!state.classifier) throw new Error(`classifier unavailable: ${state.error}`);
  const classifier = state.classifier;
  const classes = registry.ids();

  // ---- 1. SVM only, test split ------------------------------------------------------------------------------------
  const svmPredictions = test.map((row) => classifier.predict(normalizeQuery(row.text)));
  const svmReport = classificationReport(
    test.map((r) => r.intent),
    svmPredictions.map((p) => p.intent),
    classes,
  );
  const svmCalibration = calibrationReport(
    test.map((r) => r.intent),
    svmPredictions,
    classes,
  );
  log(
    `SVM test: accuracy ${svmReport.accuracy} macroF1 ${svmReport.macroF1} ECE ${svmCalibration.ece}`,
  );

  // ---- 2. heuristic fast path -------------------------------------------------------------------------------------
  const heuristics = heuristicEngine();
  const heuristicStats = (items, gold, acceptable = () => []) => {
    let direct = 0;
    let correct = 0;
    items.forEach((item, i) => {
      const result = heuristics.evaluate(item.text);
      if (!result.direct) return;
      direct += 1;
      if (result.intent === gold[i] || acceptable(i).includes(result.intent)) correct += 1;
    });
    return {
      queries: items.length,
      direct,
      coverage: round(direct / items.length),
      precision: round(direct ? correct / direct : 0),
    };
  };
  const heuristicTest = heuristicStats(
    test,
    test.map((r) => r.intent),
  );
  const heuristicChallenge = heuristicStats(
    challenge,
    challenge.map((r) => r.expected),
    (i) => challenge[i].acceptable,
  );

  // ---- 3. hybrid router -------------------------------------------------------------------------------------------
  const config = () => ({
    ...routerConfig(),
    qwen: {
      ...routerConfig().qwen,
      enabled: !!qwenModel,
      model: qwenModel,
      timeoutMs: qwenTimeout,
      maxQueue: 1000,
    },
  });
  const router = createHybridRouter({ config });
  async function runHybrid(items) {
    const out = [];
    for (const item of items)
      out.push(await router.route(item.text, { allowFallback: !!qwenModel }));
    return out;
  }
  const summarize = (results, gold, acceptable = () => []) => {
    const ok = (result, i) => result.intent === gold[i] || acceptable(i).includes(result.intent);
    const accepted = results.filter((r) => r.decision === 'accepted');
    const sources = {};
    for (const r of results) sources[r.source] = (sources[r.source] || 0) + 1;
    const qwenCalls = results.filter((r) => r.stages?.qwen).length;
    const latencies = results.map((r) => r.latencyMs);
    return {
      queries: results.length,
      endToEndAccuracy: round(results.filter(ok).length / results.length),
      acceptedShare: round(accepted.length / results.length),
      acceptedAccuracy: round(
        accepted.filter((r) => ok(r, results.indexOf(r))).length / Math.max(1, accepted.length),
      ),
      safeDefaultShare: round(
        results.filter((r) => r.decision === 'safe-default').length / results.length,
      ),
      fallbackInvoked: round(qwenCalls / results.length),
      sources,
      latencyMs: {
        p50: round(percentile(latencies, 50), 3),
        p95: round(percentile(latencies, 95), 3),
        p99: round(percentile(latencies, 99), 3),
        max: round(Math.max(...latencies), 3),
      },
    };
  };
  const hybridTestResults = await runHybrid(test);
  const hybridTest = summarize(
    hybridTestResults,
    test.map((r) => r.intent),
  );
  const hybridTestReport = classificationReport(
    test.map((r) => r.intent),
    hybridTestResults.map((r) => r.intent),
    classes,
  );
  log(
    `Hybrid test: end-to-end ${hybridTest.endToEndAccuracy} accepted ${hybridTest.acceptedShare} @ ${hybridTest.acceptedAccuracy}`,
  );

  // ---- 4. challenge set --------------------------------------------------------------------------------------------
  const challengeResults = await runHybrid(challenge);
  const byKind = {};
  challenge.forEach((row, i) => {
    const result = challengeResults[i];
    const entry = (byKind[row.kind] ||= { n: 0, correct: 0, details: [] });
    entry.n += 1;
    let correct;
    if (row.kind === 'ood')
      correct =
        result.decision === 'safe-default' ||
        result.confidence < 0.6 ||
        result.intent === 'GENERAL_CHAT';
    else if (row.kind === 'multi')
      correct =
        result.requiresPlanning &&
        row.steps.length === result.steps.length &&
        row.steps.every((intent, s) => result.steps[s]?.intent === intent);
    else correct = result.intent === row.expected || row.acceptable.includes(result.intent);
    if (correct) entry.correct += 1;
    else
      entry.details.push({
        text: row.text,
        expected: row.kind === 'multi' ? row.steps.join('>') : row.expected,
        got:
          row.kind === 'multi'
            ? result.steps.map((s) => s.intent).join('>') || result.intent
            : result.intent,
        source: result.source,
        decision: result.decision,
      });
  });
  for (const entry of Object.values(byKind)) entry.accuracy = round(entry.correct / entry.n);
  const singleChallenge = challenge
    .map((row, i) => ({ row, result: challengeResults[i] }))
    .filter(({ row }) => !['ood', 'multi'].includes(row.kind));
  const challengeSummary = summarize(
    singleChallenge.map((x) => x.result),
    singleChallenge.map((x) => x.row.expected),
    (i) => singleChallenge[i].row.acceptable,
  );

  // ---- 5. comparison with the existing rules router (coarse agent level) ------------------------------------------
  const comparable = [
    ...test.map((r) => ({ text: r.text, intent: r.intent })),
    ...challenge
      .filter((r) => !['ood', 'multi'].includes(r.kind))
      .map((r) => ({ text: r.text, intent: r.expected })),
  ].filter((item) => item.intent !== 'DOCUMENT_INTELLIGENCE');
  let legacyCorrect = 0;
  let hybridCorrect = 0;
  const legacyLatency = [];
  for (const item of comparable) {
    const gold = coarseOfIntent(item.intent, registry);
    let start = performance.now();
    const legacy = coarseOfAgent(await legacyAgent(item.text));
    legacyLatency.push(performance.now() - start);
    const hybrid = await router.route(item.text, { allowFallback: false });
    const hybridCoarse =
      hybrid.decision === 'accepted' ? coarseOfIntent(hybrid.intent, registry) : 'general-chat';
    if (legacy === gold) legacyCorrect += 1;
    if (hybridCoarse === gold) hybridCorrect += 1;
  }
  const comparison = {
    queries: comparable.length,
    note: 'Coarse agent groups (computer-action / windows-repair / general-chat). DOCUMENT_INTELLIGENCE rows excluded: the legacy router decides documents from attachments, which offline text cannot represent. Hybrid uncertain results count as general-chat (what the chat route does).',
    legacyAccuracy: round(legacyCorrect / comparable.length),
    hybridAccuracy: round(hybridCorrect / comparable.length),
    legacyLatencyP50Ms: round(percentile(legacyLatency, 50), 3),
  };
  log(
    `Comparison (coarse): legacy ${comparison.legacyAccuracy} vs hybrid ${comparison.hybridAccuracy}`,
  );

  // ---- 6. benchmarks (local stages; fallback off) -----------------------------------------------------------------
  const localRouter = createHybridRouter({
    config: () => ({ ...routerConfig(), qwen: { ...routerConfig().qwen, enabled: false } }),
  });
  const texts = [...test, ...challenge].map((r) => r.text);
  for (const text of texts) await localRouter.route(text); // warm-up
  const passes = 5;
  const stage = { heuristicMs: [], svmMs: [], totalMs: [] };
  const benchStart = performance.now();
  for (let p = 0; p < passes; p++)
    for (const text of texts) {
      const r = await localRouter.route(text, { allowFallback: false });
      stage.heuristicMs.push(r.timings.heuristicMs);
      if (r.timings.svmMs) stage.svmMs.push(r.timings.svmMs);
      stage.totalMs.push(r.latencyMs);
    }
  const benchSeconds = (performance.now() - benchStart) / 1000;
  const concurrent = 1000;
  const concurrentStart = performance.now();
  const parallel = await Promise.all(
    Array.from({ length: concurrent }, (_, i) =>
      localRouter.route(texts[i % texts.length], { allowFallback: false }),
    ),
  );
  const concurrentMs = performance.now() - concurrentStart;
  const stats = (values) => ({
    p50: round(percentile(values, 50), 4),
    p95: round(percentile(values, 95), 4),
    p99: round(percentile(values, 99), 4),
  });
  const benchmark = {
    hardware: {
      cpu: os.cpus()[0]?.model,
      cores: os.cpus().length,
      memoryGb: round(os.totalmem() / 2 ** 30, 1),
      platform: `${os.platform()} ${os.release()}`,
      node: process.version,
    },
    modelLoadMs: loadMs,
    queriesPerPass: texts.length,
    passes,
    throughputPerSecond: Math.round((texts.length * passes) / benchSeconds),
    heuristicMs: stats(stage.heuristicMs),
    svmMs: stats(stage.svmMs),
    totalMs: stats(stage.totalMs),
    concurrent: {
      requests: concurrent,
      wallMs: round(concurrentMs, 1),
      allSucceeded: parallel.every((r) => r && r.intent),
    },
    heapUsedMb: round(process.memoryUsage().heapUsed / 2 ** 20, 1),
  };

  // ---- 7. Qwen fallback detail (only with --qwen) -----------------------------------------------------------------
  let qwen = null;
  if (qwenModel) {
    const calls = [...hybridTestResults, ...challengeResults].filter((r) => r.stages?.qwen);
    const qwenLatency = calls.map((r) => r.stages.qwen.latencyMs);
    qwen = {
      model: qwenModel,
      calls: calls.length,
      succeeded: calls.filter((r) => r.stages.qwen.ok).length,
      errors: calls
        .filter((r) => !r.stages.qwen.ok)
        .reduce(
          (acc, r) => (
            (acc[r.stages.qwen.error?.split(':')[0]] =
              (acc[r.stages.qwen.error?.split(':')[0]] || 0) + 1),
            acc
          ),
          {},
        ),
      latencyMs: {
        p50: round(percentile(qwenLatency, 50), 0),
        p95: round(percentile(qwenLatency, 95), 0),
        max: round(Math.max(0, ...qwenLatency), 0),
      },
    };
  }

  return {
    generatedAt: new Date().toISOString(),
    modelVersion: activeVersionName(),
    qwenModel,
    dataset: datasetStats(rows),
    challenge: {
      rows: challenge.length,
      kinds: Object.fromEntries(Object.entries(byKind).map(([k, v]) => [k, v.n])),
    },
    thresholds: classifier.thresholds,
    training: { C: null },
    svm: { report: svmReport, calibration: svmCalibration },
    heuristic: { test: heuristicTest, challenge: heuristicChallenge },
    hybrid: {
      test: hybridTest,
      testReport: hybridTestReport,
      challenge: challengeSummary,
      challengeByKind: byKind,
    },
    comparison,
    benchmark,
    qwen,
  };
}

function markdown(report) {
  const perClass = (rep) =>
    [
      '| Intent | Precision | Recall | F1 | Support |',
      '|---|---:|---:|---:|---:|',
      ...Object.entries(rep.perClass).map(
        ([k, v]) => `| ${k} | ${v.precision} | ${v.recall} | ${v.f1} | ${v.support} |`,
      ),
    ].join('\n');
  const kinds = Object.entries(report.hybrid.challengeByKind)
    .map(([kind, v]) => `| ${kind} | ${v.n} | ${v.correct} | ${v.accuracy} |`)
    .join('\n');
  const misses = Object.entries(report.hybrid.challengeByKind)
    .flatMap(([kind, v]) =>
      v.details.map(
        (d) =>
          `| ${kind} | ${d.text.replace(/\|/g, '/')} | ${d.expected} | ${d.got} | ${d.source} |`,
      ),
    )
    .join('\n');
  const h = report.hybrid;
  return `# Intent router evaluation (${report.modelVersion}${report.qwenModel ? `, fallback model ${report.qwenModel}` : ', model fallback OFF'})

Generated ${report.generatedAt} by \`node src/router/ml/evaluation.js${report.qwenModel ? ` --qwen ${report.qwenModel}` : ''}\`. All numbers come from held-out data:
the generated **test split** (${h.test.queries} sentences whose templates were never used for training) and the
hand-written **challenge set** (${report.challenge.rows} queries, never used for training).

## TF-IDF + LinearSVC alone (test split)
Accuracy **${report.svm.report.accuracy}**, macro precision ${report.svm.report.macroPrecision}, macro recall ${report.svm.report.macroRecall}, macro F1 **${report.svm.report.macroF1}**.
Calibration (sigmoid / Platt, cross-validated): ECE **${report.svm.calibration.ece}**, Brier ${report.svm.calibration.brier}.

${perClass(report.svm.report)}

Confusion matrix (rows = gold):

${confusionMarkdown(report.svm.report.confusion, (n) => ABBR[n] || n)}

## Heuristic fast path
| Set | Queries | Routed directly | Coverage | Precision |
|---|---:|---:|---:|---:|
| Test split | ${report.heuristic.test.queries} | ${report.heuristic.test.direct} | ${report.heuristic.test.coverage} | ${report.heuristic.test.precision} |
| Challenge set | ${report.heuristic.challenge.queries} | ${report.heuristic.challenge.direct} | ${report.heuristic.challenge.coverage} | ${report.heuristic.challenge.precision} |

(The rules were written after the challenge set existed, so the challenge-set precision is optimistic; the test-split figure is the fairer one.)

## Hybrid router
| Set | Queries | End-to-end accuracy | Accepted locally/by model | Accuracy of accepted | Safe default | Model fallback invoked | p50 / p95 latency (ms) |
|---|---:|---:|---:|---:|---:|---:|---:|
| Test split | ${h.test.queries} | ${h.test.endToEndAccuracy} | ${h.test.acceptedShare} | ${h.test.acceptedAccuracy} | ${h.test.safeDefaultShare} | ${h.test.fallbackInvoked} | ${h.test.latencyMs.p50} / ${h.test.latencyMs.p95} |
| Challenge (single-intent) | ${h.challenge.queries} | ${h.challenge.endToEndAccuracy} | ${h.challenge.acceptedShare} | ${h.challenge.acceptedAccuracy} | ${h.challenge.safeDefaultShare} | ${h.challenge.fallbackInvoked} | ${h.challenge.latencyMs.p50} / ${h.challenge.latencyMs.p95} |

Sources on the test split: ${Object.entries(h.test.sources)
    .map(([k, v]) => `${k} ${v}`)
    .join(', ')}.
"Safe default" means no confident label: the chat route keeps the existing router's decision. End-to-end accuracy counts a safe default as wrong unless GENERAL_CHAT was acceptable.
Hybrid macro F1 on the test split: **${h.testReport.macroF1}**.

### Challenge set by kind
| Kind | Queries | Correct | Accuracy |
|---|---:|---:|---:|
${kinds}

Rules: *ambiguous* accepts any listed acceptable intent; *multi* requires requiresPlanning and the exact step sequence; *ood* is correct when the router does not confidently pick an action (safe default, confidence < 0.6, or GENERAL_CHAT).

Misses:

| Kind | Query | Expected | Got | Source |
|---|---|---|---|---|
${misses}

## Comparison with the existing rules router
${report.comparison.note}

| Router | Accuracy (${report.comparison.queries} queries) |
|---|---:|
| Existing (ComputerTaskPolicy + intentRouter.classifyIntent) | ${report.comparison.legacyAccuracy} |
| Hybrid (fallback off) | ${report.comparison.hybridAccuracy} |

## Performance (measured on this PC)
${report.benchmark.hardware.cpu}, ${report.benchmark.hardware.cores} logical cores, ${report.benchmark.hardware.memoryGb} GB RAM, ${report.benchmark.hardware.platform}, Node ${report.benchmark.hardware.node}. CPU only; no GPU is used by the router's local stages.

| Measure | Value |
|---|---|
| Model load (once per process) | ${report.benchmark.modelLoadMs} ms |
| Heuristic stage p50 / p95 / p99 | ${report.benchmark.heuristicMs.p50} / ${report.benchmark.heuristicMs.p95} / ${report.benchmark.heuristicMs.p99} ms |
| TF-IDF + SVM stage p50 / p95 / p99 | ${report.benchmark.svmMs.p50} / ${report.benchmark.svmMs.p95} / ${report.benchmark.svmMs.p99} ms |
| Whole local route p50 / p95 / p99 | ${report.benchmark.totalMs.p50} / ${report.benchmark.totalMs.p95} / ${report.benchmark.totalMs.p99} ms |
| Sequential throughput | ${report.benchmark.throughputPerSecond} queries/s |
| ${report.benchmark.concurrent.requests} concurrent route() calls | ${report.benchmark.concurrent.wallMs} ms wall, all succeeded: ${report.benchmark.concurrent.allSucceeded} |
| Heap used after benchmark | ${report.benchmark.heapUsedMb} MB |
${report.qwen ? `\n## Model fallback (${report.qwen.model}, real Ollama calls)\nCalls ${report.qwen.calls}, valid answers ${report.qwen.succeeded}, errors ${JSON.stringify(report.qwen.errors)}. Latency p50 ${report.qwen.latencyMs.p50} ms, p95 ${report.qwen.latencyMs.p95} ms, max ${report.qwen.latencyMs.max} ms.\n` : ''}`;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const args = process.argv.slice(2);
  const value = (flag, fallback) => {
    const at = args.indexOf(flag);
    return at >= 0 ? args[at + 1] : fallback;
  };
  const here = path.dirname(fileURLToPath(import.meta.url));
  const out = path.resolve(
    value('--out', path.join(here, '..', '..', '..', '..', 'docs', 'intent-router')),
  );
  const qwenModel = value('--qwen', null);
  const report = await evaluate({ qwenModel, qwenTimeout: Number(value('--qwen-timeout', 20000)) });
  fs.mkdirSync(out, { recursive: true });
  const suffix = qwenModel ? '-with-fallback' : '';
  fs.writeFileSync(path.join(out, `evaluation${suffix}.json`), JSON.stringify(report, null, 2));
  fs.writeFileSync(path.join(out, `EVALUATION${suffix.toUpperCase()}.md`), markdown(report));
  console.log(`written to ${out}`);
  process.exit(0);
}
