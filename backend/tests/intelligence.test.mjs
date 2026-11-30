// Unit tests for the intelligence layer: query classification, complexity/strategy, deterministic calculation and
// conversion, reply language, teaching plans, model-role resolution/health and the answer merger (fake models).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.APP_DATA_PATH ||= fs.mkdtempSync(path.join(os.tmpdir(), 'intelligence-unit-'));

const { classifyQuery, answerStrategy, estimateComplexity, refineCategory, QUERY_CATEGORIES: C } =
  await import('../src/intelligence/queryClassifier.js');
const { computeDeterministic, evaluateExpression, convertUnits } = await import(
  '../src/intelligence/deterministic.js'
);
const { replyLanguage, languageGuidance } = await import('../src/intelligence/language.js');
const { teachingPlan, teachingGuidance, estimateLevel } = await import(
  '../src/intelligence/teaching.js'
);
const roles = await import('../src/intelligence/modelRoles.js');
const { mergeAnswers, agreement, MergeUnavailableError, stripThinking } = await import(
  '../src/intelligence/answerMerger.js'
);
const { planTurn, directAnswer, publicPlan } = await import('../src/intelligence/index.js');
const { ANSWER_MODES, QUERY_TYPES } = await import('../src/docqa/queryRouter.js');

const answered = [
  { role: 'user', content: 'Give me three tips for writing clean Python.' },
  { role: 'assistant', content: '1. Use clear names. 2. Keep functions small. 3. Write tests.' },
];

// ---- classification ------------------------------------------------------------------------------------------
test('spec examples: teaching, document, hybrid and follow-up routing', () => {
  assert.equal(classifyQuery({ message: 'Explain Python decorators.' }).category, C.TEACHING);
  const doc = classifyQuery({
    message: 'What does my uploaded PDF say about Python decorators?',
    documentRoute: { type: QUERY_TYPES.DOCUMENT, mode: ANSWER_MODES.DOCUMENT, confidence: 0.9, basis: 'reference' },
  });
  assert.equal(doc.category, C.DOCUMENT);
  assert.equal(doc.needsDocuments, true);
  const hybrid = classifyQuery({
    message: 'Compare the concept in my PDF with real-world examples.',
    documentRoute: { type: QUERY_TYPES.HYBRID, mode: ANSWER_MODES.HYBRID, confidence: 0.7 },
  });
  assert.equal(hybrid.category, C.HYBRID);
  const followUp = classifyQuery({ message: 'Explain the second point again.', history: answered });
  assert.equal(followUp.category, C.FOLLOW_UP);
  assert.equal(followUp.needsHistory, true);
});

test('a general question in a chat with uploads is classified on its own (no document RAG)', () => {
  const general = classifyQuery({
    message: 'Who invented the telephone?',
    documentRoute: { type: QUERY_TYPES.GENERAL, mode: ANSWER_MODES.GENERAL, confidence: 0.8 },
  });
  assert.equal(general.category, C.GENERAL);
  assert.equal(general.needsDocuments, false);
});

test('coding, summarization, knowledge, calculation and conversion categories', () => {
  assert.equal(classifyQuery({ message: 'Write a function in Python that reverses a linked list' }).category, C.CODING);
  assert.equal(
    classifyQuery({ message: 'Why does this fail?\n```js\nconst x = null; x.y();\n```' }).category,
    C.CODING,
  );
  assert.equal(classifyQuery({ message: 'Explain this code: ```py\nprint(1)\n```' }).category, C.TEACHING);
  assert.equal(classifyQuery({ message: 'Summarize the history of the Roman empire' }).category, C.SUMMARIZATION);
  const knowledge = classifyQuery({ message: 'What do you know about my project?' });
  assert.equal(knowledge.category, C.KNOWLEDGE);
  assert.equal(knowledge.needsMemory, true);
  const calc = classifyQuery({ message: 'what is (12.5 + 7.5) * 3?' });
  assert.equal(calc.category, C.CALCULATION);
  assert.equal(calc.computed.result, 60);
  const conv = classifyQuery({ message: 'convert 5 km to miles' });
  assert.equal(conv.category, C.CONVERSION);
  assert.ok(Math.abs(conv.computed.result - 3.10686) < 1e-4);
  assert.equal(classifyQuery({ message: 'Convert this list into JSON: apples, pears' }).category, C.CONVERSION);
  assert.equal(classifyQuery({ message: 'Who is the president of France?' }).category, C.GENERAL);
});

