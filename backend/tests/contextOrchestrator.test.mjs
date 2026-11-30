// Context Orchestrator: entity extraction, hybrid classification, resolution, context building, planning and
// validation — the engine on its own (in-memory SQLite, no HTTP). The illustrative examples from the specification
// are regression cases only; most cases below use wording, entities, domains and languages that appear nowhere in the
// registry seeds or pools (see "generalisation"), so they measure the engine, not memorised sentences.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'context-unit-'));
process.env.APP_DATA_PATH = dataDir;
process.env.CONTEXT_ORCHESTRATOR = 'on';

const Database = createRequire(import.meta.url)('better-sqlite3');
const { contextRegistry, createContextRegistry } = await import('../src/context/registry/index.js');
const { normalizeMessage } = await import('../src/context/nlu/normalizer.js');
const { extractEntities } = await import('../src/context/nlu/entities.js');
const { createContextClassifier } = await import('../src/context/nlu/classifier.js');
const { buildContextDataset, splitByPattern } = await import('../src/context/nlu/dataset.js');
const { createContextOrchestrator, describeAnswer } = await import('../src/context/index.js');
const { createToolRegistry } = await import('../src/context/tools.js');
const { planTurn } = await import('../src/context/planner.js');
const { validateAnswer, validateBeforeExecution, repairedChartBlock } =
  await import('../src/context/validator.js');
const { migrateContext, rollbackContextSchema, contextSchemaStatus } =
  await import('../src/context/state/migrations.js');
const { ContextStore } = await import('../src/context/state/store.js');
const { estimateTokens } = await import('../src/lib/chunking/index.js');

const NOW = new Date('2026-11-24T10:00:00Z');
const registry = contextRegistry();
const classifier = createContextClassifier(registry);
const entitiesOf = (text) =>
  extractEntities(normalizeMessage(text, registry), registry, { now: NOW });

function freshDb() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(fs.readFileSync(new URL('../src/db/schema.sql', import.meta.url), 'utf8'));
  return db;
}
function addUser(db, id) {
  db.prepare("INSERT INTO users(id, username, passwordHash, salt) VALUES(?, ?, 'x', 'y')").run(
    id,
    id,
  );
}
function addChat(db, id, userId) {
  const now = new Date().toISOString();
  db.prepare(
    'INSERT INTO chats(id, userId, title, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?)',
  ).run(id, userId, id, now, now);
}
const chartAnswer = (type, labels, values, note = 'Figures are estimates.') =>
  `\`\`\`chart\n${JSON.stringify({ chartType: type, title: 'Benchmark', labels, series: [{ name: 'Revenue', values }] })}\n\`\`\`\n${note}`;

/** Drive a conversation through begin → build → (answer) → validate → commit, like routes/chat.js does. */
function conversation(orchestrator, userId, chatId) {
  const history = [];
  return {
    history,
    async say(message, reply = 'OK.', { chatDocuments = [] } = {}) {
      const turn = orchestrator.begin({
        userId,
        conversationId: chatId,
        message,
        history: [...history, { role: 'user', content: message }],
        chatDocuments,
      });
      assert.ok(turn, `no turn for "${message}"`);
      const built = turn.build({
        systemContent: 'You are a helpful assistant.',
        inputTokens: 3000,
      });
      let answer = turn.clarificationAnswer() || turn.directMathAnswer() || reply;
      answer = await turn.validateAnswer(answer, {});
      turn.commit({ answer });
      history.push({ role: 'user', content: message }, { role: 'assistant', content: answer });
      return { turn, built, answer, r: turn.resolution };
    },
  };
}

// ------------------------------------------------------------------------------------------- entities

test('entities: periods in several shapes and languages, never confused with arithmetic', () => {
  const cases = [
    ['2023 to 2026', 2023, 2026],
    ['between 2019 and 2021', 2019, 2021],
    ['from March 2022 till Dec 2024', 2022, 2024],
    ['FY2023-24', 2023, 2024],
    ['2023 la irundhu 2026 varai', 2023, 2026],
    ['2023 முதல் 2026 வரை', 2023, 2026],
    ['last 3 years', 2023, 2025],
    ['since 2019', 2019, 2026],
  ];
  for (const [text, start, end] of cases) {
    const e = entitiesOf(text);
    assert.equal(e.dateRange?.start?.year, start, text);
    assert.equal(e.dateRange?.end?.year, end, text);
    assert.notEqual(
      e.arithmetic?.explicit,
      true,
      `${text} must not read as an explicit calculation`,
    );
  }
  // Reversed order is kept but flagged (the validator then reorders it with a note).
  assert.equal(entitiesOf('2026 to 2023').dateRange.reversed, true);
});

test('entities: explicit calculations, including operator words, are computed exactly', () => {
  const cases = [
    ['Calculate 2023 minus 2026', -3],
    ['what is 48 times 12', 576],
    ['subtract 15 from 100', 85],
    ['the difference between 45 and 12', 33],
    ['compute (12.5 + 7) * 2', 39],
    ['1200 divided by 16', 75],
  ];
  for (const [text, value] of cases) {
    const e = entitiesOf(text);
    assert.equal(e.arithmetic?.value, value, text);
    assert.equal(e.arithmetic?.explicit, true, text);
  }
  // A bare dash between two years is not an explicit calculation.
  const dash = entitiesOf('2023-2026');
  assert.equal(dash.arithmetic.yearsOnly, true);
  assert.equal(dash.arithmetic.explicit, false);
});

