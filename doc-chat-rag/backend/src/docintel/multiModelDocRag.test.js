/**
 * Unit tests for doc-chat-rag A (Chat Multi-Model Combine), B (Document Intelligence & Grounded Doc-RAG Multi-Model),
 * and C (Model Tier Routing, Token Budgets, Context Compression & Rolling Summarizer).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.APP_DATA_PATH ||= fs.mkdtempSync(path.join(os.tmpdir(), 'doc-chat-rag-multimodel-'));

const { mergeAnswers, synthesisMessages } = await import('../intelligence/answerMerger.js');
const { answerStrategy, QUERY_CATEGORIES: C } = await import('../intelligence/queryClassifier.js');
const { decideVerificationMode, VERIFICATION_MODES } = await import(
  '../optimization/AdaptiveVerification.js'
);
const { selectDynamicModelForTask } = await import('../optimization/ModelRoutingPolicy.js');
const { COMPLEXITY_LEVELS } = await import('../optimization/QueryComplexityEstimator.js');
const { CANONICAL_INTENTS } = await import('../optimization/IntentTaxonomy.js');
const { calculateTokenBudget, formatTokenLimitNotice } = await import(
  '../optimization/TokenBudgetManager.js'
);
const { compressRetrievedSources } = await import('../optimization/ContextCompressor.js');
const { selectRelevantContext } = await import('../optimization/ContextSelector.js');
const { explainDocument, explainComparison } = await import('./explainer.js');
const { routeAnswerExport } = await import('./agent.js');
const { routeGenerateWithoutDocuments } = await import('./router.js');

test('doc-chat-rag A+B: grounded multi-model merge preserves [Source N] and uses fast 2-model flow', async () => {
  const synth = synthesisMessages(
    [
      { role: 'system', content: '[Source 1] Annual revenue is 120 crore.' },
      { role: 'user', content: 'Summarize financial risks.' },
    ],
    'Summarize financial risks.',
    ['Revenue is 120 crore [Source 1].'],
    '',
    4000,
    { secondOpinion: true, grounded: true },
  );
  assert.match(synth[synth.length - 1].content, /STRICT DOCUMENT GROUNDING/);

  const calls = [];
  let output = '';
  const res = await mergeAnswers({
    messages: [
      { role: 'system', content: '[Source 1] SLA uptime is 99.95%.' },
      { role: 'user', content: 'Evaluate SLA risk.' },
    ],
    question: 'Evaluate SLA risk.',
    primary: { id: 'gemma4:e4b', capabilities: ['completion', 'vision'] },
    alternate: { id: 'qwen3.5:9b', capabilities: ['completion', 'thinking'] },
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
    chat: async ({ model, onToken }) => {
      calls.push(model);
      const text = `Answer by ${model}: SLA uptime is 99.95% [Source 1].`;
      onToken?.(text);
      return { text };
    },
    onToken: (t) => {
      output += t;
    },
  });
  assert.deepEqual(calls, ['qwen3.5:9b', 'gemma4:e4b']);
  assert.equal(res.grounded, true);
  assert.match(output, /99\.95% \[Source 1\]/);
});

test('doc-chat-rag B: AdaptiveVerification & docintel explainer support 2-model combine cleanly', async () => {
  const prevDocMerge = process.env.DOC_ANSWER_MERGE;
  const prevDocIntel = process.env.DOCINTEL_MULTI_MODEL;
  try {
    process.env.DOC_ANSWER_MERGE = 'auto';
    process.env.DOCINTEL_MULTI_MODEL = 'auto';

    assert.equal(
      decideVerificationMode({
        intent: CANONICAL_INTENTS.DOCUMENT_QA,
        complexity: COMPLEXITY_LEVELS.SIMPLE,
        hasDocuments: true,
      }).useAnswerMerger,
      false,
    );
    assert.equal(
      decideVerificationMode({
        intent: CANONICAL_INTENTS.DOCUMENT_QA,
        complexity: COMPLEXITY_LEVELS.NORMAL,
        hasDocuments: true,
      }).useAnswerMerger,
      false,
    );
    const complexDoc = decideVerificationMode({
      intent: CANONICAL_INTENTS.DOCUMENT_QA,
      complexity: COMPLEXITY_LEVELS.COMPLEX,
      hasDocuments: true,
    });
    assert.equal(complexDoc.mode, VERIFICATION_MODES.MULTI_MODEL);
    assert.equal(complexDoc.grounded, true);
    assert.equal(answerStrategy({ category: C.HYBRID, complexity: 'complex' }), 'merge');

    let extracted = 0;
    let synthesized = 0;
    await explainDocument({
      doc: {
        name: 'policy.txt',
        text: Array.from(
          { length: 12 },
          (_, i) => `Clause ${i + 1}: ` + 'Retention period is 7 years for audit logs. '.repeat(60),
        ).join('\n\n'),
      },
      mode: 'explain',
      request: 'Explain retention rules',
      extractChat: async () => {
        extracted++;
        return '- Retention period is 7 years.';
      },
      chat: async (msgs, opts) => {
        synthesized++;
        const t = 'Retention is 7 years.';
        opts?.onToken?.(t);
        return t;
      },
      emit: () => {},
    });
    assert.ok(extracted >= 2);
    assert.equal(synthesized, 1);

    let cmpExtracted = 0;
    await explainComparison({
      comparisonMarkdown: 'Clause 2 updated from 5 years to 7 years.',
      extractChat: async () => {
        cmpExtracted++;
        return '- Retention increased from 5 to 7 years.';
      },
      chat: async (msgs, opts) => {
        assert.match(msgs[1].content, /<second_opinion>/);
        opts?.onToken?.('Updated to 7 years.');
        return 'Updated to 7 years.';
      },
      emit: () => {},
    });
    assert.equal(cmpExtracted, 1);
  } finally {
    if (prevDocMerge === undefined) delete process.env.DOC_ANSWER_MERGE;
    else process.env.DOC_ANSWER_MERGE = prevDocMerge;
    if (prevDocIntel === undefined) delete process.env.DOCINTEL_MULTI_MODEL;
    else process.env.DOCINTEL_MULTI_MODEL = prevDocIntel;
  }
});

test('doc-chat-rag C: TokenBudgetManager, ContextCompressor, ContextSelector & ModelRoutingPolicy work together', () => {
  const prevDocModel = process.env.OPT_MODEL_DOCUMENT;
  try {
    process.env.OPT_MODEL_DOCUMENT = 'gemma4:e4b';
    const budget = calculateTokenBudget({
      intent: CANONICAL_INTENTS.DOCUMENT_QA,
      complexity: COMPLEXITY_LEVELS.NORMAL,
      hasDocuments: true,
      hardwareMaxCtx: 8192,
      userMaxCtx: 8192,
    });
    assert.equal(budget.modelTier, 'document');
    assert.ok(budget.numCtx <= 4096, `expected compact num_ctx <= 4096 for normal doc QA, got ${budget.numCtx}`);
    assert.equal(budget.retrievalTopK, 4);

    const longPassage =
      'Unrelated background filler sentence without metrics. '.repeat(80) +
      'Q4 revenue grew 24% to Rs 85 crore under Project EMP102. ' +
      'More unrelated background prose. '.repeat(80);
    const compressed = compressRetrievedSources(
      [{ filename: 'q4.pdf', text: longPassage }],
      'What was Q4 revenue for EMP102?',
      { maxTotalTokens: 300 },
    );
    assert.match(compressed.sources[0].text, /85 crore/);
    assert.match(compressed.sources[0].text, /EMP102/);
    assert.ok(compressed.sources[0].text.length < longPassage.length);

    const history = Array.from({ length: 12 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content:
        i === 0
          ? 'We decided to use PostgreSQL and LanceDB for our offline RAG assistant.'
          : `Turn ${i} general discussion about deployment details and testing schedules.`,
    }));
    const ctxSel = selectRelevantContext({
      query: 'What database did we choose?',
      history,
      intent: CANONICAL_INTENTS.GENERAL_QA,
      budget,
      useSummarizer: true,
    });
    assert.ok(ctxSel.selectedHistory.length < history.length);

    const installed = [
      { id: 'qwen3:8b', family: 'qwen3', size: 5.2e9, capabilities: ['completion', 'tools'] },
      { id: 'gemma4:e4b', family: 'gemma4', size: 6.6e9, capabilities: ['completion', 'vision'] },
    ];
    assert.equal(
      selectDynamicModelForTask({
        models: installed,
        intent: CANONICAL_INTENTS.DOCUMENT_QA,
        complexity: COMPLEXITY_LEVELS.NORMAL,
      })?.model,
      'gemma4:e4b',
    );
  } finally {
    if (prevDocModel === undefined) delete process.env.OPT_MODEL_DOCUMENT;
    else process.env.OPT_MODEL_DOCUMENT = prevDocModel;
  }
});

test('doc-chat-rag C: OPT_MIN_CTX=8192 keeps 8K context and formats professional token-limit notices', () => {
  const prevMinCtx = process.env.OPT_MIN_CTX;
  try {
    process.env.OPT_MIN_CTX = '8192';
    const simple = calculateTokenBudget({
      intent: CANONICAL_INTENTS.GENERAL_QA,
      complexity: COMPLEXITY_LEVELS.SIMPLE,
      hardwareMaxCtx: 8192,
      userMaxCtx: 8192,
    });
    assert.equal(simple.numCtx, 8192);
    assert.match(
      formatTokenLimitNotice({ doneReason: 'length', totalTokens: 1000, contextLimit: 8192 }),
      /continue/i,
    );
    assert.match(
      formatTokenLimitNotice({ doneReason: 'stop', totalTokens: 7900, contextLimit: 8192 }),
      /8K token capacity/i,
    );
    assert.equal(
      formatTokenLimitNotice({ doneReason: 'stop', totalTokens: 1200, contextLimit: 8192 }),
      '',
    );
  } finally {
    if (prevMinCtx === undefined) delete process.env.OPT_MIN_CTX;
    else process.env.OPT_MIN_CTX = prevMinCtx;
  }
});

test('doc-chat-rag C: OPT_MIN_OUTPUT_TOKENS prevents early cutoff and "all things give one pdf" exports to PDF', () => {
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

    const exp = routeAnswerExport('all things give one pdf');
    assert.equal(exp?.action, 'export');
    assert.equal(exp?.output, 'pdf');

    const gen = routeGenerateWithoutDocuments('give one pdf about Docker');
    assert.equal(gen?.action, 'generate');
    assert.equal(gen?.output, 'pdf');
  } finally {
    if (prevMinOut === undefined) delete process.env.OPT_MIN_OUTPUT_TOKENS;
    else process.env.OPT_MIN_OUTPUT_TOKENS = prevMinOut;
  }
});
