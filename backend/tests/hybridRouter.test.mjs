// Hybrid intent router: heuristics -> TF-IDF + LinearSVC (calibrated) -> local model fallback -> safe default.
// Uses the committed trained model and a fake fallback model; never contacts a real Ollama.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.APP_DATA_PATH = fs.mkdtempSync(path.join(os.tmpdir(), 'hybrid-router-'));
process.env.INTENT_ROUTER_MODELS_DIR = path.join(process.env.APP_DATA_PATH, 'models');

const { createHybridRouter } = await import('../src/router/services/hybridRouter.js');
const { createFallbackRouter, buildFallbackPrompt } =
  await import('../src/router/services/fallbackRouter.js');
const { intentRegistry, createRegistry } = await import('../src/router/intent/intentRegistry.js');
const { validateModelRouting } = await import('../src/router/intent/intentSchema.js');
const { normalizeQuery, editDistance } = await import('../src/router/services/queryNormalizer.js');
const { heuristicEngine, compileRules } =
  await import('../src/router/heuristic/heuristicEngine.js');
const { splitClauses } = await import('../src/router/services/multiIntent.js');
const { refineClassification, planHint, publicRoute, routeChatTurn } =
  await import('../src/router/services/chatIntegration.js');
const { classifyIntent } = await import('../src/services/intentRouter.js');
const { loadClassifier, validateModelDocument, modelDigest } =
  await import('../src/router/ml/classifier.js');
const {
  activeClassifier,
  locateVersion,
  activeVersionName,
  saveModelVersion,
  setActiveVersion,
  rollbackModel,
  resetClassifierCache,
} = await import('../src/router/ml/modelStore.js');
const { loadDataset, loadChallenge, challengeTextSet, mergeVerifiedFeedback, parseCsv, toCsv } =
  await import('../src/router/ml/dataset/datasetTools.js');
const { buildDatasetFile } = await import('../src/router/ml/dataset/build.js');
const { fitPlatt, sigmoid } = await import('../src/router/ml/calibration.js');

const registry = intentRegistry();
const baseConfig =
  (qwen = {}) =>
  () => ({
    mode: 'hybrid',
    log: false,
    thresholdOverrides: {},
    qwen: {
      enabled: true,
      timeoutMs: 500,
      retries: 1,
      minConfidence: 0.6,
      maxConcurrent: 1,
      maxQueue: 4,
      model: 'fake-qwen',
      circuitBreakMs: 30000,
      ...qwen,
    },
  });
/** Router whose fallback model is `complete` (a fake completeJSON). */
const routerWith = (complete, qwen) => createHybridRouter({ config: baseConfig(qwen), complete });
const offline = async () => {
  throw new Error('Cannot reach Ollama at http://127.0.0.1:11434. Is it running? (fetch failed)');
};
const local = routerWith(offline, { enabled: false });
const route = (text, router = local) => router.route(text);

// ---- 1-8: intents -------------------------------------------------------------------------------------------------
const CASES = [
  ['Open Calculator', 'APP_CONTROL', 'OPEN_APPLICATION'],
  ['launch vlc', 'APP_CONTROL', 'OPEN_APPLICATION'],
  ['close chrome', 'APP_CONTROL', 'CLOSE_APPLICATION'],
  ['Fix my WiFi', 'WINDOWS_REPAIR', 'NETWORK'],
  ['My Bluetooth headset is not working', 'WINDOWS_REPAIR', 'BLUETOOTH'],
  ['printer is not printing', 'WINDOWS_REPAIR', 'PRINTER'],
  ['connected to wifi but no internet', 'WINDOWS_REPAIR'],
  ['what is wifi', 'GENERAL_KNOWLEDGE'],
  ['who invented the telephone', 'GENERAL_KNOWLEDGE'],
  ['teach me python from scratch', 'TEACHING'],
  ['quiz me on fractions', 'TEACHING'],
  ['summarize this pdf', 'DOCUMENT_INTELLIGENCE'],
  ['convert pdf to word', 'DOCUMENT_INTELLIGENCE', 'CONVERT'],
  ['calculate total sales in excel', 'DOCUMENT_INTELLIGENCE'],
  ['debug this javascript code', 'CODING'],
  ['write a fibonacci function in python', 'CODING'],
  ['remember that my birthday is on june 5', 'MEMORY', 'REMEMBER'],
  ['what do you know about me', 'MEMORY', 'RECALL'],
  ['translate good morning to tamil', 'TRANSLATION', 'TRANSLATE_TEXT'],
  ['how do you say thank you in hindi', 'TRANSLATION'],
  ['how much ram do i have', 'SYSTEM_INFORMATION'],
  ['search google for weather in chennai', 'BROWSER_CONTROL', 'WEB_SEARCH'],
  ['create a folder called invoices on the desktop', 'FILE_MANAGEMENT', 'CREATE'],
  ['hello', 'GENERAL_CHAT'],
];
for (const [text, intent, subIntent] of CASES)
  test(`routes "${text}" to ${intent}`, async () => {
    const result = await route(text);
    assert.equal(result.decision, 'accepted', JSON.stringify(result.reasons));
    assert.equal(result.intent, intent);
    if (subIntent) assert.equal(result.subIntent, subIntent);
    assert.equal(result.targetAgent, registry.get(intent).targetAgent);
  });