test('entities: target formats vs file mentions, document references, comparison targets, typos', () => {
  assert.deepEqual(
    entitiesOf('Convert this to Word')
      .formats.filter((f) => f.target)
      .map((f) => f.value),
    ['docx'],
  );
  assert.deepEqual(
    entitiesOf('generate pdf')
      .formats.filter((f) => f.target)
      .map((f) => f.value),
    ['pdf'],
  );
  assert.equal(
    entitiesOf('What does the PDF I uploaded say about notice periods?').formats.some(
      (f) => f.target,
    ),
    false,
  );
  assert.equal(
    entitiesOf('explain in one word').formats.length,
    0,
    '"one word" is not a Word file',
  );
  const uploaded = entitiesOf('What does the PDF I uploaded say about notice periods?')
    .documents[0];
  assert.equal(uploaded.kind, 'pdf');
  assert.equal(uploaded.uploaded, true);
  assert.equal(
    entitiesOf('summarise Q3-board-minutes.docx').documents[0].name,
    'Q3-board-minutes.docx',
  );
  assert.deepEqual(entitiesOf('compare with Mphasis and hexaware').comparisonTargets, [
    'mphasis',
    'hexaware',
  ]);
  const typo = normalizeMessage('compre it agianst Persistent Systems', registry);
  assert.ok(
    typo.corrections.some((c) => c.to === 'compare'),
    JSON.stringify(typo.corrections),
  );
  assert.deepEqual(
    entitiesOf('Indian software companies').companies,
    [],
    'a demonym is not a company',
  );
  assert.deepEqual(
    entitiesOf('Is it going to rain today?').shape.objectIsReference,
    false,
    'a dummy subject is not an object pronoun',
  );
  assert.equal(entitiesOf('make it shorter').shape.objectIsReference, true);
});

// ------------------------------------------------------------------------------------------- classifier

test('classifier: specification examples (regression)', () => {
  const expected = {
    'Create a pie chart for Indian software development companies.': 'CHART_GENERATION',
    '2023 to 2026': 'DATE_RANGE',
    'Calculate 2023 minus 2026': 'MATH',
    'Explain VLSI': 'GENERAL_QA',
    'Convert this to Word using the same formatting': 'DOCUMENT_CONVERSION',
    'What is my name?': 'MEMORY_RETRIEVAL',
  };
  for (const [text, intent] of Object.entries(expected))
    assert.equal(classifier.classify(text).intent, intent, text);
});

// Never used to build the seeds, pools or rules: unseen wording, entities, domains, languages and typos.
const GENERALISATION = [
  ['plot monthly footfall at Lulu Mall Kochi as a line graph', 'CHART_GENERATION'],
  ['can u draw a donut chart showing how my salary gets spent', 'CHART_GENERATION'],
  ['visualise cricket World Cup wins per country', 'CHART_GENERATION'],
  ['what is 7.5 percent of 84000', 'MATH'],
  ['how much is 365 multiplied by 24', 'MATH'],
  ['39 kootal 3 evvalavu', 'MATH'],
  ['turn Annual_Report_FY25.pdf into an excel file', 'DOCUMENT_CONVERSION'],
  ['change this pptx to pdf pls', 'DOCUMENT_CONVERSION'],
  ['prepare a word report on groundwater depletion in Rajasthan', 'DOCUMENT_GENERATION'],
  ['make a presentation about millet farming', 'DOCUMENT_GENERATION'],
  ['according to the attached tender document what is the bid deadline', 'DOCUMENT_QUERY'],
  ['in the uploaded lease agreement who pays maintenance', 'DOCUMENT_QUERY'],
  ['do you remember where I work', 'MEMORY_RETRIEVAL'],
  ['ennoda per enna nu theriyuma', 'MEMORY_RETRIEVAL'],
  ['what did we decide last week about the vendor shortlist', 'CROSS_CHAT_RETRIEVAL'],
  ['Hexaware vs Mphasis on attrition', 'COMPARISON'],
  ['which is better for a startup, Postgres or MongoDB', 'COMPARISON'],
  ['how do you say good night in Malayalam', 'TRANSLATION'],
  ['translate the paragraph below into French', 'TRANSLATION'],
  ['write a rust function that parses ISO dates', 'CODING'],
  ['my java code throws a NullPointerException, fix it', 'CODING'],
  ['open spotify', 'WINDOWS_AUTOMATION'],
  ['turn on night light', 'WINDOWS_AUTOMATION'],
  ['why do onions make us cry', 'GENERAL_QA'],
  ['explain photosynthesis in simple terms', 'GENERAL_QA'],
  ['kubernetes na enna', 'GENERAL_QA'],
  ['totally unrelated question: how tall is Everest', 'NEW_TOPIC'],
  ['rank the top 5 Indian states by literacy rate', 'DATA_ANALYSIS'],
  ['from 2015 onwards', 'DATE_RANGE'],
  ['innum konjam detail ah sollu', 'FOLLOW_UP'],
];

