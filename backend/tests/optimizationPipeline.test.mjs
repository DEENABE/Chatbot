/**
 * Comprehensive unit, integration, token-reduction, quality, safety, and rollback test suite
 * for the Chanakya AI 4-phase local optimization pipeline.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chanakya-opt-tests-'));
process.env.APP_DATA_PATH = dataDir;
process.env.INDICTRANS_SERVICE_URL = 'http://127.0.0.1:1';
process.env.TOOL_ENGINE_SESSION_SECRET = 'opt-test-secret-for-signing-proposals-0123456789';

const { estimateTokens } = await import('../src/lib/chunking/index.js');
const { getOptimizationConfig, isFeatureEnabled } = await import('../src/optimization/config.js');
const { estimateQueryComplexity, COMPLEXITY_LEVELS } = await import(
  '../src/optimization/QueryComplexityEstimator.js'
);
const { resolveCanonicalIntent, resolveFastClassifierModel, CANONICAL_INTENTS } = await import(
  '../src/optimization/IntentTaxonomy.js'
);
const { calculateTokenBudget } = await import('../src/optimization/TokenBudgetManager.js');
const {
  summarizeMessagesExtractive,
  getOrUpdateConversationSummary,
  resetSummarizerSchemaCache,
} = await import('../src/optimization/ConversationSummarizer.js');
const { selectRelevantContext } = await import('../src/optimization/ContextSelector.js');
const { compressPassage, compressRetrievedSources } = await import(
  '../src/optimization/ContextCompressor.js'
);
const { retrieveLayeredMemory, offlineSemanticSimilarity, MEMORY_LAYERS } = await import(
  '../src/optimization/MemoryRouter.js'
);
const { routeToolsForQuery, compressToolSchema, filterOrchestratorActions } = await import(
  '../src/optimization/ToolRouter.js'
);
const { selectDynamicModelForTask } = await import('../src/optimization/ModelRoutingPolicy.js');
const { decideVerificationMode, runLightweightAudit, VERIFICATION_MODES } = await import(
  '../src/optimization/AdaptiveVerification.js'
);
const {
  ResponseCache,
  isCacheEligible,
  buildContextSignature,
  responseCache,
} = await import('../src/optimization/ResponseCache.js');
const { buildLayeredSystemPrompt, CORE_SYSTEM_PROMPT } = await import(
  '../src/optimization/PromptBuilder.js'
);
const { LLMPerformanceMonitor, llmPerformanceMonitor } = await import(
  '../src/optimization/LLMPerformanceMonitor.js'
);
const { selectModelRoute } = await import('../src/services/modelRouter.js');
const { ALLOWED_ACTIONS } = await import('../src/orchestrator/OrchestratorPlanner.js');

// ---------------------------------------------------------------------------
// 1. QueryComplexityEstimator
// ---------------------------------------------------------------------------
test('QueryComplexityEstimator classifies SIMPLE, NORMAL, COMPLEX, and VERY_COMPLEX with zero LLM calls', () => {
  const simple = estimateQueryComplexity({ message: 'What is DNS?' });
  assert.equal(simple.level, COMPLEXITY_LEVELS.SIMPLE);
  assert.equal(simple.legacyLevel, 'simple');

  const greeting = estimateQueryComplexity({ message: 'hello!' });
  assert.equal(greeting.level, COMPLEXITY_LEVELS.SIMPLE);

  const memoryQa = estimateQueryComplexity({ message: 'What is my name?', intent: CANONICAL_INTENTS.MEMORY_QA });
  assert.equal(memoryQa.level, COMPLEXITY_LEVELS.SIMPLE);

  // Everyday "why" question must NOT escalate to COMPLEX (avoids wasteful 3-4 LLM calls)
  const everyday = estimateQueryComplexity({
    message: 'Why does ice float on liquid water inside a normal glass?',
  });
  assert.ok(
    everyday.level === COMPLEXITY_LEVELS.SIMPLE || everyday.level === COMPLEXITY_LEVELS.NORMAL,
    `expected SIMPLE or NORMAL, got ${everyday.level} (score=${everyday.score})`,
  );

  // Multi-factor trade-off comparison -> COMPLEX
  const complex = estimateQueryComplexity({
    message:
      'Compare microservices and a modular monolith for a five-person startup, with the trade-offs in cost, speed and reliability.',
  });
  assert.equal(complex.level, COMPLEXITY_LEVELS.COMPLEX);
  assert.equal(complex.legacyLevel, 'complex');

  // Deep multi-step architecture spec -> VERY_COMPLEX + high-risk check
  const veryComplex = estimateQueryComplexity({
    message:
      'Design a comprehensive production-ready distributed architecture for a multi-tenant security audit platform:\n1. Compare database partitioning trade-offs and failure modes\n2. Implement an encryption key rotation pipeline step-by-step\n3. Evaluate latency, scalability, and disaster recovery benchmarks across regions.',
    intent: CANONICAL_INTENTS.MULTI_STEP_REASONING,
  });
  assert.equal(veryComplex.level, COMPLEXITY_LEVELS.VERY_COMPLEX);
  assert.equal(veryComplex.isHighRisk, true);
});

// ---------------------------------------------------------------------------
// 2. TokenBudgetManager
// ---------------------------------------------------------------------------
test('TokenBudgetManager dynamically allocates budgets by intent and complexity', () => {
  const simple = calculateTokenBudget({
    intent: CANONICAL_INTENTS.GENERAL_QA,
    complexity: COMPLEXITY_LEVELS.SIMPLE,
    hardwareMaxCtx: 8192,
    userMaxCtx: 8192,
  });
  const complex = calculateTokenBudget({
    intent: CANONICAL_INTENTS.MULTI_STEP_REASONING,
    complexity: COMPLEXITY_LEVELS.VERY_COMPLEX,
    hardwareMaxCtx: 8192,
    userMaxCtx: 8192,
  });
  const coding = calculateTokenBudget({
    intent: CANONICAL_INTENTS.CODING,
    complexity: COMPLEXITY_LEVELS.COMPLEX,
    hardwareMaxCtx: 8192,
    userMaxCtx: 8192,
  });
  const winAction = calculateTokenBudget({
    intent: CANONICAL_INTENTS.WINDOWS_ACTION,
    complexity: COMPLEXITY_LEVELS.SIMPLE,
    hasTools: true,
    hardwareMaxCtx: 8192,
    userMaxCtx: 8192,
  });

  assert.ok(simple.maxOutputTokens >= 256 && simple.maxOutputTokens <= 512);
  assert.ok(simple.numCtx < complex.numCtx, 'simple query uses smaller num_ctx than complex query');
  assert.ok(complex.maxOutputTokens >= 1500);
  assert.equal(simple.retrievalTopK, 0, 'no docs -> retrievalTopK 0');
  assert.equal(coding.modelTier, 'coding');
  assert.ok(coding.maxOutputTokens >= 1400);
  assert.ok(winAction.maxTools <= 6 && winAction.maxOutputTokens <= 512);
  assert.equal(winAction.inferenceOptions.temperature, 0.1);

  // Technical teaching gets generous output budget and non-greedy thinking sampling
  const teaching = calculateTokenBudget({
    intent: CANONICAL_INTENTS.GENERAL_QA,
    complexity: COMPLEXITY_LEVELS.SIMPLE,
    isTeaching: true,
    thinking: true,
    hardwareMaxCtx: 8192,
    userMaxCtx: 8192,
  });
  assert.ok(teaching.maxOutputTokens >= 1600, `teaching output floor expected >=1600, got ${teaching.maxOutputTokens}`);
  assert.equal(teaching.inferenceOptions.temperature, 0.6);
  assert.equal(teaching.inferenceOptions.top_p, 0.95);
  assert.equal(teaching.inferenceOptions.top_k, 20);
  assert.equal(teaching.modelTier, 'standard');
});

// ---------------------------------------------------------------------------
// 3. IntentTaxonomy & Fast Classifier Selection
// ---------------------------------------------------------------------------
test('IntentTaxonomy resolves canonical intents and prefers lightweight classifier model', async () => {
  assert.equal(
    resolveCanonicalIntent({ message: 'What is my name?' }).intent,
    CANONICAL_INTENTS.MEMORY_QA,
  );
  assert.equal(
    resolveCanonicalIntent({ message: 'Translate good morning to Tamil' }).intent,
    CANONICAL_INTENTS.TRANSLATION,
  );
  assert.equal(
    resolveCanonicalIntent({
      message: 'Summarize this PDF report',
      hasAttachments: true,
    }).intent,
    CANONICAL_INTENTS.DOCUMENT_SUMMARY,
  );
  assert.equal(
    resolveCanonicalIntent({
      message: 'Open Chrome',
      computerRequest: { call: { tool: 'app', action: 'openApp' } },
    }).intent,
    CANONICAL_INTENTS.WINDOWS_ACTION,
  );

  const fastModel = await resolveFastClassifierModel({
    discover: async () => [
      { id: 'qwen3.5:9b', capabilities: ['completion'], size: 5.8e9 },
      { id: 'phi4-mini:latest', capabilities: ['completion'], size: 2.2e9 },
    ],
    resolveGeneral: async () => 'qwen3.5:9b',
  });
  assert.equal(fastModel, 'phi4-mini:latest');
});

// ---------------------------------------------------------------------------
// 4. ConversationSummarizer & ContextSelector
// ---------------------------------------------------------------------------
test('ConversationSummarizer preserves project facts/decisions and strips filler', () => {
  const memDb = new Database(':memory:');
  resetSummarizerSchemaCache();
  const older = [
    {
      role: 'user',
      content:
        'We decided to build the Atlas backend with PostgreSQL and LanceDB. Our deadline is December 15, 2026.',
    },
    { role: 'assistant', content: 'Noted: PostgreSQL + LanceDB with December 15, 2026 deadline.' },
    { role: 'user', content: 'Thanks!' },
    { role: 'assistant', content: 'You are welcome!' },
    { role: 'user', content: 'Haha cool, sounds good.' },
    { role: 'assistant', content: 'Glad to help!' },
    {
      role: 'user',
      content: 'There is still an unresolved bug in invoice-report.pdf parsing on page 4.',
    },
  ];
  const res1 = getOrUpdateConversationSummary({
    userId: 'u1',
    conversationId: 'c1',
    olderMessages: older,
    database: memDb,
  });
  assert.equal(res1.cached, false);
  assert.match(res1.text, /PostgreSQL/i);
  assert.match(res1.text, /December 15, 2026/i);
  assert.match(res1.text, /invoice-report\.pdf/i);
  assert.doesNotMatch(res1.text, /Haha cool/i);

  // Second call hits cached SQLite summary
  const res2 = getOrUpdateConversationSummary({
    userId: 'u1',
    conversationId: 'c1',
    olderMessages: older,
    database: memDb,
  });
  assert.equal(res2.cached, true);
  assert.equal(res2.text, res1.text);
  memDb.close();
  resetSummarizerSchemaCache();
});

test('ContextSelector reduces long history tokens, drops noisy history on MEMORY_QA, preserves tool chains', () => {
  const noisyHistory = [
    { role: 'user', content: 'For Atlas project we chose PostgreSQL and LanceDB.' },
    { role: 'assistant', content: 'Recorded PostgreSQL and LanceDB for Atlas.' },
  ];
  for (let i = 0; i < 14; i++) {
    noisyHistory.push(
      { role: 'user', content: `Unrelated small talk question number ${i} about hobbies and coffee brewing.` },
      { role: 'assistant', content: `Detailed conversational response number ${i} discussing general trivia and pleasantries.` },
    );
  }

  // Long conversation follow-up compresses history & keeps Atlas context
  const longSel = selectRelevantContext({
    query: 'Which database did we choose for Atlas?',
    history: noisyHistory,
    intent: CANONICAL_INTENTS.GENERAL_QA,
    budget: { conversationHistoryBudget: 450, maxRecentMessages: 4 },
    useSummarizer: true,
  });
  assert.ok(longSel.summaryMessage, 'older messages summarized');
  assert.ok(
    longSel.stats.selectedTokens < longSel.stats.originalTokens * 0.5,
    `expected >50% history token reduction (${longSel.stats.selectedTokens} vs ${longSel.stats.originalTokens})`,
  );
  const combined = `${longSel.summaryMessage.content}\n${longSel.selectedHistory.map((m) => m.content).join('\n')}`;
  assert.match(combined, /PostgreSQL/i);

  // Direct MEMORY_QA drops unrelated noisy history completely
  const memSel = selectRelevantContext({
    query: 'What is my name?',
    history: noisyHistory,
    intent: CANONICAL_INTENTS.MEMORY_QA,
    budget: { conversationHistoryBudget: 200, maxRecentMessages: 2 },
  });
  assert.equal(memSel.selectedHistory.length, 0);
  assert.equal(memSel.summaryMessage, null);

  // Active tool loop preserves tool calls and results intact
  const toolHistory = [
    ...noisyHistory.slice(0, 4),
    { role: 'user', content: 'List high CPU processes' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'tc1', function: { name: 'process_list', arguments: {} } }] },
    { role: 'tool', tool_call_id: 'tc1', tool_name: 'process_list', content: '{"processes":[]}' },
  ];
  const toolSel = selectRelevantContext({
    query: 'List high CPU processes',
    history: toolHistory,
    intent: CANONICAL_INTENTS.WINDOWS_ACTION,
    hasTools: true,
  });
  assert.ok(toolSel.selectedHistory.some((m) => m.role === 'tool' && m.tool_call_id === 'tc1'));
});

// ---------------------------------------------------------------------------
// 5. ContextCompressor
// ---------------------------------------------------------------------------
test('ContextCompressor shrinks verbose RAG passages while preserving exact facts, numbers, dates, and tables', () => {
  const filler =
    'Administrative logistics schedules, canteen vendor notices, parking badges, and routine office bulletins remained unchanged across regional branches. ';
  const largeDoc = `[Page 1]\n${filler.repeat(18)}\nNorthwind Energy reported Q3 2025 revenue of 84.5 crore INR with an operating margin of 21.4%.\n${filler.repeat(18)}\n| Metric | Value |\n| --- | --- |\n| Revenue | 84.5 crore INR |\n| Margin | 21.4% |`;

  const result = compressPassage(largeDoc, 'What was Northwind Q3 2025 revenue and margin?', {
    maxTokens: 160,
  });
  assert.equal(result.compressed, true);
  assert.ok(result.compressedTokens < result.originalTokens * 0.4);
  assert.match(result.text, /84\.5 crore INR/);
  assert.match(result.text, /21\.4%/);
  assert.match(result.text, /\| Metric \| Value \|/);

  // Computed spreadsheet results stay untouched
  const computedSources = [
    { filename: 'sales.xlsx', label: 'computed', text: 'COMPUTED RESULT: Total = 42,500', computed: true },
    { filename: 'report.pdf', label: 'page 1', text: largeDoc, rerankScore: 0.8 },
  ];
  const batch = compressRetrievedSources(computedSources, 'revenue and margin', {
    maxTotalTokens: 250,
  });
  assert.equal(batch.sources[0].text, 'COMPUTED RESULT: Total = 42,500');
  assert.match(batch.sources[1].text, /84\.5 crore INR/);
  assert.ok(batch.stats.compressedTokens < batch.stats.originalTokens);
});

// ---------------------------------------------------------------------------
// 6. ToolRouter & Schema Compression
// ---------------------------------------------------------------------------
test('ToolRouter dramatically reduces tool schemas and preserves safety/confirmation constraints', () => {
  const mockTools = [
    {
      type: 'function',
      function: {
        name: 'app_openApp',
        description: 'Resolve and open an installed Windows application by name from the local registry. Never invent paths.',
        parameters: { type: 'object', properties: { query: { type: 'string', description: 'Parameter query' } }, required: ['query'], additionalProperties: false },
      },
    },
    {
      type: 'function',
      function: {
        name: 'file_deleteFile',
        description: 'Permanently delete a file at an approved Windows path. Destructive operation requiring explicit user confirmation.',
        parameters: { type: 'object', properties: { path: { type: 'string', description: 'Approved path' } }, required: ['path'], additionalProperties: false },
      },
    },
    {
      type: 'function',
      function: {
        name: 'process_list',
        description: 'List currently running Windows processes with CPU and memory usage.',
        parameters: { type: 'object', properties: { sortBy: { type: 'string', enum: ['cpu', 'memory'], description: 'Sort criterion' } }, required: [], additionalProperties: false },
      },
    },
    {
      type: 'function',
      function: {
        name: 'powershell_execute',
        description: 'Unrestricted shell command execution.',
        parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
      },
    },
  ];
  for (let i = 0; i < 25; i++) {
    mockTools.push({
      type: 'function',
      function: {
        name: `browser_extraAction${i}`,
        description: `Verbose browser automation action ${i} explaining every possible detail of DOM traversal and layout handling.`,
        parameters: { type: 'object', properties: { selector: { type: 'string', description: 'Long CSS selector explanation for element lookup' } }, required: ['selector'] },
      },
    });
  }

  const routed = routeToolsForQuery({
    query: 'Open Chrome browser app',
    tools: mockTools,
    maxTools: 4,
    compress: true,
  });
  assert.ok(routed.selectedTools.length <= 4);
  assert.ok(routed.selectedTools.some((t) => t.function.name === 'app_openApp'));
  assert.ok(!routed.selectedTools.some((t) => t.function.name === 'powershell_execute'), 'blocked critical shell tool');
  assert.ok(routed.stats.reductionPct >= 75, `expected >=75% tool token reduction, got ${routed.stats.reductionPct}%`);

  // Verify safety markers survive compression
  const compressedDelete = compressToolSchema(mockTools[1]);
  assert.match(compressedDelete.function.description, /\[DESTRUCTIVE\]/);
  assert.match(compressedDelete.function.description, /\[CONFIRM\]/);
  assert.deepEqual(compressedDelete.function.parameters.required, ['path']);
  assert.equal(compressedDelete.function.parameters.additionalProperties, false);

  // Verify OrchestratorPlanner action filtering
  const filteredActions = filterOrchestratorActions(ALLOWED_ACTIONS, 'diagnose wifi network ping');
  assert.ok(filteredActions.length < ALLOWED_ACTIONS.length);
  assert.ok(filteredActions.some((a) => a.tool === 'network'));
});

// ---------------------------------------------------------------------------
// 7. ModelRoutingPolicy & AdaptiveVerification
// ---------------------------------------------------------------------------
test('ModelRoutingPolicy routes by complexity/intent and falls back cleanly', () => {
  const installed = [
    { id: 'qwen3:8b', family: 'qwen3', size: 4e9, capabilities: ['completion', 'tools', 'thinking'], contextWindow: 32768 },
    { id: 'qwen3.5:9b', family: 'qwen35', size: 4.8e9, capabilities: ['completion', 'tools', 'vision', 'thinking'], contextWindow: 32768 },
    { id: 'qwen2.5-coder:14b', family: 'qwen2', size: 5.5e9, capabilities: ['completion', 'tools'], contextWindow: 32768 },
    { id: 'deepseek-r1:8b', family: 'qwen3', size: 4.2e9, capabilities: ['completion', 'thinking'], contextWindow: 32768 },
  ];

  assert.equal(
    selectDynamicModelForTask({ models: installed, intent: CANONICAL_INTENTS.GENERAL_QA, complexity: COMPLEXITY_LEVELS.SIMPLE })?.model,
    'qwen3:8b',
  );
  assert.equal(
    selectDynamicModelForTask({ models: installed, intent: CANONICAL_INTENTS.CODING, complexity: COMPLEXITY_LEVELS.NORMAL })?.model,
    'qwen2.5-coder:14b',
  );
  assert.equal(
    selectDynamicModelForTask({ models: installed, intent: CANONICAL_INTENTS.MULTI_STEP_REASONING, complexity: COMPLEXITY_LEVELS.VERY_COMPLEX, willMerge: false })?.model,
    'deepseek-r1:8b',
  );
  assert.equal(
    selectDynamicModelForTask({ models: installed, intent: CANONICAL_INTENTS.WINDOWS_ACTION, hasTools: true })?.model,
    'qwen3.5:9b',
  );

  // Teaching queries use standard tier (never downgraded to fast tier) and respect 14B env wiring
  const with14b = [
    ...installed,
    { id: 'qwen3:14b', family: 'qwen3', size: 9e9, capabilities: ['completion', 'tools', 'thinking'], contextWindow: 32768 },
    { id: 'deepseek-r1:14b', family: 'qwen2', size: 9e9, capabilities: ['completion', 'thinking'], contextWindow: 32768 },
  ];
  process.env.OPT_MODEL_NORMAL = 'qwen3:14b';
  process.env.OPT_MODEL_TEACHING = 'qwen3:14b';
  process.env.OPT_MODEL_COMPLEX = 'deepseek-r1:14b';
  const previousSimpleTier = process.env.OPT_TEACHING_SIMPLE_TIER;
  const previousSimpleModel = process.env.OPT_MODEL_SIMPLE;
  process.env.OPT_TEACHING_SIMPLE_TIER = 'teaching';
  try {
    // OPT_TEACHING_SIMPLE_TIER=fast keeps SIMPLE teaching on the fast tier; NORMAL teaching still uses the 14B teacher.
    process.env.OPT_TEACHING_SIMPLE_TIER = 'fast';
    process.env.OPT_MODEL_SIMPLE = 'qwen3:8b';
    assert.equal(
      selectDynamicModelForTask({
        models: with14b,
        intent: CANONICAL_INTENTS.GENERAL_QA,
        complexity: COMPLEXITY_LEVELS.SIMPLE,
        isTeaching: true,
      })?.model,
      'qwen3:8b',
    );
    assert.equal(
      selectDynamicModelForTask({
        models: with14b,
        intent: CANONICAL_INTENTS.GENERAL_QA,
        complexity: COMPLEXITY_LEVELS.NORMAL,
        isTeaching: true,
      })?.model,
      'qwen3:14b',
    );
    process.env.OPT_TEACHING_SIMPLE_TIER = 'teaching';
    assert.equal(
      selectDynamicModelForTask({
        models: with14b,
        intent: CANONICAL_INTENTS.GENERAL_QA,
        complexity: COMPLEXITY_LEVELS.SIMPLE,
        isTeaching: true,
      })?.model,
      'qwen3:14b',
    );
    assert.equal(
      selectDynamicModelForTask({
        models: with14b,
        intent: CANONICAL_INTENTS.MULTI_STEP_REASONING,
        complexity: COMPLEXITY_LEVELS.VERY_COMPLEX,
        isTeaching: true,
        willMerge: false,
      })?.model,
      'deepseek-r1:14b',
    );
  } finally {
    delete process.env.OPT_MODEL_NORMAL;
    delete process.env.OPT_MODEL_TEACHING;
    delete process.env.OPT_MODEL_COMPLEX;
    if (previousSimpleModel === undefined) delete process.env.OPT_MODEL_SIMPLE;
    else process.env.OPT_MODEL_SIMPLE = previousSimpleModel;
    if (previousSimpleTier === undefined) delete process.env.OPT_TEACHING_SIMPLE_TIER;
    else process.env.OPT_TEACHING_SIMPLE_TIER = previousSimpleTier;
  }

  // Explicit user pin still wins in selectModelRoute
  const pinned = selectModelRoute({
    models: installed,
    preferences: { generalModel: 'qwen3.5:9b', windowsModel: '', keepAlive: '30s', contextWindow: 8192, thinking: true, agentModels: {} },
    intent: CANONICAL_INTENTS.GENERAL_QA,
    complexity: COMPLEXITY_LEVELS.SIMPLE,
  });
  assert.equal(pinned.model, 'qwen3.5:9b');
});

test('AdaptiveVerification avoids unnecessary merges and audits citations deterministically', () => {
  assert.equal(
    decideVerificationMode({ intent: CANONICAL_INTENTS.GENERAL_QA, complexity: COMPLEXITY_LEVELS.SIMPLE }).mode,
    VERIFICATION_MODES.NONE,
  );
  assert.equal(
    decideVerificationMode({ intent: CANONICAL_INTENTS.GENERAL_QA, complexity: COMPLEXITY_LEVELS.NORMAL }).useAnswerMerger,
    false,
  );
  assert.equal(
    decideVerificationMode({
      intent: CANONICAL_INTENTS.GENERAL_QA,
      complexity: COMPLEXITY_LEVELS.COMPLEX,
      complexityFeatures: { comparisonHits: 1, deepReasoningHits: 1 },
    }).mode,
    VERIFICATION_MODES.MULTI_MODEL,
  );

  const badCitation = runLightweightAudit({
    answer: 'Revenue was 99 crore [Source 5].',
    sources: [{ filename: 'a.pdf', text: 'Revenue was 42 crore.' }],
  });
  assert.equal(badCitation.verified, false);
  assert.ok(badCitation.issues.some((i) => i.startsWith('invalid-citations')));
});

// ---------------------------------------------------------------------------
// 8. ResponseCache (Exact + Semantic + Safety Exclusions)
// ---------------------------------------------------------------------------
test('ResponseCache supports exact & semantic hits, TTL, isolation, and safety exclusions', () => {
  const cache = new ResponseCache();
  const sigA = buildContextSignature({ userId: 'u1', model: 'qwen3:8b', intent: CANONICAL_INTENTS.GENERAL_QA });
  const sigB = buildContextSignature({ userId: 'u2', model: 'qwen3:8b', intent: CANONICAL_INTENTS.GENERAL_QA });

  assert.equal(isCacheEligible({ query: 'What is DNS?', intent: CANONICAL_INTENTS.GENERAL_QA }), true);
  assert.equal(isCacheEligible({ query: 'What is the weather today?', intent: CANONICAL_INTENTS.GENERAL_QA }), false);
  assert.equal(isCacheEligible({ query: 'What is my name?', intent: CANONICAL_INTENTS.MEMORY_QA }), false);
  assert.equal(isCacheEligible({ query: 'Open Chrome', hasTools: true }), false);
  assert.equal(isCacheEligible({ query: 'What is DNS?', historyLength: 2 }), false);
  assert.equal(isCacheEligible({ query: 'What is DNS?', regenerate: true }), false);

  const now = 1_700_000_000_000;
  cache.set({
    query: 'What is DNS?',
    answer: 'DNS translates domain names to IP addresses.',
    contextSignature: sigA,
    userId: 'u1',
    model: 'qwen3:8b',
    ttlMs: 60_000,
    now,
  });

  // Exact hit
  const exact = cache.get({ query: 'what is dns?', contextSignature: sigA, now: now + 1000 });
  assert.equal(exact?.hit, true);
  assert.equal(exact?.cacheType, 'exact');

  // Semantic hit (polite paraphrase)
  const semantic = cache.get({ query: 'Can you please explain what is DNS?', contextSignature: sigA, now: now + 2000 });
  assert.equal(semantic?.hit, true);
  assert.equal(semantic?.cacheType, 'semantic');

  // Context isolation: user B never gets user A's cached answer
  assert.equal(cache.get({ query: 'What is DNS?', contextSignature: sigB, now: now + 2000 }), null);

  // TTL expiration
  assert.equal(cache.get({ query: 'What is DNS?', contextSignature: sigA, now: now + 70_000 }), null);

  // Invalidation on user mutation
  cache.set({ query: 'What is TCP?', answer: 'Transmission Control Protocol.', contextSignature: sigA, userId: 'u1', now });
  cache.invalidateUser('u1');
  assert.equal(cache.get({ query: 'What is TCP?', contextSignature: sigA, now: now + 100 }), null);
});

// ---------------------------------------------------------------------------
// 9. PromptBuilder (KV-cache prefix stability + dynamic policy layering)
// ---------------------------------------------------------------------------
test('PromptBuilder keeps static KV prefix and loads policies only when triggered', () => {
  const plain = buildLayeredSystemPrompt({
    message: 'What is DNS?',
    intent: CANONICAL_INTENTS.GENERAL_QA,
  });
  const chart = buildLayeredSystemPrompt({
    message: 'Draw a bar chart of quarterly sales',
    intent: CANONICAL_INTENTS.GENERAL_QA,
  });
  const toolPrompt = buildLayeredSystemPrompt({
    message: 'Check CPU processes',
    intent: CANONICAL_INTENTS.WINDOWS_ACTION,
    hasTools: true,
    selectedToolCategories: ['process', 'hardware'],
  });

  assert.ok(plain.startsWith(CORE_SYSTEM_PROMPT));
  assert.ok(chart.startsWith(CORE_SYSTEM_PROMPT));
  assert.ok(toolPrompt.startsWith(CORE_SYSTEM_PROMPT));
  assert.ok(estimateTokens(plain) < 70, `plain system prompt should be ultra-compact, got ${estimateTokens(plain)} tokens`);
  assert.doesNotMatch(plain, /CHARTS:|FILES:|TOOLS:|Memory context/);
  assert.match(chart, /CHARTS:/);
  assert.match(toolPrompt, /Processes:/);
  assert.doesNotMatch(toolPrompt, /systemSettings_setConfirmed/, 'unrelated settings policy omitted');
});

// ---------------------------------------------------------------------------
// 10. End-to-End Integration: /api/chat + /api/stats/llm + Rollback Switches
// ---------------------------------------------------------------------------
test('End-to-end /api/chat achieves major token reduction, hits cache safely, logs telemetry, and supports OPT_PIPELINE=off rollback', async () => {
  const chatBodies = [];
  const ollama = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      const json = (v) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(v));
      };
      if (req.url === '/api/tags') {
        return json({
          models: [
            { name: 'qwen3:8b', digest: 'd1', size: 3.2e9 },
            { name: 'qwen3.5:9b', digest: 'd2', size: 3.8e9 },
          ],
        });
      }
      if (req.url === '/api/show') {
        return json({
          capabilities: ['completion', 'tools'],
          model_info: { 'x.context_length': 16384 },
          details: { family: 'qwen3', parameter_size: '8B', quantization_level: 'Q4' },
        });
      }
      if (req.url === '/api/ps') return json({ models: [] });
      if (req.url === '/api/chat') {
        chatBodies.push(body);
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        res.write(`${JSON.stringify({ message: { role: 'assistant', content: 'DNS maps hostnames to IP addresses.' }, done: false })}\n`);
        res.end(`${JSON.stringify({ done: true, prompt_eval_count: estimateTokens(JSON.stringify(body.messages)), eval_count: 8, eval_duration: 2e8 })}\n`);
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });
  });
  await new Promise((resolve) => ollama.listen(0, '127.0.0.1', resolve));
  const mockOllamaUrl = `http://127.0.0.1:${ollama.address().port}`;
  process.env.OLLAMA_URL = mockOllamaUrl;

  const { config } = await import('../src/config.js');
  const prevOllamaUrl = config.ollamaUrl;
  config.ollamaUrl = mockOllamaUrl;
  const { discoverModels } = await import('../src/services/modelRouter.js');
  await discoverModels({ refresh: true });

  const { default: express } = await import('express');
  const { chatRouter } = await import('../src/routes/chat.js');
  const { statsRouter } = await import('../src/routes/stats.js');
  const { db } = await import('../src/services/db.js');
  const { createSession } = await import('../src/services/sessionService.js');

  const userId = crypto.randomUUID();
  db.prepare(
    "INSERT INTO users (id, username, displayName, passwordHash, salt) VALUES (?, 'opttest', 'Opt Tester', 'x', 'y')",
  ).run(userId);
  const { token } = createSession(userId);

  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use('/api/chat', chatRouter);
  app.use('/api/stats', statsRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  const ask = async (message) => {
    const r = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ message, history: [], conversationId: crypto.randomUUID() }),
    });
    return (await r.text()).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  };

  try {
    responseCache.clear();
    llmPerformanceMonitor.reset();

    // 1. Baseline (OPT_PIPELINE=off)
    process.env.OPT_PIPELINE = 'off';
    assert.equal(getOptimizationConfig().enabled, false);
    assert.equal(isFeatureEnabled('promptLayering'), false);
    await ask('What is DNS?');
    const baselineTokens = estimateTokens(JSON.stringify(chatBodies.at(-1).messages));

    // 2. Optimized (OPT_PIPELINE=on)
    process.env.OPT_PIPELINE = 'on';
    assert.equal(getOptimizationConfig().enabled, true);
    const firstOpt = await ask('What is DNS?');
    const optTokens = estimateTokens(JSON.stringify(chatBodies.at(-1).messages));
    assert.ok(
      optTokens < baselineTokens * 0.45,
      `expected >55% input token reduction on simple QA (${optTokens} vs ${baselineTokens})`,
    );
    assert.equal(firstOpt.find((e) => e.type === 'done')?.telemetry?.cacheHit, false);

    // 3. Repeat hits ResponseCache with ZERO Ollama calls!
    const callsBeforeRepeat = chatBodies.length;
    const secondOpt = await ask('Can you explain what is DNS?');
    assert.equal(chatBodies.length, callsBeforeRepeat, 'cache hit must not call Ollama');
    const secondDone = secondOpt.find((e) => e.type === 'done');
    assert.equal(secondDone?.telemetry?.cacheHit, true);

    // 4. Telemetry dashboard endpoint /api/stats/llm works cleanly
    const statsRes = await fetch(`${base}/api/stats/llm`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.equal(statsRes.status, 200);
    const statsData = await statsRes.json();
    assert.ok(statsData.performance.totalRequests >= 2);
    assert.ok(statsData.performance.cacheHits >= 1);
    assert.equal(statsData.optimization.enabled, true);
  } finally {
    config.ollamaUrl = prevOllamaUrl;
    delete process.env.OPT_PIPELINE;
    server.closeAllConnections?.();
    server.close();
    ollama.closeAllConnections?.();
    ollama.close();
    try {
      db.close();
    } catch {}
    try {
      fs.rmSync(dataDir, { recursive: true, force: true });
    } catch {}
  }
});