test('obvious commands exit at the heuristic stage without running the SVM', async () => {
  const result = await route('open notepad');
  assert.equal(result.source, 'heuristic');
  assert.equal(result.stages.svm, null);
  assert.equal(result.timings.svmMs, 0);
  assert.deepEqual(result.entities, { application: 'notepad' });
});

// ---- 12: spelling mistakes ----------------------------------------------------------------------------------------
test('spelling mistakes still route correctly', async () => {
  assert.equal((await route('opne calculater')).intent, 'APP_CONTROL');
  assert.equal((await route('my wifi kepps disconecting')).intent, 'WINDOWS_REPAIR');
  assert.equal((await route('sumarize this pdf')).intent, 'DOCUMENT_INTELLIGENCE');
  assert.equal(editDistance('opne', 'open'), 1);
});

// ---- 13: same keyword, different intents --------------------------------------------------------------------------
test('the same keyword routes by meaning', async () => {
  assert.equal((await route('what is bluetooth used for')).intent, 'GENERAL_KNOWLEDGE');
  assert.equal((await route('turn on bluetooth')).intent, 'APP_CONTROL');
  assert.equal((await route('bluetooth will not turn on')).intent, 'WINDOWS_REPAIR');
  assert.equal((await route('open excel')).intent, 'APP_CONTROL');
  assert.equal((await route('calculate total sales in excel')).intent, 'DOCUMENT_INTELLIGENCE');
  assert.equal((await route('teach me python')).intent, 'TEACHING');
  assert.equal((await route('debug my python script')).intent, 'CODING');
});

// ---- 10: multi-intent ---------------------------------------------------------------------------------------------
test('multi-step request becomes ordered steps that require planning', async () => {
  const result = await route(
    'Open Chrome, visit GitHub, download the project and extract it into D drive.',
  );
  assert.equal(result.requiresPlanning, true);
  assert.deepEqual(
    result.steps.map((step) => [step.intent, step.subIntent]),
    [
      ['APP_CONTROL', 'OPEN_APPLICATION'],
      ['BROWSER_CONTROL', 'OPEN_WEBSITE'],
      ['FILE_MANAGEMENT', 'FILE_DOWNLOAD'],
      ['FILE_MANAGEMENT', 'EXTRACT'],
    ],
  );
  assert.equal(result.intent, 'APP_CONTROL');
  assert.equal(result.entities.drive, 'D:');
});

test('"and" between nouns is not split; chat pleasantries are not multi-intent', async () => {
  assert.deepEqual(splitClauses('what is the difference between ram and storage'), [
    'what is the difference between ram and storage',
  ]);
  const chat = await route('hi, how are you');
  assert.equal(chat.requiresPlanning, false);
});

// ---- 9 + 11: ambiguous / unknown -> fallback -> safe default ----------------------------------------------------
test('out-of-distribution text is not given a confident label', async () => {
  const result = await route('zxqv blorp fnargle');
  assert.equal(result.decision, 'safe-default');
  assert.ok(result.reasons.includes('out-of-distribution'));
  assert.equal(result.intent, 'GENERAL_CHAT');
});

test('uncertain query goes to the model fallback and its validated answer is used', async () => {
  const calls = [];
  const router = routerWith(async (args) => {
    calls.push(args);
    return {
      intent: 'document_intelligence',
      subIntent: 'READ',
      confidence: 0.82,
      entities: { application: 'excel' },
      steps: [],
    };
  });
  const result = await router.route('can you help me with excel');
  assert.equal(calls.length, 1);
  assert.equal(result.source, 'qwen');
  assert.equal(result.intent, 'DOCUMENT_INTELLIGENCE');
  assert.equal(calls[0].model, 'fake-qwen');
  assert.equal(calls[0].temperature, 0);
  assert.match(calls[0].prompt, /<<<\ncan you help me with excel\n>>>/);
});