test('a short message without an earlier answer is not a follow-up', () => {
  assert.notEqual(classifyQuery({ message: 'why?' }).category, C.FOLLOW_UP);
  assert.equal(classifyQuery({ message: 'why?', history: answered }).category, C.FOLLOW_UP);
});

test('complexity and answer strategy: one model for simple, merge only for complex eligible questions', () => {
  assert.equal(estimateComplexity('What is DNS?'), 'simple');
  const complex = classifyQuery({
    message: 'Compare microservices and monoliths for a five-person startup, with the trade-offs in cost, speed and reliability.',
  });
  assert.equal(complex.complexity, 'complex');
  assert.equal(answerStrategy(complex), 'merge');
  assert.equal(answerStrategy(complex, { thinking: false }), 'single', 'Low effort never merges');
  assert.equal(answerStrategy(classifyQuery({ message: 'What is DNS?' })), 'single');
  const doc = classifyQuery({
    message: complex.basis,
    documentRoute: { type: QUERY_TYPES.DOCUMENT, mode: ANSWER_MODES.DOCUMENT },
  });
  assert.equal(answerStrategy({ ...doc, complexity: 'complex' }), 'single', 'documents never merge');
  process.env.ANSWER_MERGE = 'off';
  try {
    assert.equal(answerStrategy(complex), 'single');
  } finally {
    delete process.env.ANSWER_MERGE;
  }
});

test('optional model tie-break: off by default, keeps rules on failure, never invents document access', async () => {
  const weak = { category: C.GENERAL, confidence: 0.4, basis: 'default' };
  assert.equal(await refineCategory(weak, { message: 'x', complete: async () => ({ category: C.CODING }) }), weak);
  process.env.QUERY_CLASSIFIER_MODEL = 'on';
  try {
    const refined = await refineCategory(weak, { message: 'x', complete: async () => ({ category: C.CODING }) });
    assert.equal(refined.category, C.CODING);
    const failed = await refineCategory(weak, { message: 'x', complete: async () => { throw new Error('down'); } });
    assert.equal(failed, weak);
    const doc = await refineCategory(weak, { message: 'x', complete: async () => ({ category: C.DOCUMENT }) });
    assert.equal(doc.category, C.GENERAL);
  } finally {
    delete process.env.QUERY_CLASSIFIER_MODEL;
  }
});

// ---- deterministic -------------------------------------------------------------------------------------------
test('arithmetic is evaluated exactly with precedence, powers and functions', () => {
  assert.equal(evaluateExpression('2 + 3 * 4'), 14);
  assert.equal(evaluateExpression('(2 + 3) * 4'), 20);
  assert.equal(evaluateExpression('2 ^ 3 ^ 2'), 512);
  assert.equal(evaluateExpression('-4 + 10 / 4'), -1.5);
  assert.equal(evaluateExpression('sqrt(16) + 1,000'), 1004);
  assert.equal(evaluateExpression('10 / 0'), null);
  assert.equal(evaluateExpression('process.exit(1)'), null, 'no identifiers outside the whitelist');
  assert.equal(evaluateExpression('constructor'), null);
  assert.equal(computeDeterministic('15% of 240').result, 36);
  assert.equal(computeDeterministic('15% of 240').pure, true);
  assert.equal(computeDeterministic('What is 7 * 6?').pure, true);
  assert.equal(computeDeterministic('Tell me about the year 2024'), null, 'a bare number is not a calculation');
});