test('classifier generalises to unseen wording, entities, domains, Tamil/Tanglish and typos', () => {
  const misses = [];
  for (const [text, intent] of GENERALISATION) {
    const got = classifier.classify(text).intent;
    if (got !== intent) misses.push(`${text} → ${got} (want ${intent})`);
  }
  const accuracy = 1 - misses.length / GENERALISATION.length;
  console.log(
    `[generalisation] intent accuracy ${(accuracy * 100).toFixed(1)}% on ${GENERALISATION.length} unseen messages${misses.length ? `; misses:\n  ${misses.join('\n  ')}` : ''}`,
  );
  assert.ok(accuracy >= 0.85, `accuracy ${accuracy.toFixed(3)} below 0.85:\n${misses.join('\n')}`);
});

test('classifier: TF-IDF+SVM head measured on held-out seed patterns (no pattern leakage)', async () => {
  const data = buildContextDataset(registry);
  const { train, validation } = splitByPattern(data.intent);
  const { fitTfidf, compileTfidf, transform } = await import('../src/router/ml/tfidf.js');
  const { fitLinearSvm, decisionFunction } = await import('../src/router/ml/linearSvm.js');
  const tf = compileTfidf(fitTfidf(train.map((r) => r.text)));
  const classes = [...new Set(train.map((r) => r.label))].sort();
  const svm = fitLinearSvm(
    train.map((r) => transform(tf, r.text)),
    train.map((r) => r.label),
    tf.dimension,
    { classes, tol: 1e-3, maxIter: 200 },
  );
  let ok = 0;
  for (const row of validation) {
    const s = decisionFunction(svm, transform(tf, row.text));
    if (classes[s.indexOf(Math.max(...s))] === row.label) ok += 1;
  }
  const accuracy = ok / validation.length;
  console.log(
    `[svm-only] held-out-pattern accuracy ${(accuracy * 100).toFixed(1)}% (${validation.length} rows, ${train.length} train)`,
  );
  assert.ok(accuracy > 0.5, 'the statistical head learns structure beyond its seeds');
});

test('classifier: several requests in one message are split into steps', () => {
  const result = classifier.classify('Convert it to Word and translate it to Tamil');
  assert.deepEqual(
    result.steps?.map((s) => s.intent),
    ['DOCUMENT_CONVERSION', 'TRANSLATION'],
  );
});

test('registry is extensible: a new intent registered at runtime is learned from its seeds alone', () => {
  const custom = createContextRegistry(
    JSON.parse(
      fs.readFileSync(new URL('../src/context/registry/intents.json', import.meta.url), 'utf8'),
    ),
    JSON.parse(
      fs.readFileSync(new URL('../src/context/registry/lexicon.json', import.meta.url), 'utf8'),
    ),
  );
  const before = custom.digest();
  custom.registerIntent({
    id: 'WEATHER_LOOKUP',
    description: 'Current weather or forecast for a place.',
    kind: 'task',
    outputKind: 'text',
    slots: { topic: { type: 'topic' }, date_range: { type: 'date_range' } },
    pipeline: ['weather.fetch', 'chat.answer'],
    seeds: [
      'weather in {topic}',
      'will it rain in {topic} tomorrow',
      'forecast for {topic} this week',
      'temperature in {topic} today',
      'is it hot in {topic}',
      'humidity in {topic}',
      'how cold is {topic} tonight',
      'weather forecast {topic}',
    ],
  });
  assert.notEqual(
    custom.digest(),
    before,
    'a new intent changes the registry digest (forces retraining)',
  );
  const c = createContextClassifier(custom);
  assert.equal(c.classify('whats the weather like in Ooty this weekend').intent, 'WEATHER_LOOKUP');
  // A tool added after deployment is discovered by capability; the planner binds it without code changes.
  const tools = createToolRegistry();
  const plan1 = planTurn(
    {
      taskIntent: 'WEATHER_LOOKUP',
      operation: 'CREATE_TASK',
      dialogueAct: 'NEW_REQUEST',
      task: { slots: {} },
      needs: {},
    },
    { registry: custom, tools },
  );
  assert.ok(
    plan1.errors.some((e) => e.includes('weather.fetch')),
    'unknown capability is reported, not invented',
  );
  tools.register({
    id: 'weather.offline',
    capabilities: ['weather.fetch'],
    route: 'model',
    service: 'test double',
  });
  const plan2 = planTurn(
    {
      taskIntent: 'WEATHER_LOOKUP',
      operation: 'CREATE_TASK',
      dialogueAct: 'NEW_REQUEST',
      task: { slots: {} },
      needs: {},
    },
    { registry: custom, tools },
  );
  assert.equal(plan2.valid, true);
  assert.equal(plan2.steps[0].tool, 'weather.offline');
});

// ------------------------------------------------------------------------------------------- resolution

