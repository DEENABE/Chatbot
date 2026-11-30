/**
 * Unit tests for A (Chat Multi-Model Combine), B (Document Intelligence & Grounded Doc-RAG Multi-Model),
 * and C (Model Tier Routing, Token Budgets, Context Compression & Management).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.APP_DATA_PATH ||= fs.mkdtempSync(path.join(os.tmpdir(), 'chanakya-multimodel-docrag-'));

const { mergeAnswers, synthesisMessages, judgePrompt } = await import(
  '../src/intelligence/answerMerger.js'
);
const { answerStrategy, QUERY_CATEGORIES: C } = await import(
  '../src/intelligence/queryClassifier.js'
);
const { decideVerificationMode, VERIFICATION_MODES } = await import(
  '../src/optimization/AdaptiveVerification.js'
);
const { selectDynamicModelForTask } = await import('../src/optimization/ModelRoutingPolicy.js');
const { COMPLEXITY_LEVELS } = await import('../src/optimization/QueryComplexityEstimator.js');
const { CANONICAL_INTENTS } = await import('../src/optimization/IntentTaxonomy.js');
const { calculateTokenBudget, formatTokenLimitNotice } = await import(
  '../src/optimization/TokenBudgetManager.js'
);
const { explainDocument, explainComparison } = await import('../src/docintel/explainer.js');
const { routeAnswerExport } = await import('../src/docintel/agent.js');
const { routeGenerateWithoutDocuments } = await import('../src/docintel/router.js');

test('A+B: grounded mergeAnswers enforces [Source N] preservation in fast 2-model mode', async () => {
  const synth = synthesisMessages(
    [
      { role: 'system', content: 'Context:\n[Source 1] Revenue was Rs 42 crore in Q4.' },
      { role: 'user', content: 'Compare Q4 revenue with Q3.' },
    ],
    'Compare Q4 revenue with Q3.',
    ['Q4 revenue was Rs 42 crore [Source 1].'],
    '',
    4000,
    { secondOpinion: true, grounded: true },
  );
  const lastUser = synth[synth.length - 1].content;
  assert.match(lastUser, /STRICT DOCUMENT GROUNDING/);
  assert.match(lastUser, /\[Source N\]/);

  const judgeMsgs = judgePrompt('Q?', 'Draft A [Source 1]', 'Draft B', 4000, { grounded: true });
  assert.match(judgeMsgs[0].content, /\[Source N\]/);

  const calls = [];
  let streamed = '';
  const result = await mergeAnswers({
    messages: [
      { role: 'system', content: '[Source 1] Budget is 10M.' },
      { role: 'user', content: 'Analyze budget risks.' },
    ],
    question: 'Analyze budget risks.',
    primary: { id: 'qwen3.5:9b', capabilities: ['completion', 'thinking'] },
    alternate: { id: 'gemma4:e4b', capabilities: ['completion', 'vision'] },
    judge: { id: 'deepseek-r1:8b', capabilities: ['completion', 'thinking'] },
    grounded: true,
    limits: {
      mode: 'fast',
      candidateTimeoutMs: 5000,
      judgeTimeoutMs: 5000,
      candidateTokens: 350,
      judgeTokens: 350,
      agreementThreshold: 0.35,
      maxDraftChars: 4000,
    },
    chat: async ({ model, messages, onToken }) => {
      calls.push({ model, last: messages[messages.length - 1].content });
      const text =
        model === 'gemma4:e4b'
          ? 'Draft from Gemma4: Budget is 10M [Source 1].'
          : 'Final grounded synthesis: Budget is 10M [Source 1].';
      onToken?.(text);
      return { text };
    },
    onToken: (t) => {
      streamed += t;
    },
  });

  assert.equal(result.strategy, 'second-opinion');
  assert.equal(result.grounded, true);
  assert.equal(calls.length, 2, 'fast mode calls alternate once + primary synthesis once');
  assert.equal(calls[0].model, 'gemma4:e4b');
  assert.equal(calls[1].model, 'qwen3.5:9b');
  assert.match(calls[1].last, /STRICT DOCUMENT GROUNDING/);
  assert.match(streamed, /\[Source 1\]/);
});

test('B: AdaptiveVerification & queryClassifier gate grounded document multi-model merge cleanly', () => {
  const prevDocMerge = process.env.DOC_ANSWER_MERGE;
  try {
    process.env.DOC_ANSWER_MERGE = 'auto';
    // Simple lookup stays single-model for low latency
    const simpleDoc = decideVerificationMode({
      intent: CANONICAL_INTENTS.DOCUMENT_QA,
      complexity: COMPLEXITY_LEVELS.SIMPLE,
      hasDocuments: true,
    });
    assert.equal(simpleDoc.useAnswerMerger, false);
    assert.equal(simpleDoc.mode, VERIFICATION_MODES.SELF_CHECK);

    // Complex comparison doc query upgrades to grounded multi-model combine
    const complexDoc = decideVerificationMode({
      intent: CANONICAL_INTENTS.DOCUMENT_QA,
      complexity: COMPLEXITY_LEVELS.COMPLEX,
      complexityFeatures: { comparisonHits: 1 },
      hasDocuments: true,
    });
    assert.equal(complexDoc.useAnswerMerger, true);
    assert.equal(complexDoc.grounded, true);
    assert.equal(complexDoc.mode, VERIFICATION_MODES.MULTI_MODEL);

    // Low-confidence complex RAG also upgrades to grounded multi-model combine
    const lowConfDoc = decideVerificationMode({
      intent: CANONICAL_INTENTS.DOCUMENT_QA,
      complexity: COMPLEXITY_LEVELS.COMPLEX,
      hasDocuments: true,
      retrievalConfidence: { confidence: 0.4 },
    });
    assert.equal(lowConfDoc.useAnswerMerger, true);
    assert.equal(lowConfDoc.reason, 'doc-low-confidence-merge');

    // queryClassifier honors DOC_ANSWER_MERGE=auto for complex DOCUMENT/HYBRID
    assert.equal(
      answerStrategy({ category: C.DOCUMENT, complexity: 'complex' }),
      'merge',
    );
    assert.equal(
      answerStrategy({ category: C.DOCUMENT, complexity: 'simple' }),
      'single',
    );

    // DOC_ANSWER_MERGE=off disables document merge
    process.env.DOC_ANSWER_MERGE = 'off';
    const disabledDoc = decideVerificationMode({
      intent: CANONICAL_INTENTS.DOCUMENT_QA,
      complexity: COMPLEXITY_LEVELS.VERY_COMPLEX,
      hasDocuments: true,
    });
    assert.equal(disabledDoc.useAnswerMerger, false);
  } finally {
    if (prevDocMerge === undefined) delete process.env.DOC_ANSWER_MERGE;
    else process.env.DOC_ANSWER_MERGE = prevDocMerge;
  }
});

test('B: Document Intelligence explainDocument & explainComparison combine extractChat + primary chat with fallback', async () => {
  const prev = process.env.DOCINTEL_MULTI_MODEL;
  try {
    // 1. Multi-part document Map→Reduce uses extractChat for parts and chat for synthesis
    process.env.DOCINTEL_MULTI_MODEL = 'auto';
    const longBody = Array.from(
      { length: 12 },
      (_, i) => `Section ${i + 1}: ` + 'Important contract milestone figure 4200 INR. '.repeat(60),
    ).join('\n\n');
    const longDoc = { name: 'contract.txt', text: longBody };
    let extractCalls = 0;
    let primaryCalls = 0;
    let emitted = '';
    await explainDocument({
      doc: longDoc,
      mode: 'summarize',
      request: 'Summarize this contract',
      extractChat: async () => {
        extractCalls++;
        return '- Milestone figure: 4200 INR';
      },
      chat: async (msgs, opts) => {
        primaryCalls++;
        const out = '## Summary\n\n- **Milestone:** 4200 INR.';
        opts?.onToken?.(out);
        return out;
      },
      emit: (t) => {
        emitted += t;
      },
    });
    assert.ok(extractCalls >= 2, `expected multi-part extractChat calls, got ${extractCalls}`);
    assert.equal(primaryCalls, 1, 'expected single final synthesis call on primary chat');
    assert.match(emitted, /4200 INR/);

    // 2. Comparison explanation uses extractChat brief + primary synthesis, and survives extractChat failure
    let cmpExtractCalls = 0;
    let cmpUserPrompt = '';
    const cmpOut = await explainComparison({
      comparisonMarkdown: 'Added clause 4: fee increased from 100 to 150.',
      extractChat: async () => {
        cmpExtractCalls++;
        return '- Fee increased from 100 to 150 in clause 4.';
      },
      chat: async (msgs, opts) => {
        cmpUserPrompt = msgs[1].content;
        const txt = '- **Fee change:** Increased from 100 to 150.';
        opts?.onToken?.(txt);
        return txt;
      },
      emit: () => {},
    });
    assert.equal(cmpExtractCalls, 1);
    assert.match(cmpUserPrompt, /<second_opinion>/);
    assert.match(cmpOut, /150/);

    // 3. Graceful fallback when extractChat throws
    let fallbackOut = '';
    await explainComparison({
      comparisonMarkdown: 'Removed section 2.',
      extractChat: async () => {
        throw new Error('secondary model busy');
      },
      chat: async (msgs, opts) => {
        assert.doesNotMatch(msgs[1].content, /<second_opinion>/);
        const txt = '- **Removed:** Section 2.';
        opts?.onToken?.(txt);
        return txt;
      },
      emit: (t) => {
        fallbackOut += t;
      },
    });
    assert.match(fallbackOut, /Section 2/);
  } finally {
    if (prev === undefined) delete process.env.DOCINTEL_MULTI_MODEL;
    else process.env.DOCINTEL_MULTI_MODEL = prev;
  }
});

test('C: ModelRoutingPolicy routes DOCUMENT_QA to OPT_MODEL_DOCUMENT (gemma4:e4b)', () => {
  const prevDocModel = process.env.OPT_MODEL_DOCUMENT;
  try {
    process.env.OPT_MODEL_DOCUMENT = 'gemma4:e4b';
    const installed = [
      { id: 'qwen3:8b', family: 'qwen3', size: 5.2e9, capabilities: ['completion', 'tools', 'thinking'] },
      { id: 'qwen3.5:9b', family: 'qwen35', size: 6.6e9, capabilities: ['completion', 'tools', 'vision', 'thinking'] },
      { id: 'gemma4:e4b', family: 'gemma4', size: 6.6e9, capabilities: ['completion', 'tools', 'vision', 'thinking'] },
      { id: 'deepseek-r1:8b', family: 'qwen3', size: 5.2e9, capabilities: ['completion', 'thinking'] },
      { id: 'qwen2.5-coder:14b', family: 'qwen2', size: 9.0e9, capabilities: ['completion', 'tools'] },
    ];
    const docPick = selectDynamicModelForTask({
      models: installed,
      intent: CANONICAL_INTENTS.DOCUMENT_QA,
      complexity: COMPLEXITY_LEVELS.NORMAL,
    });
    assert.equal(docPick?.model, 'gemma4:e4b');
    assert.equal(docPick?.tier, 'document');

    const simplePick = selectDynamicModelForTask({
      models: installed,
      intent: CANONICAL_INTENTS.GENERAL_QA,
      complexity: COMPLEXITY_LEVELS.SIMPLE,
    });
    assert.equal(simplePick?.model, 'qwen3:8b');
  } finally {
    if (prevDocModel === undefined) delete process.env.OPT_MODEL_DOCUMENT;
    else process.env.OPT_MODEL_DOCUMENT = prevDocModel;
  }
});

test('C: OPT_MIN_CTX=8192 keeps standard 8K context and formatTokenLimitNotice returns professional messages', () => {
  const prevMinCtx = process.env.OPT_MIN_CTX;
  try {
    process.env.OPT_MIN_CTX = '8192';
    const simple = calculateTokenBudget({
      intent: CANONICAL_INTENTS.GENERAL_QA,
      complexity: COMPLEXITY_LEVELS.SIMPLE,
      hardwareMaxCtx: 8192,
      userMaxCtx: 8192,
    });
    assert.equal(simple.numCtx, 8192, 'real-time simple chat must stay at standard 8K context');

    const outputLimitMsg = formatTokenLimitNotice({
      doneReason: 'length',
      totalTokens: 1500,
      contextLimit: 8192,
      outputTokens: 768,
      maxOutputTokens: 768,
    });
    assert.match(outputLimitMsg, /token limit/i);
    assert.match(outputLimitMsg, /continue/i);

    const ctxLimitMsg = formatTokenLimitNotice({
      doneReason: 'stop',
      totalTokens: 7900,
      contextLimit: 8192,
      outputTokens: 200,
      maxOutputTokens: 896,
    });
    assert.match(ctxLimitMsg, /8K token capacity/i);

    const normalMsg = formatTokenLimitNotice({
      doneReason: 'stop',
      totalTokens: 1200,
      contextLimit: 8192,
      outputTokens: 200,
      maxOutputTokens: 896,
    });
    assert.equal(normalMsg, '');
  } finally {
    if (prevMinCtx === undefined) delete process.env.OPT_MIN_CTX;
    else process.env.OPT_MIN_CTX = prevMinCtx;
  }
});

test('C: OPT_MIN_OUTPUT_TOKENS prevents early guide cutoff and "all things give one pdf" routes to PDF export', () => {
  const prevMinOut = process.env.OPT_MIN_OUTPUT_TOKENS;
  try {
    process.env.OPT_MIN_OUTPUT_TOKENS = '1024';
    const guide = calculateTokenBudget({
      intent: CANONICAL_INTENTS.GENERAL_QA,
      complexity: COMPLEXITY_LEVELS.SIMPLE,
      hardwareMaxCtx: 8192,
      userMaxCtx: 8192,
    });
    assert.equal(guide.maxOutputTokens, 1024);

    const greeting = calculateTokenBudget({
      intent: CANONICAL_INTENTS.CONVERSATION,
      complexity: COMPLEXITY_LEVELS.SIMPLE,
      hardwareMaxCtx: 8192,
      userMaxCtx: 8192,
    });
    assert.equal(greeting.maxOutputTokens, 256, 'greetings remain compact');

    const exp = routeAnswerExport('all things give one pdf');
    assert.equal(exp?.action, 'export');
    assert.equal(exp?.output, 'pdf');
    assert.equal(exp?.referential, true);

    const gen = routeGenerateWithoutDocuments('give one pdf about Docker');
    assert.equal(gen?.action, 'generate');
    assert.equal(gen?.output, 'pdf');
  } finally {
    if (prevMinOut === undefined) delete process.env.OPT_MIN_OUTPUT_TOKENS;
    else process.env.OPT_MIN_OUTPUT_TOKENS = prevMinOut;
  }
});