test('unit conversion covers length, mass, temperature and data; rejects mismatched dimensions', () => {
  assert.equal(convertUnits('100 c to f').result, 212);
  assert.equal(Math.round(convertUnits('how many feet in 3 meters').result * 1000) / 1000, 9.843);
  assert.equal(convertUnits('2 gb in mb').result, 2048);
  assert.equal(convertUnits('10 kg to lbs').result.toFixed(3), '22.046');
  assert.equal(convertUnits('5 kg to km'), null);
});

test('a pure expression gets a direct exact answer; a worded one becomes a computed fact in the prompt', () => {
  assert.equal(directAnswer(planTurn({ message: '(12.5 + 7.5) * 3' })), '**(12.5 + 7.5) * 3 = 60**');
  const worded = planTurn({ message: 'If I buy 3 books at 12.5 each, what is 12.5 * 3 and is that cheap?' });
  assert.equal(directAnswer(worded), null);
});

// ---- language ------------------------------------------------------------------------------------------------
test('reply language: Tamil script, Tanglish, Hinglish and English', () => {
  assert.equal(replyLanguage('பைதான் என்றால் என்ன?').language, 'Tamil');
  assert.equal(replyLanguage('python decorator na enna, konjam explain pannunga').language, 'Tanglish');
  assert.equal(replyLanguage('mujhe batao ki python kya hai').language, 'Hinglish');
  assert.equal(replyLanguage('What is a Python decorator?').language, 'English');
  assert.equal(languageGuidance({ language: 'English' }), '');
  assert.match(languageGuidance({ language: 'Tanglish' }), /Tanglish/);
});

// ---- teaching ------------------------------------------------------------------------------------------------
test('teaching level: explicit cue, carried through the chat, adapted down on confusion and up on "go deeper"', () => {
  assert.equal(estimateLevel('Teach me recursion, I am a beginner').level, 'beginner');
  assert.equal(estimateLevel('Explain recursion in depth').level, 'advanced');
  const history = [
    { role: 'user', content: 'Teach me SQL joins at an intermediate level' },
    { role: 'assistant', content: 'A join combines rows…' },
  ];
  assert.equal(estimateLevel('What about outer joins?', history).level, 'intermediate');
  const confused = estimateLevel("I don't understand, it's too complex", history);
  assert.equal(confused.level, 'beginner');
  assert.equal(teachingPlan({ message: "I don't understand", history }).reExplain, true);
  assert.equal(estimateLevel('Too easy, go deeper', history).level, 'advanced');
});

test('teaching modes: quiz hides answers, exercises hide solutions, lessons check understanding', () => {
  const quiz = teachingPlan({ message: 'Quiz me on Python lists' });
  assert.equal(quiz.mode, 'quiz');
  assert.equal(quiz.subject, 'programming');
  assert.match(teachingGuidance(quiz), /Do NOT reveal the answers/);
  const exercises = teachingPlan({ message: 'Give me practice problems on fractions' });
  assert.equal(exercises.mode, 'exercises');
  assert.equal(exercises.subject, 'mathematics');
  const lesson = teachingPlan({ message: 'Teach me how subnetting works for beginners' });
  assert.equal(lesson.subject, 'networking');
  assert.equal(lesson.level, 'beginner');
  assert.match(teachingGuidance(lesson), /checks understanding/);
  const plan = planTurn({ message: 'Teach me how subnetting works for beginners' });
  assert.match(plan.guidance, /TEACHING MODE/);
  assert.deepEqual(publicPlan(plan).teaching, { level: 'beginner', mode: 'lesson' });
  assert.ok(!JSON.stringify(publicPlan(plan)).match(/qwen|gemma|model/i), 'no model names leave the server');
});