test('fallback answer below the confidence floor is not used', async () => {
  const router = routerWith(async () => ({ intent: 'CODING', confidence: 0.3, steps: [] }));
  const result = await router.route('can you help me with excel');
  assert.equal(result.decision, 'safe-default');
  assert.ok(result.reasons.includes('qwen-low-confidence'));
});

test('malformed model JSON is retried within the limit, then a safe default', async () => {
  let calls = 0;
  const router = routerWith(async () => {
    calls += 1;
    throw new Error('Model returned non-JSON output: sure! the intent is');
  });
  const result = await router.route('can you help me with excel');
  assert.equal(calls, 2); // 1 attempt + 1 retry
  assert.equal(result.decision, 'safe-default');
  assert.equal(result.stages.qwen.attempts, 2);
});

test('invalid model output (unknown intent, executable payloads) is rejected', () => {
  assert.equal(validateModelRouting({ intent: 'RUN_POWERSHELL', confidence: 0.99 }).ok, false);
  assert.equal(validateModelRouting({ intent: 'APP_CONTROL', confidence: 7 }).ok, false);
  assert.equal(validateModelRouting([]).ok, false);
  const ok = validateModelRouting({
    intent: 'APP_CONTROL',
    subIntent: 'FORMAT_DISK',
    confidence: 0.9,
    entities: { application: 'vlc', 'bad key!': 'x', command: 'x'.repeat(5000) },
    steps: [{ intent: 'BROWSER_CONTROL', description: 'visit github' }],
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.value.subIntent, null);
  assert.equal(ok.value.entities['bad key!'], undefined);
  assert.equal(ok.value.entities.command.length, 200);
  assert.equal(ok.value.requiresPlanning, false);
});

test('fallback timeout is enforced', async () => {
  const router = routerWith(
    ({ signal }) =>
      new Promise((_, reject) =>
        signal.addEventListener('abort', () => reject(new Error('aborted'))),
      ),
    { timeoutMs: 500 },
  );
  const started = Date.now();
  const result = await router.route('can you help me with excel');
  assert.ok(Date.now() - started < 3000);
  assert.equal(result.stages.qwen.error, 'timeout');
  assert.equal(result.decision, 'safe-default');
});

// ---- 15: Ollama unavailable ---------------------------------------------------------------------------------------
test('Ollama unavailable: safe default, then the circuit breaker skips further calls', async () => {
  let calls = 0;
  const router = routerWith(async () => {
    calls += 1;
    return offline();
  });
  const first = await router.route('can you help me with excel');
  assert.equal(first.decision, 'safe-default');
  assert.match(first.stages.qwen.error, /ollama-unavailable/);
  const second = await router.route('check my printer');
  assert.equal(calls, 1);
  assert.match(second.stages.qwen.error, /circuit open/);
  // Obvious commands never need the model at all.
  assert.equal((await router.route('open calculator')).intent, 'APP_CONTROL');
});

test('fallback concurrency is bounded; overflow gets a safe default instead of queueing forever', async () => {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const fallback = createFallbackRouter({
    registry,
    complete: async () => {
      await gate;
      return { intent: 'GENERAL_CHAT', confidence: 0.9, steps: [] };
    },
    config: () => ({
      enabled: true,
      timeoutMs: 5000,
      retries: 0,
      maxConcurrent: 1,
      maxQueue: 1,
      model: 'm',
      circuitBreakMs: 1000,
      minConfidence: 0.6,
    }),
  });
  const a = fallback.classify({ text: 'a' });
  const b = fallback.classify({ text: 'b' });
  const c = await fallback.classify({ text: 'c' });
  assert.equal(c.error, 'busy');
  release();
  assert.equal((await a).ok, true);
  assert.equal((await b).ok, true);
});

// ---- 16: classifier unavailable (stands in for "Python service unavailable": no separate process exists) ---------
test('classifier unavailable: heuristics still route obvious requests, the rest falls back safely', async () => {
  const router = createHybridRouter({
    config: baseConfig({ enabled: false }),
    classifier: () => null,
  });
  const obvious = await router.route('open calculator');
  assert.equal(obvious.intent, 'APP_CONTROL');
  const unclear = await router.route(
    'tell me about the weather patterns over the indian ocean please',
  );
  assert.ok(unclear.reasons.includes('classifier-unavailable'));
  assert.notEqual(unclear.decision, 'invalid');
});

// ---- 14: empty / malformed ----------------------------------------------------------------------------------------
test('empty and malformed input never throws', async () => {
  for (const input of ['', '   ', '!!!???', null, undefined, 42, { text: 'open vlc' }]) {
    const result = await local.route(input);
    assert.equal(result.decision, 'invalid');
    assert.equal(result.intent, 'GENERAL_CHAT');
  }
  const long = await local.route(`fix my wifi ${'x'.repeat(10000)}`);
  assert.ok(long.reasons.includes('classified-on-first-4000-characters'));
});

test('concurrent requests are independent', async () => {
  const texts = [
    'open vlc',
    'fix my wifi',
    'translate hello to tamil',
    'what is dns',
    'zip the downloads folder',
  ];
  const results = await Promise.all(
    Array.from({ length: 200 }, (_, i) => local.route(texts[i % texts.length])),
  );
  results.forEach((result, i) => assert.equal(result.intent, results[i % texts.length].intent));
});

// ---- integration contract -----------------------------------------------------------------------------------------
test('the hybrid router never grants computer tools', async () => {
  const toolFree = classifyIntent({ message: 'how much ram do i have', computerRequest: null });
  const turn = { mode: 'hybrid', canApply: true, result: await route('how much ram do i have') };
  const { classification } = refineClassification(toolFree, turn);
  assert.equal(classification.requiresTools, false);
  assert.ok(!classification.requiredCapabilities.includes('tools'));
  assert.equal(publicRoute(turn, { computerRequest: null }).actionNotAdmitted, true);
  // Admitted computer tasks keep the existing classification untouched.
  assert.equal(
    (
      await routeChatTurn({
        message: 'open vlc',
        computerRequest: { requiresTools: true },
        router: local,
      })
    ).canApply,
    false,
  );
});

test('hybrid refines tool-free repair routing and hints planTurn; shadow mode changes nothing', async () => {
  const legacy = classifyIntent({
    message: 'my laptop keeps losing internet',
    computerRequest: null,
  });
  const turn = {
    mode: 'hybrid',
    canApply: true,
    result: await route('my laptop keeps losing internet'),
  };
  const refined = refineClassification(legacy, turn);
  assert.equal(refined.classification.agentId, 'windows-repair');
  assert.equal(refined.classification.requiresTools, false);
  const teach = {
    mode: 'hybrid',
    canApply: true,
    result: await route('teach me python from scratch'),
  };
  assert.equal(planHint(teach).intent, 'TEACHING');
  assert.equal(refineClassification(legacy, { ...turn, mode: 'shadow' }).applied, false);
  assert.equal(planHint({ ...teach, mode: 'shadow' }), null);
});

test('legacy mode skips the hybrid router entirely', async () => {
  process.env.INTENT_ROUTER_MODE = 'legacy';
  try {
    assert.equal(await routeChatTurn({ message: 'open vlc', router: local }), null);
  } finally {
    delete process.env.INTENT_ROUTER_MODE;
  }
});

// ---- model, dataset, configuration integrity ----------------------------------------------------------------------
test('a tampered model file is refused', () => {
  const model = JSON.parse(fs.readFileSync(locateVersion(activeVersionName()), 'utf8'));
  validateModelDocument(model);
  const tampered = structuredClone(model);
  tampered.calibration.calibrators[0].A = 0;
  assert.throws(() => loadClassifier(tampered), /digest mismatch/);
});

test('model versions can be activated and rolled back', () => {
  resetClassifierCache();
  const bundled = activeVersionName();
  const copy = { ...JSON.parse(fs.readFileSync(locateVersion(bundled), 'utf8')), version: 'v999' };
  copy.digest = modelDigest(copy); // re-signed under its new version, as training would
  saveModelVersion(copy);
  setActiveVersion('v999');
  assert.equal(activeVersionName(), 'v999');
  assert.equal(activeClassifier().version, 'v999');
  rollbackModel();
  assert.equal(activeVersionName(), bundled);
  assert.throws(() => saveModelVersion(copy), /already exists/);
});

test('dataset: committed CSV matches the templates; no sentence leaks across splits or from the challenge set', () => {
  assert.equal(
    buildDatasetFile({ check: true }).upToDate,
    true,
    'run node src/router/ml/dataset/build.js',
  );
  const rows = loadDataset();
  const seen = new Map();
  for (const row of rows) {
    const key = normalizeQuery(row.text);
    assert.ok(!seen.has(key) || seen.get(key) === row.split, `"${row.text}" appears in two splits`);
    seen.set(key, row.split);
  }
  const challenge = challengeTextSet(loadChallenge());
  for (const row of rows)
    assert.ok(
      !challenge.has(normalizeQuery(row.text)),
      `challenge sentence in dataset: ${row.text}`,
    );
  for (const intent of registry.ids())
    assert.ok(
      rows.filter((r) => r.intent === intent).length >= 100,
      `${intent} has < 100 examples`,
    );
});

test('feedback merge: only verified labels, only into training, never colliding with held-out data', () => {
  const rows = [
    { text: 'open vlc', intent: 'APP_CONTROL', split: 'train' },
    { text: 'what is dns', intent: 'GENERAL_KNOWLEDGE', split: 'test' },
  ];
  const merged = mergeVerifiedFeedback(
    rows,
    [
      { text: 'play some lofi beats', intent: 'APP_CONTROL', verified: true },
      { text: 'qwen guessed this', intent: 'CODING', verified: false },
      { text: 'What is DNS?', intent: 'CODING', verified: true },
      { text: 'Open Calculator.', intent: 'APP_CONTROL', verified: true },
    ],
    { challengeTexts: challengeTextSet(loadChallenge()), knownIntents: new Set(registry.ids()) },
  );
  assert.deepEqual(
    merged.added.map((r) => [r.text, r.split]),
    [['play some lofi beats', 'train']],
  );
  assert.deepEqual(merged.rejected.map((r) => r.reason).sort(), [
    'held-out-collision',
    'held-out-collision',
    'unverified',
  ]);
});

test('registry and rules are validated', () => {
  assert.throws(() => createRegistry({ intents: [{ id: 'bad id' }] }), /Invalid intent registry/);
  assert.throws(
    () =>
      createRegistry({
        intents: [
          {
            id: 'X_Y',
            description: 'd',
            examples: [],
            subIntents: [],
            targetAgent: 'no-such-agent',
            priority: 1,
            enabled: true,
          },
        ],
      }),
    /not a known agent/,
  );
  assert.throws(
    () =>
      compileRules(
        { rules: [{ id: 'r', intent: 'NOPE', score: 0.9, match: { any: ['x'] } }] },
        { knownIntents: new Set(['A']) },
      ),
    /unknown intent/,
  );
  assert.throws(
    () =>
      compileRules({ rules: [{ id: 'r', intent: 'A', score: 0.9, match: { any: ['@missing'] } }] }),
    /unknown lexicon/,
  );
  assert.ok(
    heuristicEngine().compiled.rules.length < 60,
    'keep the rule set small and maintainable',
  );
});

test('disabled intents are never returned', async () => {
  const doc = JSON.parse(
    fs.readFileSync(new URL('../src/router/intent/intents.json', import.meta.url), 'utf8'),
  );
  doc.intents.find((i) => i.id === 'TRANSLATION').enabled = false;
  const reduced = createRegistry(doc);
  const model = JSON.parse(fs.readFileSync(locateVersion(activeVersionName()), 'utf8'));
  const classifier = loadClassifier(model, { enabledIntents: new Set(reduced.ids()) });
  const router = createHybridRouter({
    registry: reduced,
    classifier: () => classifier,
    config: baseConfig({ enabled: false }),
  });
  const result = await router.route('translate good morning to tamil');
  assert.notEqual(result.intent, 'TRANSLATION');
});

test('normaliser, CSV and calibration primitives', () => {
  assert.equal(
    normalizeQuery("Can't open Wi-Fi settings, pls!"),
    'cannot open wifi settings please',
  );
  assert.equal(normalizeQuery('Write C++ and C# code'), 'write cplusplus and csharp code');
  const csv = toCsv([{ text: 'a, "quoted"\nline', intent: 'X' }], ['text', 'intent']);
  assert.deepEqual(parseCsv(csv), [{ text: 'a, "quoted"\nline', intent: 'X' }]);
  const platt = fitPlatt([-2, -1, -0.5, 0.5, 1, 2], [false, false, false, true, true, true]);
  assert.ok(sigmoid(platt, 2) > 0.8 && sigmoid(platt, -2) < 0.2);
  assert.match(buildFallbackPrompt(registry, 'x').system, /never perform actions/);
});