test('TEST 1 (unit): a stated period updates the active chart task, never arithmetic', async () => {
  const db = freshDb();
  addUser(db, 'u1');
  addChat(db, 'c1', 'u1');
  const o = createContextOrchestrator({ db, now: () => NOW, classifier });
  const chat = conversation(o, 'u1', 'c1');
  await chat.say(
    'Create a pie chart for Indian software development companies.',
    chartAnswer('pie', ['A', 'B', 'C'], [5, 3, 2]),
  );
  await chat.say('Which years?', 'The chart uses FY2025 figures. Which years would you like?');
  const { r, answer } = await chat.say(
    '2023 to 2026',
    chartAnswer(
      'pie',
      ['2023', '2024', '2025', '2026'],
      [1, 2, 3, 4],
      'Values after 2026 are projections; figures are estimates.',
    ),
  );
  assert.equal(r.intent, 'FOLLOW_UP');
  assert.equal(r.taskIntent, 'CHART_GENERATION');
  assert.equal(r.operation, 'UPDATE_DATE_RANGE');
  assert.equal(r.interpretation.start_year, 2023);
  assert.equal(r.interpretation.end_year, 2026);
  assert.equal(r.interpretation.previous_output, 'pie_chart');
  assert.deepEqual(r.interpretation.preserved.sort(), ['chart_type', 'topic']);
  assert.equal(r.allowDirectMath, false);
  assert.doesNotMatch(answer, /-3\b/);
  // The hyphen form resolves the same way.
  const dash = await chat.say('2024-2025', chartAnswer('pie', ['2024', '2025'], [2, 3]));
  assert.equal(dash.r.operation, 'UPDATE_DATE_RANGE');
  assert.equal(dash.r.allowDirectMath, false);
});

test('TEST 2 (unit): an explicit calculation is computed exactly even inside a chart task', async () => {
  const db = freshDb();
  addUser(db, 'u1');
  addChat(db, 'c1', 'u1');
  const o = createContextOrchestrator({ db, now: () => NOW, classifier });
  const chat = conversation(o, 'u1', 'c1');
  await chat.say(
    'Draw a bar chart of smartphone sales by brand.',
    chartAnswer('bar', ['X', 'Y'], [4, 6]),
  );
  const { r, answer } = await chat.say('Calculate 2023 minus 2026');
  assert.equal(r.intent, 'MATH');
  assert.equal(answer, '**2023 - 2026 = -3**');
  // The chart task is still active afterwards.
  const next = await chat.say('make it a line chart', chartAnswer('line', ['X', 'Y'], [4, 6]));
  assert.equal(next.r.operation, 'UPDATE_CHART_TYPE');
  assert.equal(next.r.taskIntent, 'CHART_GENERATION');
});

test('TEST 3 (unit): changing the chart type keeps topic, period and data', async () => {
  const db = freshDb();
  addUser(db, 'u1');
  addChat(db, 'c1', 'u1');
  const o = createContextOrchestrator({ db, now: () => NOW, classifier });
  const chat = conversation(o, 'u1', 'c1');
  await chat.say(
    'Plot tourist arrivals in Goa from 2018 to 2022 as a pie chart',
    chartAnswer('pie', ['2018', '2019', '2020', '2021', '2022'], [7, 8, 3, 4, 6]),
  );
  const { r, built } = await chat.say(
    'Make it a bar chart',
    chartAnswer('bar', ['2018', '2019', '2020', '2021', '2022'], [7, 8, 3, 4, 6]),
  );
  assert.equal(r.operation, 'UPDATE_CHART_TYPE');
  assert.equal(r.task.slots.chart_type, 'bar');
  assert.equal(r.task.slots.date_range.start.year, 2018);
  assert.match(r.task.slots.topic, /tourist arrivals/);
  // The previous chart reaches the model exactly once: verbatim in the selected history (so a small model sees the
  // format to reproduce), not duplicated in the task block.
  const prompt = [...built.history.map((m) => m.content), built.taskMessage.content].join('\n');
  assert.equal(
    (prompt.match(/"labels":\["2018","2019","2020","2021","2022"\]/g) || []).length,
    1,
    'previous chart data reaches the model once',
  );
  assert.match(
    built.taskMessage.content,
    /Output: Open the reply with a code fence whose tag is the word chart/,
  );
});

test('follow-ups with different wording resolve to the same generic operations', async () => {
  const db = freshDb();
  addUser(db, 'u1');
  addChat(db, 'c1', 'u1');
  const o = createContextOrchestrator({ db, now: () => NOW, classifier });
  const chat = conversation(o, 'u1', 'c1');
  await chat.say(
    'Benchmark Zensar and Sonata Software on revenue growth as a line chart',
    chartAnswer('line', ['2022', '2023'], [3, 5]),
  );
  const cases = [
    ['use bars instead', 'UPDATE_CHART_TYPE'],
    ['also add Birlasoft', 'ADD_COMPARISON'],
    ['versus Coforge', 'ADD_COMPARISON'],
    ['only for the period 2020 till 2022', 'UPDATE_DATE_RANGE'],
    ['export it as a spreadsheet', 'EXPORT'],
    ['why did the second one drop?', 'QUERY_OUTPUT'],
    ['keep going', 'CONTINUE'],
    ['athai pie chart ah maathu', 'UPDATE_CHART_TYPE'],
  ];
  for (const [message, operation] of cases) {
    const { r } = await chat.say(message, chartAnswer('bar', ['2022', '2023'], [3, 5]));
    assert.equal(r.dialogueAct, 'FOLLOW_UP', message);
    assert.equal(r.operation, operation, message);
    assert.equal(r.taskIntent, 'CHART_GENERATION', message);
  }
  const task = o.store().listTasks('u1', 'c1')[0];
  assert.deepEqual(
    task.slots.comparison_targets.map((t) => t.toLowerCase()),
    ['birlasoft', 'coforge'],
  );
  assert.ok(task.history.length >= 5, 'every change is recorded in the task history');
});