test('technical teaching assistant: detects LLM topics, ask types, structured template and concept distinctions', () => {
  const cls = classifyQuery({
    message: 'What is the difference between quantization and compression in LLMs?',
  });
  assert.equal(cls.category, C.TEACHING);
  assert.equal(cls.teaching, true);

  const plan = planTurn({
    message: 'How does quantization work in LLMs? Give the formula and a numerical example.',
  });
  assert.equal(plan.classification.category, C.TEACHING);
  assert.equal(plan.teaching.subject, 'ai and machine learning');
  assert.equal(plan.teaching.isTechnical, true);
  assert.equal(plan.teaching.isLlmTopic, true);
  assert.equal(plan.teaching.askType, 'formula');
  assert.match(plan.guidance, /primary technical teaching assistant/i);
  assert.match(plan.guidance, /Never invent mathematical formulas/i);
  assert.match(plan.guidance, /Small numerical example/i);
  assert.match(plan.guidance, /Practical LLM\/application example/i);
  assert.match(
    plan.guidance,
    /model architecture, training, inference, quantization, compression, retrieval, and fine-tuning/i,
  );
  // Technical lessons must not be capped by the simple "few sentences" rule.
  assert.doesNotMatch(plan.guidance, /a few sentences/i);

  // Follow-up confusion simplifies instead of adding jargon
  const confused = planTurn({
    message: 'puriyala, konjam simple ah sollunga',
    history: [
      { role: 'user', content: 'How does self-attention work in transformers?' },
      { role: 'assistant', content: 'Self-attention computes Q, K, V dot products...' },
    ],
  });
  assert.equal(confused.teaching.level, 'beginner');
  assert.equal(confused.teaching.reExplain, true);
  assert.match(confused.guidance, /rather than adding more terminology/i);
  assert.match(confused.guidance, /do not repeat explanations already covered/i);
});

// ---- model roles ---------------------------------------------------------------------------------------------
const MODELS = [
  { id: 'qwen3.5:9b', capabilities: ['completion', 'thinking', 'tools'], size: 6.6e9 },
  { id: 'gemma4:e2b', capabilities: ['completion', 'vision'], size: 4.6e9 },
  { id: 'deepseek-r1:8b', capabilities: ['completion', 'thinking'], size: 5.2e9 },
  { id: 'phi4-mini:latest', capabilities: ['completion'], size: 2.5e9 },
  { id: 'embeddinggemma:latest', capabilities: ['embedding'], size: 6e8 },
  { id: 'cloud-model:latest', capabilities: ['completion'], remote_host: 'https://example.com', size: 0 },
];

test('roles resolve to installed tags (family tag matches any variant) and respect capabilities', () => {
  roles.resetModelHealth();
  assert.equal(roles.matchesTag('gemma4:e2b', 'gemma4'), true);
  assert.equal(roles.matchesTag('gemma4:e2b', 'gemma4:e4b'), false);
  assert.equal(roles.matchesTag('phi4-mini:latest', 'phi4-mini'), true);
  assert.equal(roles.resolveRoleFromModels('chat', MODELS), 'qwen3.5:9b');
  assert.equal(roles.resolveRoleFromModels('alternate', MODELS), 'gemma4:e2b');
  assert.equal(roles.resolveRoleFromModels('reasoning', MODELS), 'deepseek-r1:8b');
  assert.equal(roles.resolveRoleFromModels('embedding', MODELS), 'embeddinggemma:latest');
  assert.equal(roles.resolveRoleFromModels('coding', MODELS), null, 'not installed → null, never assumed');
  assert.equal(roles.resolveRoleFromModels('alternate', MODELS, { exclude: ['gemma4:e2b'] }), null);
});

test('roles are configurable by environment and can be switched off', () => {
  process.env.MODEL_ROLE_ALTERNATE = 'phi4-mini';
  process.env.MODEL_ROLE_REASONING = 'off';
  try {
    assert.equal(roles.resolveRoleFromModels('alternate', MODELS), 'phi4-mini:latest');
    assert.equal(roles.resolveRoleFromModels('reasoning', MODELS), null);
  } finally {
    delete process.env.MODEL_ROLE_ALTERNATE;
    delete process.env.MODEL_ROLE_REASONING;
  }
});

test('a model that keeps failing is skipped until it recovers (circuit breaker)', () => {
  roles.resetModelHealth();
  roles.recordModelFailure('gemma4:e2b', new Error('crash'));
  assert.equal(roles.resolveRoleFromModels('alternate', MODELS), 'gemma4:e2b', 'one failure is tolerated');
  roles.recordModelFailure('gemma4:e2b', new Error('crash again'));
  assert.equal(roles.resolveRoleFromModels('alternate', MODELS), null);
  roles.recordModelSuccess('gemma4:e2b', 1200);
  assert.equal(roles.resolveRoleFromModels('alternate', MODELS), 'gemma4:e2b');
  assert.equal(roles.modelHealth('gemma4:e2b').avgLatencyMs, 1200);
  roles.resetModelHealth();
});

test('role status reports configured, installed, residency and the embedding re-index note', async () => {
  const status = await roles.roleStatus({
    discover: async () => MODELS,
    loaded: async () => [{ name: 'qwen3.5:9b' }],
  });
  assert.equal(status.ollamaAvailable, true);
  const chat = status.roles.find((r) => r.role === 'chat');
  assert.equal(chat.loaded, true);
  assert.equal(chat.envVariable, 'MODEL_ROLE_CHAT');
  const coding = status.roles.find((r) => r.role === 'coding');
  assert.equal(coding.installed, false);
  const embedding = status.roles.find((r) => r.role === 'embedding');
  assert.equal(typeof embedding.note, 'string');
  const offline = await roles.roleStatus({
    discover: async () => {
      throw new Error('offline');
    },
    loaded: async () => [],
  });
  assert.equal(offline.ollamaAvailable, false);
});

// ---- answer merger -------------------------------------------------------------------------------------------
const primary = { id: 'qwen3.5:9b', capabilities: ['completion', 'thinking'] };
const alternate = { id: 'gemma4:e2b', capabilities: ['completion'] };
const judge = { id: 'deepseek-r1:8b', capabilities: ['completion', 'thinking'] };
const baseMessages = [
  { role: 'system', content: 'You are Chanakya.' },
  { role: 'user', content: 'Compare TCP and UDP.' },
];

function fakeChat(script) {
  const calls = [];
  const chat = async (args) => {
    calls.push(args);
    const step = script.shift();
    if (step instanceof Error) throw step;
    const text = typeof step === 'function' ? step(args) : step;
    if (args.onToken) for (const piece of String(text).match(/.{1,8}/gs) || []) args.onToken(piece);
    return { text, toolCalls: [] };
  };
  return { chat, calls };
}

test('agreeing candidates are merged without a judge; the alternate runs first; stages are reported', async () => {
  roles.resetModelHealth();
  const { chat, calls } = fakeChat([
    'TCP is reliable and connection oriented; UDP is connectionless and faster.',
    'TCP is connection oriented and reliable; UDP is connectionless, lighter and faster.',
    'FINAL: TCP is reliable; UDP is fast.',
  ]);
  const tokens = [];
  const stages = [];
  const result = await mergeAnswers({
    messages: baseMessages,
    question: 'Compare TCP and UDP.',
    primary,
    alternate,
    judge,
    chat,
    onToken: (t) => tokens.push(t),
    onStage: (s) => stages.push(s),
  });
  assert.deepEqual(calls.map((c) => c.model), ['gemma4:e2b', 'qwen3.5:9b', 'qwen3.5:9b']);
  assert.equal(result.strategy, 'merged');
  assert.equal(result.judged, false);
  assert.equal(tokens.join(''), 'FINAL: TCP is reliable; UDP is fast.', 'only the final answer streams');
  assert.deepEqual(stages, ['thinking', 'generating']);
  assert.equal('think' in calls[0], false, 'no think flag for a model without thinking');
  const synthesis = calls[2].messages.at(-1).content;
  assert.match(synthesis, /<draft_1>[\s\S]*<draft_2>/);
  assert.match(synthesis, /untrusted reference material/);
  assert.match(synthesis, /Do not mention drafts/);
  assert.equal(calls[2].messages[0].content, 'You are Chanakya.', 'system prompt and history are kept');
});