test('TEST 6 (unit): a new topic starts clean; the old task stays resumable by reference', async () => {
  const db = freshDb();
  addUser(db, 'u1');
  addChat(db, 'c1', 'u1');
  const o = createContextOrchestrator({ db, now: () => NOW, classifier });
  const chat = conversation(o, 'u1', 'c1');
  await chat.say(
    'Create a pie chart for Indian software development companies.',
    chartAnswer('pie', ['A', 'B'], [1, 2]),
  );
  await chat.say('2023 to 2026', chartAnswer('pie', ['2023', '2026'], [1, 2]));
  const { r, built } = await chat.say('Explain VLSI', 'VLSI is very-large-scale integration ...');
  assert.equal(r.dialogueAct, 'NEW_TOPIC');
  assert.equal(r.intent, 'GENERAL_QA');
  assert.equal(built.history.length, 0, 'no benchmark turns are sent with the new topic');
  assert.equal(built.taskMessage, null);
  // Unseen domains switch cleanly too.
  for (const message of [
    'Write a haiku about monsoon rain',
    'how do I reset a TP-Link router',
    'tell me about the Chola dynasty',
  ]) {
    const next = await chat.say(message, 'Answer.');
    assert.notEqual(next.r.dialogueAct, 'FOLLOW_UP', message);
  }
  // "the chart" still finds the paused chart task.
  const back = await chat.say(
    'make the chart a bar chart',
    chartAnswer('bar', ['2023', '2026'], [1, 2]),
  );
  assert.equal(back.r.taskIntent, 'CHART_GENERATION');
  assert.equal(back.r.task.slots.date_range.end.year, 2026);
});

test('TEST 8 (unit): "make it better" refines the active task, or asks one question when there is none', async () => {
  const db = freshDb();
  addUser(db, 'u1');
  addChat(db, 'c1', 'u1');
  addChat(db, 'c2', 'u1');
  const o = createContextOrchestrator({ db, now: () => NOW, classifier });
  const fresh = conversation(o, 'u1', 'c1');
  const asked = await fresh.say('Make it better');
  assert.equal(asked.r.operation, 'CLARIFY');
  assert.match(asked.answer, /\?/);
  const chat = conversation(o, 'u1', 'c2');
  await chat.say('Write a cover letter for a junior data analyst role', 'Dear Hiring Manager, ...');
  const refine = await chat.say('Make it better', 'Dear Hiring Manager (improved) ...');
  assert.equal(refine.r.operation, 'REFINE');
  assert.equal(refine.r.taskIntent, refine.r.task.type);
  // A period with no task to apply to gets one question with both readings.
  const ambiguous = await fresh.say('2023-2026');
  assert.match(ambiguous.answer, /period 2023–2026.*subtraction/);
  const answered = await fresh.say('the subtraction please');
  assert.equal(answered.answer, '**2023-2026 = -3**');
});

test('forgetting a topic drops its turns, task and cross-chat memory', async () => {
  const db = freshDb();
  addUser(db, 'u1');
  addChat(db, 'c1', 'u1');
  const o = createContextOrchestrator({ db, now: () => NOW, classifier });
  const chat = conversation(o, 'u1', 'c1');
  await chat.say(
    'Create a bar chart of EV sales by state',
    chartAnswer('bar', ['TN', 'KA'], [5, 4]),
  );
  assert.equal(o.store().searchMemories('u1', 'EV sales chart').length, 1);
  const { r, built } = await chat.say('forget about that topic');
  assert.equal(r.operation, 'SUPPRESS_TOPIC');
  assert.equal(built.history.length, 0);
  assert.equal(
    o.store().listTasks('u1', 'c1')[0]?.status,
    undefined,
    'the task is cancelled (no longer referable)',
  );
  assert.equal(o.store().searchMemories('u1', 'EV sales chart').length, 0);
  const after = await chat.say('make it a pie chart');
  assert.equal(after.r.operation, 'CLARIFY', 'nothing to refer to any more');
});

test('multiple tasks in one conversation stay independent', async () => {
  const db = freshDb();
  addUser(db, 'u1');
  addChat(db, 'c1', 'u1');
  const o = createContextOrchestrator({ db, now: () => NOW, classifier });
  const chat = conversation(o, 'u1', 'c1');
  await chat.say(
    'Draw a line chart of rainfall in Chennai since 2015',
    chartAnswer('line', ['2015', '2026'], [1, 2]),
  );
  await chat.say('Write a python script that renames photos by date', '```python\nprint(1)\n```');
  const code = await chat.say('make it handle HEIC files too', '```python\nprint(2)\n```');
  assert.equal(code.r.taskIntent, 'CODING');
  const chart = await chat.say(
    'change the chart to an area chart',
    chartAnswer('area', ['2015', '2026'], [1, 2]),
  );
  assert.equal(chart.r.taskIntent, 'CHART_GENERATION');
  assert.equal(chart.r.task.slots.date_range.start.year, 2015);
  const tasks = o.store().listTasks('u1', 'c1');
  assert.equal(tasks.length, 2);
  assert.equal(
    tasks.find((t) => t.type === 'CODING').slots.chart_type,
    undefined,
    'chart fields never leak into the code task',
  );
});