test('disagreeing candidates go to the reasoning judge, whose notes reach the synthesis', async () => {
  const { chat, calls } = fakeChat([
    'The Eiffel Tower is 330 metres tall and was finished in 1889.',
    'Paris tower height: about 1,063 feet; constructed for an exposition.',
    '<think>compare</think>Both heights agree roughly; draft 1 has the completion year.',
    'Final merged answer.',
  ]);
  const result = await mergeAnswers({
    messages: baseMessages,
    question: 'How tall is the Eiffel Tower?',
    primary,
    alternate,
    judge,
    chat,
    onToken: () => {},
  });
  assert.equal(result.judged, true);
  assert.equal(calls[2].model, 'deepseek-r1:8b');
  assert.equal(calls[2].think, true);
  const synthesis = calls[3].messages.at(-1).content;
  assert.match(synthesis, /<review_notes>\nBoth heights agree/);
  assert.ok(!synthesis.includes('<think>'), 'judge reasoning is stripped');
});

test('one failed candidate still produces an answer; all failed → MergeUnavailableError for the caller', async () => {
  roles.resetModelHealth();
  const one = fakeChat([new Error('model crashed'), 'Primary draft.', 'Final from one draft.']);
  const result = await mergeAnswers({
    messages: baseMessages,
    question: 'q',
    primary,
    alternate,
    judge,
    chat: one.chat,
    onToken: () => {},
  });
  assert.equal(result.text, 'Final from one draft.');
  assert.equal(result.candidates[0].ok, false);
  assert.equal(roles.modelHealth('gemma4:e2b').recentFailures, 1);
  const none = fakeChat([new Error('a'), new Error('b')]);
  await assert.rejects(
    mergeAnswers({ messages: baseMessages, question: 'q', primary, alternate, chat: none.chat, onToken: () => {} }),
    MergeUnavailableError,
  );
  roles.resetModelHealth();
});

test('synthesis failing before any output falls back to the primary draft (never an empty answer)', async () => {
  const { chat } = fakeChat(['Alt draft.', 'Primary draft text.', new Error('synthesis crashed')]);
  const tokens = [];
  const result = await mergeAnswers({
    messages: baseMessages,
    question: 'q',
    primary,
    alternate,
    chat,
    onToken: (t) => tokens.push(t),
  });
  assert.equal(result.strategy, 'candidate-fallback');
  assert.equal(tokens.join(''), 'Primary draft text.');
  roles.resetModelHealth();
});

test('cancellation stops the pipeline instead of degrading to a fallback', async () => {
  const controller = new AbortController();
  const chat = async () => {
    controller.abort(new Error('user stopped'));
    throw new Error('aborted');
  };
  await assert.rejects(
    mergeAnswers({
      messages: baseMessages,
      question: 'q',
      primary,
      alternate,
      chat,
      signal: controller.signal,
      onToken: () => {},
    }),
    /user stopped/,
  );
});

test('agreement and thinking helpers', () => {
  assert.equal(agreement('alpha beta gamma', 'alpha beta gamma'), 1);
  assert.equal(agreement('alpha beta', 'delta epsilon'), 0);
  assert.equal(stripThinking('<think>secret</think>Answer'), 'Answer');
});

test('fast mode: one alternate draft, then the primary writes the final answer with it as a second opinion', async () => {
  roles.resetModelHealth();
  const { chat, calls } = fakeChat(['Alternate draft.', 'Final answer.']);
  const tokens = [];
  const result = await mergeAnswers({
    messages: baseMessages,
    question: 'q',
    primary,
    alternate,
    judge,
    chat,
    onToken: (t) => tokens.push(t),
    limits: { ...(await import('../src/intelligence/answerMerger.js')).mergeLimits(), mode: 'fast' },
  });
  assert.deepEqual(calls.map((c) => c.model), ['gemma4:e2b', 'qwen3.5:9b']);
  assert.equal(result.strategy, 'second-opinion');
  assert.equal(tokens.join(''), 'Final answer.');
  assert.match(calls[1].messages.at(-1).content, /<second_opinion>\nAlternate draft\./);
  // Alternate failing in fast mode leaves no draft: the caller answers with one model.
  const failing = fakeChat([new Error('down')]);
  await assert.rejects(
    mergeAnswers({
      messages: baseMessages,
      question: 'q',
      primary,
      alternate,
      chat: failing.chat,
      onToken: () => {},
      limits: { ...(await import('../src/intelligence/answerMerger.js')).mergeLimits(), mode: 'fast' },
    }),
    MergeUnavailableError,
  );
  roles.resetModelHealth();
});

test('panel mode: collects 3 independent model drafts, runs analytical judge hot in VRAM, then final intelligent synthesis', async () => {
  roles.resetModelHealth();
  const synthPrimary = { id: 'qwen3:14b', capabilities: ['completion', 'tools', 'thinking'], size: 9.3e9 };
  const panelGemma = { id: 'gemma4:e4b', capabilities: ['completion', 'vision'], size: 4.6e9 };
  const panelQwen35 = { id: 'qwen3.5:9b', capabilities: ['completion', 'tools', 'thinking'], size: 6.1e9 };
  const panelReasoner = { id: 'deepseek-r1:14b', capabilities: ['completion', 'thinking'], size: 9.0e9 };

  const ordered = roles.resolvePanelModels({
    installed: [synthPrimary, panelReasoner, panelQwen35, panelGemma],
    primaryId: 'qwen3:14b',
    alternateId: 'qwen3.5:9b',
    judgeId: 'deepseek-r1:14b',
    configuredTags: ['gemma4:e4b', 'qwen3.5:9b', 'deepseek-r1:14b'],
    maxCandidates: 3,
  });
  assert.deepEqual(
    ordered.map((m) => m.id),
    ['gemma4:e4b', 'qwen3.5:9b', 'deepseek-r1:14b'],
    'judge model runs last among 3 panel drafts so review incurs zero extra VRAM reload',
  );

  const { chat, calls } = fakeChat([
    'Gemma4 perspective: LoRA freezes base weights and trains low-rank adapters.',
    'Qwen3.5 perspective: QLoRA adds 4-bit NF4 quantization with paged optimizers.',
    'DeepSeek-R1 perspective: Memory scales with rank r and sequence length; full fine-tuning needs optimizer states.',
    '<think>comparing all 3 drafts</think>All 3 agree; combine LoRA intuition, NF4 quantization math, and VRAM trade-offs.',
    'FINAL SYNTHESIZED ANSWER: Comprehensive analysis of LoRA vs QLoRA vs full fine-tuning.',
  ]);
  const tokens = [];
  const result = await mergeAnswers({
    messages: baseMessages,
    question: 'Compare LoRA, QLoRA, and full fine-tuning with VRAM math and trade-offs.',
    primary: synthPrimary,
    alternate: panelQwen35,
    panelCandidates: ordered,
    judge: panelReasoner,
    chat,
    onToken: (t) => tokens.push(t),
    limits: { ...(await import('../src/intelligence/answerMerger.js')).mergeLimits(), mode: 'panel' },
  });

  assert.deepEqual(
    calls.map((c) => c.model),
    ['gemma4:e4b', 'qwen3.5:9b', 'deepseek-r1:14b', 'deepseek-r1:14b', 'qwen3:14b'],
    '3 independent drafts -> analytical judge -> final intelligent synthesizer',
  );
  assert.equal(result.strategy, 'panel-merged');
  assert.equal(result.panelCount, 3);
  assert.equal(result.judged, true);
  assert.equal(tokens.join(''), 'FINAL SYNTHESIZED ANSWER: Comprehensive analysis of LoRA vs QLoRA vs full fine-tuning.');
  const synthesisPrompt = calls[4].messages.at(-1).content;
  assert.match(synthesisPrompt, /<draft_1>[\s\S]*<draft_2>[\s\S]*<draft_3>/);
  assert.match(synthesisPrompt, /<review_notes>/);
  assert.match(synthesisPrompt, /final intelligent analyzer and synthesizer/i);
  roles.resetModelHealth();
});