test('a long conversation stays bounded and context switches are detected', async () => {
  const db = freshDb();
  addUser(db, 'u1');
  addChat(db, 'c1', 'u1');
  const o = createContextOrchestrator({ db, now: () => NOW, classifier });
  const chat = conversation(o, 'u1', 'c1');
  const topics = [
    'solar panel efficiency',
    'the Mughal empire',
    'sourdough baking',
    'Kubernetes networking',
    'marathon training',
  ];
  let switches = 0;
  for (let round = 0; round < 10; round += 1) {
    const topic = topics[round % topics.length];
    const first = await chat.say(
      `Explain ${topic} in detail`,
      `${topic}: ${'a long and detailed explanation. '.repeat(40)}`,
    );
    if (round > 0 && first.r.dialogueAct === 'NEW_TOPIC') switches += 1;
    const follow = await chat.say('give me two more examples', `More on ${topic}.`);
    assert.equal(follow.r.dialogueAct, 'FOLLOW_UP', `round ${round}`);
    assert.ok(
      follow.built.tokens.history < follow.built.baseline.historyTokens,
      'selective history is smaller than the full history',
    );
  }
  assert.ok(switches >= 8, `topic switches detected: ${switches}/9`);
  const context = o.store().getContext('u1', 'c1');
  assert.ok(context.turns.length <= 60, 'the turn ledger is bounded');
  assert.ok(
    o
      .store()
      .listTasks('u1', 'c1', {
        statuses: ['active', 'awaiting_input', 'paused', 'completed', 'cancelled'],
        limit: 100,
      }).length <= 16,
    'tasks are bounded',
  );
});

test('TEST 9 (unit): state, tasks and memories are isolated per user', async () => {
  const db = freshDb();
  addUser(db, 'alice');
  addUser(db, 'bob');
  addChat(db, 'a1', 'alice');
  addChat(db, 'b1', 'bob');
  const o = createContextOrchestrator({ db, now: () => NOW, classifier });
  await conversation(o, 'alice', 'a1').say(
    'Create a bar chart of Q3 payroll costs by department',
    chartAnswer('bar', ['HR', 'IT'], [9, 7]),
  );
  const store = o.store();
  assert.equal(store.searchMemories('bob', 'payroll costs chart').length, 0);
  assert.equal(
    store.listTasks('bob', 'a1').length,
    0,
    "bob cannot list alice's conversation tasks",
  );
  assert.equal(store.getContext('bob', 'a1').activeTaskId, null);
  assert.equal(
    store.createTask('bob', 'a1', { type: 'GENERAL_QA', slots: {} }),
    null,
    "bob cannot write into alice's conversation",
  );
  assert.equal(
    store.addMemory('bob', { conversationId: 'a1', type: 'topic', title: 'x', content: 'y' }),
    null,
  );
  // Cross-chat recall for bob never surfaces alice's work: his request about "the payroll chart" starts his own task.
  const bob = await conversation(o, 'bob', 'b1').say('make the payroll chart a pie chart');
  assert.equal(bob.r.references.crossChat, undefined);
  assert.notEqual(bob.r.dialogueAct, 'FOLLOW_UP');
  assert.doesNotMatch(JSON.stringify(bob.r.task), /HR|IT|"labels"/);
  assert.equal(bob.built.taskMessage, null);
  const dangling = await conversation(o, 'bob', 'b1').say('make it a pie chart');
  assert.notEqual(dangling.r.task?.lastOutput?.chart?.labels?.[0], 'HR');
});

test('cross-chat: work from another chat is continued when the new chat refers to it', async () => {
  const db = freshDb();
  addUser(db, 'u1');
  addChat(db, 'c1', 'u1');
  addChat(db, 'c2', 'u1');
  const o = createContextOrchestrator({ db, now: () => NOW, classifier });
  await conversation(o, 'u1', 'c1').say(
    'Create a pie chart of coffee exports by Indian state for 2019 to 2023',
    chartAnswer('pie', ['Karnataka', 'Kerala'], [70, 21]),
  );
  const { r, built } = await conversation(o, 'u1', 'c2').say(
    'change the coffee exports chart into a bar chart',
    chartAnswer('bar', ['Karnataka', 'Kerala'], [70, 21]),
  );
  assert.equal(r.taskIntent, 'CHART_GENERATION');
  assert.equal(r.operation, 'UPDATE_CHART_TYPE');
  assert.equal(r.task.slots.date_range.start.year, 2019);
  assert.ok(r.references.crossChat, 'the earlier chat is named as the source');
  assert.match(built.taskMessage.content, /Karnataka/);
  assert.equal(
    o.store().listTasks('u1', 'c2')[0].type,
    'CHART_GENERATION',
    'the continued task now lives in the new chat',
  );
});

// ------------------------------------------------------------------------------------------- builder / validator

test('TEST 10 (unit): selective context uses far fewer history tokens than the full history', async () => {
  const db = freshDb();
  addUser(db, 'u1');
  addChat(db, 'c1', 'u1');
  const o = createContextOrchestrator({ db, now: () => NOW, classifier });
  const chat = conversation(o, 'u1', 'c1');
  for (let i = 0; i < 12; i += 1)
    await chat.say(
      `Tell me about the history of ${['tea', 'silk', 'spices', 'printing'][i % 4]} trade, part ${i}`,
      `${'Detailed historical narrative. '.repeat(60)}`,
    );
  await chat.say(
    'Create a line chart of tea exports from Assam',
    chartAnswer('line', ['2020', '2021'], [10, 12]),
  );
  const { built } = await chat.say('2015 to 2021', chartAnswer('line', ['2015', '2021'], [8, 12]));
  const full = built.baseline.historyTokens;
  const selected = built.tokens.history + built.tokens.task;
  console.log(
    `[tokens] full history ${full} tokens → selective ${selected} tokens (history ${built.tokens.history} + task block ${built.tokens.task}); reduction ${(100 * (1 - selected / full)).toFixed(1)}%`,
  );
  assert.ok(selected < full * 0.25, `${selected} vs ${full}`);
  assert.match(built.taskMessage.content, /"start_year":2015/);
});

test('validator: output contracts by operation, with safe repair', () => {
  const plan = { expects: 'chart' };
  const resolution = {
    operation: 'UPDATE_CHART_TYPE',
    task: {
      slots: { chart_type: 'bar', date_range: { start: { year: 2020 }, end: { year: 2022 } } },
    },
  };
  assert.ok(
    validateAnswer('Here is a description of a bar chart: the bars rise.', { resolution, plan })
      .needsChartRepair,
    'prose pretending to be a chart is rejected',
  );
  assert.ok(
    validateAnswer(
      '```chart\n{"chartType":"bar","labels":["a"],"series":[{"values":[1,2]}]}\n```',
      { resolution, plan },
    ).issues.some((i) => i.code === 'CHART_INVALID'),
  );
  const mismatch = validateAnswer(chartAnswer('pie', ['2020', '2021'], [1, 2]), {
    resolution,
    plan,
  });
  assert.ok(mismatch.issues.some((i) => i.code === 'CHART_TYPE_MISMATCH'));
  const outside = validateAnswer(chartAnswer('bar', ['2019', '2021'], [1, 2]), {
    resolution,
    plan,
  });
  assert.ok(outside.issues.some((i) => i.code === 'CHART_OUTSIDE_RANGE'));
  const unlabelled = validateAnswer(chartAnswer('bar', ['2020', '2021'], [1, 2], 'Here you go.'), {
    resolution,
    plan,
  });
  assert.ok(unlabelled.issues.some((i) => i.code === 'UNLABELLED_FIGURES'));
  assert.ok(unlabelled.notes.length);
  const sourced = validateAnswer(chartAnswer('bar', ['2020', '2021'], [1, 2], 'Here you go.'), {
    resolution,
    plan,
    hasSources: true,
  });
  assert.equal(
    sourced.issues.some((i) => i.code === 'UNLABELLED_FIGURES'),
    false,
    'document-sourced figures need no estimate label',
  );
  const file = validateAnswer('You can open the file in Microsoft Word and use Save As.', {
    resolution: { operation: 'CREATE_TASK' },
    plan: { expects: 'file' },
  });
  assert.ok(file.issues.some((i) => i.code === 'INSTRUCTIONS_INSTEAD_OF_FILE'));
  const math = validateAnswer('The answer is 3.', {
    resolution: { math: { value: -3 } },
    plan: { expects: 'number' },
  });
  assert.ok(math.issues.some((i) => i.code === 'MATH_MISMATCH'));
  // A repaired chart must itself validate.
  assert.equal(
    repairedChartBlock({ labels: ['a', 'b'], series: [{ values: [1] }] }, resolution),
    null,
  );
  assert.match(
    repairedChartBlock(
      { chartType: 'line', labels: ['a', 'b'], series: [{ name: 's', values: [1, 2] }] },
      resolution,
    ).block,
    /"chartType":"bar"/,
  );
  // Pre-execution: the arithmetic shortcut is blocked for anything that did not resolve as a calculation.
  const pre = validateBeforeExecution(
    {
      intent: 'FOLLOW_UP',
      taskIntent: 'CHART_GENERATION',
      operation: 'UPDATE_DATE_RANGE',
      allowDirectMath: true,
      task: { slots: { date_range: { start: { year: 2023 }, end: { year: 2028 } } } },
    },
    null,
    { now: NOW },
  );
  assert.equal(pre.resolution.allowDirectMath, false);
  assert.ok(pre.issues.some((i) => i.code === 'FUTURE_YEARS'));
});

test('describeAnswer extracts reusable outputs generically', () => {
  assert.equal(describeAnswer(chartAnswer('pie', ['a'], [1])).chart.chartType, 'pie');
  assert.equal(describeAnswer('Done: [report.docx](#chanakya-output=abc)').file.format, 'docx');
  assert.equal(describeAnswer('```js\nx()\n```').kind, 'code');
  assert.equal(describeAnswer('Which years would you like?').askedQuestion, true);
});

// ------------------------------------------------------------------------------------------- schema

test('migration is additive, idempotent, owner-keyed, and rolls back cleanly', () => {
  const db = freshDb();
  addUser(db, 'u1');
  addChat(db, 'c1', 'u1');
  migrateContext(db);
  migrateContext(db);
  assert.deepEqual(
    contextSchemaStatus(db).map((m) => m.version),
    [1],
  );
  const store = new ContextStore(db);
  const task = store.createTask('u1', 'c1', { type: 'GENERAL_QA', slots: { topic: 'x' } });
  store.addMemory('u1', {
    conversationId: 'c1',
    type: 'task_result',
    title: 'tea exports',
    content: 'Assam tea exports chart',
    taskId: task.id,
  });
  assert.equal(store.searchMemories('u1', 'assam tea').length, 1);
  // Deleting the chat cascades to its context, tasks and memories (FTS rows via trigger).
  db.prepare('DELETE FROM chats WHERE id = ?').run('c1');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM conversation_tasks').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM context_memories').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM context_memories_fts').get().n, 0);
  rollbackContextSchema(db);
  const names = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table'")
    .all()
    .map((r) => r.name);
  assert.ok(
    !names.some((n) =>
      /^(conversation_context|conversation_tasks|context_memories|context_migrations)/.test(n),
    ),
  );
  assert.ok(names.includes('chats') && names.includes('messages'), 'existing tables untouched');
});

test('per-stage latency stays well below a model call', async () => {
  const samples = [
    'Create a pie chart of the top 5 cloud providers',
    '2020 to 2024',
    'make it a bar chart',
    'Explain transformers in NLP',
    'Calculate 18 percent of 2499',
  ];
  for (const s of samples) classifier.classify(s);
  const started = performance.now();
  for (let i = 0; i < 20; i += 1) for (const s of samples) classifier.classify(s);
  const perMessage = (performance.now() - started) / (20 * samples.length);
  console.log(
    `[latency] classification ${perMessage.toFixed(2)} ms/message (rules + TF-IDF/SVM + entities)`,
  );
  assert.ok(perMessage < 25, `${perMessage} ms`);
  assert.ok(estimateTokens('x') >= 1);
});

test.after(() => {
  try {
    fs.rmSync(dataDir, { recursive: true, force: true });
  } catch {
    /* a temp folder left behind is harmless */
  }
});

test('validator: a valid chart in the wrong code fence is re-tagged exactly, without a model call', async () => {
  const db = freshDb();
  addUser(db, 'u1');
  addChat(db, 'c1', 'u1');
  const o = createContextOrchestrator({ db, now: () => NOW, classifier });
  const turn = o.begin({
    userId: 'u1',
    conversationId: 'c1',
    message: 'Draw a line chart of metro ridership in Kochi',
    history: [],
  });
  const emitted = [];
  let modelCalls = 0;
  const answer =
    '```json\n{"chartType":"line","title":"Ridership","labels":["2022","2023"],"series":[{"name":"Riders (million)","values":[20,27]}]}\n```\nThese are estimates.';
  const fixed = await turn.validateAnswer(answer, {
    emit: (t) => emitted.push(t),
    complete: async () => {
      modelCalls += 1;
      return {};
    },
  });
  assert.equal(modelCalls, 0);
  assert.match(fixed, /^```chart\n\{"chartType":"line"/);
  assert.doesNotMatch(fixed, /```json/);
  // The chat draws the streamed ```json block itself; emitting the re-tagged block would draw it twice.
  assert.doesNotMatch(emitted.join(''), /```chart/);
  assert.equal(turn.validation.repaired, 'chart-retag');
});

test('validator: a pie chart written one slice per series in a ```json fence is re-tagged, not repaired', async () => {
  const db = freshDb();
  addUser(db, 'u1');
  addChat(db, 'c1', 'u1');
  const o = createContextOrchestrator({ db, now: () => NOW, classifier });
  const turn = o.begin({
    userId: 'u1',
    conversationId: 'c1',
    message: 'Give a pie chart of AI focus areas',
    history: [],
  });
  let modelCalls = 0;
  const answer =
    'Here it is:\n```python\nprint(1)\n```\n```json\n{"chartType":"pie","title":"AI Focus","series":[{"name":"NLP","values":[45]},{"name":"ML","values":[35]},{"name":"Ethics","values":[20]}]}\n```\nThese are estimates.';
  const fixed = await turn.validateAnswer(answer, {
    complete: async () => {
      modelCalls += 1;
      return {};
    },
  });
  assert.equal(modelCalls, 0);
  assert.match(fixed, /```python\nprint\(1\)\n```/);
  const block = JSON.parse(fixed.match(/```chart\n(.*)\n```/)[1]);
  assert.equal(block.chartType, 'pie');
  assert.deepEqual(block.labels, ['NLP', 'ML', 'Ethics']);
  assert.deepEqual(block.series[0].values, [45, 35, 20]);
  assert.equal(turn.validation.repaired, 'chart-retag');
});
