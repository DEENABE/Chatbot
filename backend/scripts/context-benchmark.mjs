#!/usr/bin/env node
/**
 * Context Orchestrator benchmark.
 *
 *   node backend/scripts/context-benchmark.mjs            offline: accuracy, latency, token reduction
 *   node backend/scripts/context-benchmark.mjs --live [--model phi4-mini]
 *                                                         + real Ollama: full-history vs selective prompt latency
 *
 * Offline parts use an in-memory database and never touch the app's data. The BLIND set below was written once and
 * is not used for development; its score is reported as measured.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

process.env.APP_DATA_PATH ||= fs.mkdtempSync(path.join(os.tmpdir(), 'context-bench-'));
const here = path.dirname(fileURLToPath(import.meta.url));
const Database = createRequire(import.meta.url)('better-sqlite3');
const { contextRegistry } = await import('../src/context/registry/index.js');
const { createContextClassifier } = await import('../src/context/nlu/classifier.js');
const { createContextOrchestrator } = await import('../src/context/index.js');
const { selectRelevantContext } = await import('../src/optimization/ContextSelector.js');
const { estimateTokens } = await import('../src/lib/chunking/index.js');
const { mistaggedChart } = await import('../src/context/validator.js');

const args = process.argv.slice(2);
const live = args.includes('--live');
const liveModel = args.includes('--model') ? args[args.indexOf('--model') + 1] : 'phi4-mini';
const pct = (a, b) => `${((100 * a) / b).toFixed(1)}%`;
const percentile = (values, p) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
};

// ----------------------------------------------------------------------------------------------- blind set
const BLIND = [
  [
    'bar graph comparing hospital beds per 1000 people in Kerala, Punjab and Bihar',
    'CHART_GENERATION',
  ],
  [
    'show me a pie chart of my monthly expenses: rent 15000 food 8000 travel 3000',
    'CHART_GENERATION',
  ],
  ['scatter plot of engine size vs mileage for popular hatchbacks', 'CHART_GENERATION'],
  ['whats 18% GST on 2499', 'MATH'],
  ['divide 98000 by 12', 'MATH'],
  ['how many seconds are there in 3 hours', 'MATH'],
  ['make this docx a pdf', 'DOCUMENT_CONVERSION'],
  ['convert the attached spreadsheet to csv', 'DOCUMENT_CONVERSION'],
  ['save my resume.docx as PDF', 'DOCUMENT_CONVERSION'],
  [
    'write a two page report on e-waste recycling and give it as a word file',
    'DOCUMENT_GENERATION',
  ],
  ['create slides on the history of Indian railways', 'DOCUMENT_GENERATION'],
  ['what penalty does the uploaded contract specify for late delivery', 'DOCUMENT_QUERY'],
  ['find the section about refunds in the policy document', 'DOCUMENT_QUERY'],
  ['remember that my favourite IDE is VS Code', 'MEMORY_RETRIEVAL'],
  ['who am I to you', 'MEMORY_RETRIEVAL'],
  ['what did we talk about in our last chat regarding GST filing', 'CROSS_CHAT_RETRIEVAL'],
  ['bring back the table you made for me yesterday', 'CROSS_CHAT_RETRIEVAL'],
  ['Kotlin vs Swift for a first mobile app', 'COMPARISON'],
  ['compare the iPhone 15 and Pixel 8 cameras', 'COMPARISON'],
  ['how would you say "where is the station" in Japanese', 'TRANSLATION'],
  ['translate my email into formal Tamil', 'TRANSLATION'],
  ['write a bash script to back up my home folder every night', 'CODING'],
  ['why does this SQL query return duplicate rows', 'CODING'],
  ['launch microsoft teams', 'WINDOWS_AUTOMATION'],
  ['mute the system volume', 'WINDOWS_AUTOMATION'],
  ['what causes the northern lights', 'GENERAL_QA'],
  ['give me tips to sleep better', 'GENERAL_QA'],
  ['who was Ramanujan', 'GENERAL_QA'],
  ['blockchain epdi work aagudhu', 'GENERAL_QA'],
  ['average rainfall per month in Chennai over the last decade', 'DATA_ANALYSIS'],
  ['which product category had the highest sales growth', 'DATA_ANALYSIS'],
  ['2010 to 2015', 'DATE_RANGE'],
  ['between Jan 2024 and June 2024', 'DATE_RANGE'],
  ['make it more formal', 'FOLLOW_UP'],
  ['same thing but for Mumbai', 'FOLLOW_UP'],
  ['continue where you left off', 'FOLLOW_UP'],
  ['different topic - what is a mutual fund', 'NEW_TOPIC'],
  ['hello there', 'GENERAL_QA'],
  ['thank you so much', 'GENERAL_QA'],
  ['இந்த ஆவணத்தை PDF ஆக மாற்று', 'DOCUMENT_CONVERSION'],
];

// Multi-turn follow-ups across domains: [opening request, follow-up, expected operation(s), expected task type, first answer].
const FOLLOW_UPS = [
  [
    'Translate "good morning, how are you" to Hindi',
    'now in Bengali',
    'UPDATE_TARGET_LANGUAGE',
    'TRANSLATION',
  ],
  [
    'Write a python function to merge two sorted lists',
    'add type hints and docstrings',
    'REFINE',
    'CODING',
  ],
  ['Compare Postgres and MySQL for analytics', 'add SQLite too', 'ADD_COMPARISON', 'COMPARISON'],
  [
    'Create a report on solar adoption in Gujarat as a Word document',
    'make it a pdf instead',
    ['EXPORT', 'UPDATE_OUTPUT_FORMAT'],
    'DOCUMENT_GENERATION',
  ],
  [
    'Draw a bar chart of Olympic medals by country',
    'only from 2008 to 2020',
    'UPDATE_DATE_RANGE',
    'CHART_GENERATION',
  ],
  [
    'Draw a bar chart of Olympic medals by country',
    'switch to a line graph',
    'UPDATE_CHART_TYPE',
    'CHART_GENERATION',
  ],
  [
    'Explain how vaccines train the immune system',
    'can you simplify that for a 10 year old',
    'REFINE',
    'GENERAL_QA',
  ],
  [
    'Analyse quarterly revenue trends of Indian FMCG companies',
    'what about Dabur',
    'UPDATE_SUBJECTS',
    'DATA_ANALYSIS',
  ],
  ['Write a short story about a lighthouse keeper', 'keep going', 'CONTINUE', 'GENERAL_QA'],
  [
    'Explain the causes of the 2008 financial crisis',
    'why did the banks fail?',
    'QUERY_OUTPUT',
    'GENERAL_QA',
  ],
];

// Set B: written after set A had been used to diagnose and fix the engine, and never used for development. Expected
// operations may list alternatives that mean the same thing; "UPDATE_*" accepts any slot update.
const BLIND_B = [
  ['chart the population of the five largest Indian cities', 'CHART_GENERATION'],
  ['histogram of exam scores for my class', 'CHART_GENERATION'],
  ['graph Bitcoin price movement across 2021', 'CHART_GENERATION'],
  ['what is 2.5 percent of 120000', 'MATH'],
  ['144 divided by 12 plus 7', 'MATH'],
  ['convert 72 fahrenheit to celsius', 'MATH'],
  ['turn meeting-notes.docx into a pdf', 'DOCUMENT_CONVERSION'],
  ['export the uploaded sheet as json', 'DOCUMENT_CONVERSION'],
  ['draft a project proposal for a school library app in word format', 'DOCUMENT_GENERATION'],
  ['build me an excel template for tracking daily expenses', 'DOCUMENT_GENERATION'],
  ['what is the termination clause in the attached agreement', 'DOCUMENT_QUERY'],
  ['does the uploaded handbook mention remote work', 'DOCUMENT_QUERY'],
  ['what do you remember about my preferences', 'MEMORY_RETRIEVAL'],
  ['forget my old phone number', 'MEMORY_RETRIEVAL'],
  ['remind me what we concluded in the previous chat about pricing', 'CROSS_CHAT_RETRIEVAL'],
  ['show the itinerary you planned for me last week', 'CROSS_CHAT_RETRIEVAL'],
  ['React or Vue for a small dashboard?', 'COMPARISON'],
  ['compare term insurance with endowment plans', 'COMPARISON'],
  ['how do you write thank you in Tamil', 'TRANSLATION'],
  ['translate the following into German: see you soon', 'TRANSLATION'],
  ['debug my javascript fetch call that returns undefined', 'CODING'],
  ['implement binary search in golang', 'CODING'],
  ['open the control panel', 'WINDOWS_AUTOMATION'],
  ['increase screen brightness', 'WINDOWS_AUTOMATION'],
  ['how does a refrigerator keep things cold', 'GENERAL_QA'],
  ['what should I pack for a trip to Ladakh', 'GENERAL_QA'],
  ['summer la enna saapidalam', 'GENERAL_QA'],
  ['what was the year-on-year growth in our sales by region', 'DATA_ANALYSIS'],
  ['now from 2019 till 2021', 'DATE_RANGE'],
  ['shorter please', 'FOLLOW_UP'],
];
const FOLLOW_UPS_B = [
  [
    'Plot the GDP growth of India as a line chart',
    'make it a bar graph',
    'UPDATE_CHART_TYPE',
    'CHART_GENERATION',
    '```chart\n{"chartType":"line","title":"India GDP growth","labels":["2019","2020","2021"],"series":[{"name":"%","values":[3.9,-5.8,9.7]}]}\n```\nFigures are estimates.',
  ],
  [
    'Plot the GDP growth of India as a line chart',
    'just for 2015-2020',
    'UPDATE_DATE_RANGE',
    'CHART_GENERATION',
    '```chart\n{"chartType":"line","title":"India GDP growth","labels":["2019","2020","2021"],"series":[{"name":"%","values":[3.9,-5.8,9.7]}]}\n```\nFigures are estimates.',
  ],
  [
    'Compare Ola and Uber in Bengaluru',
    'what about Rapido',
    ['ADD_COMPARISON', 'UPDATE_*'],
    'COMPARISON',
    'Ola has more autos; Uber has better airport coverage; fares are similar.',
  ],
  [
    'Write a SQL query to find duplicate emails in a users table',
    'do it in MongoDB instead',
    ['UPDATE_*', 'REFINE'],
    'CODING',
    '```sql\nSELECT email, COUNT(*) FROM users GROUP BY email HAVING COUNT(*) > 1;\n```',
  ],
  [
    'Explain the water cycle for a school project',
    'add a diagram description too',
    'REFINE',
    'GENERAL_QA',
    'Water evaporates, condenses into clouds, falls as precipitation and collects in rivers and oceans.',
  ],
  [
    'Translate "the meeting is postponed" into French',
    'and in Spanish?',
    'UPDATE_TARGET_LANGUAGE',
    'TRANSLATION',
    'La réunion est reportée.',
  ],
  [
    'Prepare a PowerPoint on cyber security awareness',
    'add a slide on phishing',
    'REFINE',
    'DOCUMENT_GENERATION',
    'Your deck is ready: [cyber-awareness.pptx](#chanakya-output=x1)',
  ],
  [
    'Draw a pie chart of my expenses: rent 40%, food 30%, other 30%',
    'why is rent so high?',
    'QUERY_OUTPUT',
    'CHART_GENERATION',
    '```chart\n{"chartType":"pie","title":"Expenses","labels":["Rent","Food","Other"],"series":[{"name":"%","values":[40,30,30]}]}\n```',
  ],
  [
    'Analyse the attrition data for 2023',
    'only for the sales team',
    ['REFINE', 'UPDATE_*'],
    'DATA_ANALYSIS',
    'Attrition was 14% overall in 2023, highest in sales and support.',
  ],
  [
    'Explain how a bill becomes law in India',
    'tell me the story of Lord Ganesha',
    'CREATE_TASK',
    'GENERAL_QA',
    'A bill is introduced in Parliament, debated, passed by both houses and signed by the President.',
  ],
];

// Set C: written after the fixes prompted by sets A and B, run once, and reported as measured.
const BLIND_C = [
  ['create an area chart showing internet users in India over time', 'CHART_GENERATION'],
  ['can you visualise my weekly step count: 6k 8k 5k 10k 7k', 'CHART_GENERATION'],
  ['(250 + 175) * 4', 'MATH'],
  ['what is the square root of 1764', 'MATH'],
  ['how many grams in 2.5 kg', 'MATH'],
  ['convert budget.xlsx to a csv file', 'DOCUMENT_CONVERSION'],
  ['make a word version of the attached pdf', 'DOCUMENT_CONVERSION'],
  ['generate a pdf brochure about our yoga classes', 'DOCUMENT_GENERATION'],
  ['I need an excel sheet listing all Indian states and capitals', 'DOCUMENT_GENERATION'],
  ['according to the uploaded syllabus, when are the mid-term exams', 'DOCUMENT_QUERY'],
  ['list the action items from the attached minutes', 'DOCUMENT_QUERY'],
  ['my birthday is on 12 March, remember it', 'MEMORY_RETRIEVAL'],
  ['what is my role', 'MEMORY_RETRIEVAL'],
  ['earlier you suggested three laptop models, which ones were they', 'CROSS_CHAT_RETRIEVAL'],
  ['what did I ask you yesterday about my visa', 'CROSS_CHAT_RETRIEVAL'],
  ['Tesla vs BYD sales in 2024', 'COMPARISON'],
  ['is Python or Java better for backend development?', 'COMPARISON'],
  ['what is "good luck" in Telugu', 'TRANSLATION'],
  ['translate this sentence to Hindi: the shop opens at nine', 'TRANSLATION'],
  ['write a typescript interface for a user profile', 'CODING'],
  ['getting a segmentation fault in my C program, help', 'CODING'],
  ['close all chrome windows', 'WINDOWS_AUTOMATION'],
  ['turn off wifi', 'WINDOWS_AUTOMATION'],
  ['why is the sky blue', 'GENERAL_QA'],
  ['suggest a good name for a bakery', 'GENERAL_QA'],
  ['cricket rules enna', 'GENERAL_QA'],
  ['calculate the average monthly sales growth for the last year', 'DATA_ANALYSIS'],
  ['Q1 2023 to Q2 2024', 'DATE_RANGE'],
  ['explain that again in simpler words', 'FOLLOW_UP'],
  ['switching topics — how do solar panels work', 'NEW_TOPIC'],
];
const PIE =
  '```chart\n{"chartType":"pie","title":"Browser share","labels":["Chrome","Safari","Edge"],"series":[{"name":"%","values":[65,19,5]}]}\n```\nEstimates.';
const FOLLOW_UPS_C = [
  [
    'Create a pie chart of browser market share',
    'show it as a column chart',
    'UPDATE_CHART_TYPE',
    'CHART_GENERATION',
    PIE,
  ],
  [
    'Create a pie chart of browser market share',
    'add Opera to it',
    ['ADD_COMPARISON', 'UPDATE_*'],
    'CHART_GENERATION',
    PIE,
  ],
  [
    'Write a javascript debounce function',
    'now write tests for it',
    ['REFINE', 'UPDATE_*'],
    'CODING',
    '```js\nfunction debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }\n```',
  ],
  [
    'Summarise the benefits of yoga',
    'make it shorter',
    'REFINE',
    'GENERAL_QA',
    'Yoga improves flexibility, strength, balance, breathing and stress management.',
  ],
  [
    'Translate "welcome to our store" into Tamil',
    'make it more formal',
    'REFINE',
    'TRANSLATION',
    'எங்கள் கடைக்கு வரவேற்கிறோம்',
  ],
  [
    'Create a Word document on road safety tips',
    'convert it to PDF',
    ['EXPORT', 'UPDATE_*'],
    'DOCUMENT_GENERATION',
    'Done: [road-safety.docx](#chanakya-output=r1)',
  ],
  [
    'Compare SBI and HDFC home loan rates',
    'what about ICICI',
    ['ADD_COMPARISON', 'UPDATE_*'],
    'COMPARISON',
    'SBI starts around 8.5% and HDFC around 8.75% for salaried borrowers.',
  ],
  [
    'Draw a line chart of Chennai temperatures this year',
    'from January to June only',
    'UPDATE_DATE_RANGE',
    'CHART_GENERATION',
    '```chart\n{"chartType":"line","title":"Chennai temperature","labels":["Jan","Feb","Mar"],"series":[{"name":"°C","values":[25,26,28]}]}\n```\nEstimates.',
  ],
  [
    'Explain the rules of chess',
    'what about castling?',
    ['QUERY_OUTPUT', 'UPDATE_*', 'REFINE'],
    'GENERAL_QA',
    'Each piece moves differently; the king moves one square; checkmate ends the game.',
  ],
  [
    'Draw a bar chart of top 5 programming languages by popularity',
    'explain quantum entanglement',
    'CREATE_TASK',
    'GENERAL_QA',
    '```chart\n{"chartType":"bar","title":"Languages","labels":["Python","JS"],"series":[{"name":"%","values":[28,20]}]}\n```\nEstimates.',
  ],
];

const FIRST_ANSWERS = {
  'Translate "good morning, how are you" to Hindi':
    'सुप्रभात, आप कैसे हैं? (Suprabhat, aap kaise hain?)',
  'Write a python function to merge two sorted lists': [
    '```python',
    'def merge(a, b):',
    '    out, i, j = [], 0, 0',
    '    while i < len(a) and j < len(b):',
    '        if a[i] <= b[j]:',
    '            out.append(a[i]); i += 1',
    '        else:',
    '            out.append(b[j]); j += 1',
    '    return out + a[i:] + b[j:]',
    '```',
  ].join('\n'),
  'Compare Postgres and MySQL for analytics': [
    '| | Postgres | MySQL |',
    '|---|---|---|',
    '| Window functions | full | partial |',
    '| Columnar extensions | yes | limited |',
    'Postgres is usually stronger for analytics workloads.',
  ].join('\n'),
  'Create a report on solar adoption in Gujarat as a Word document':
    'Here is your report: [solar-adoption-gujarat.docx](#chanakya-output=abc123)',
  'Draw a bar chart of Olympic medals by country': [
    '```chart',
    '{"chartType":"bar","title":"Olympic medals","labels":["USA","China","UK"],"series":[{"name":"Medals (estimated)","values":[113,91,65]}]}',
    '```',
    'Figures are estimates.',
  ].join('\n'),
  'Explain how vaccines train the immune system':
    'Vaccines expose the immune system to a harmless piece or weakened form of a pathogen so B cells and T cells learn to recognise it, and memory cells remain for a faster future response.',
  'Analyse quarterly revenue trends of Indian FMCG companies':
    'HUL, ITC and Nestle India showed steady quarterly revenue growth, with rural demand recovering in later quarters.',
  'Write a short story about a lighthouse keeper':
    'Every night for forty years, Elias climbed the hundred steps of the lighthouse. One stormy evening a small boat appeared...',
  'Explain the causes of the 2008 financial crisis':
    'The 2008 crisis grew out of subprime mortgage lending, securitised mortgage products, excessive leverage at investment banks and the collapse of Lehman Brothers, which froze interbank lending.',
};

function freshDb() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(fs.readFileSync(path.join(here, '../src/db/schema.sql'), 'utf8'));
  db.prepare(
    "INSERT INTO users(id, username, passwordHash, salt) VALUES('bench', 'bench', 'x', 'y')",
  ).run();
  return db;
}
let chats = 0;
function newChat(db) {
  const id = `bench-${(chats += 1)}`;
  const now = new Date().toISOString();
  db.prepare(
    'INSERT INTO chats(id, userId, title, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?)',
  ).run(id, 'bench', id, now, now);
  return id;
}

const registry = contextRegistry();
const trainStart = performance.now();
const classifier = createContextClassifier(registry);
classifier.ensure();
const trainMs = performance.now() - trainStart;

// ------------------------------------------------------------------------------------------- 1. accuracy
const classifyTimes = [];
function intentAccuracy(set) {
  const misses = [];
  for (const [text, expected] of set) {
    const t = performance.now();
    const result = classifier.classify(text);
    classifyTimes.push(performance.now() - t);
    if (result.intent !== expected)
      misses.push(`${text} → ${result.intent} (expected ${expected})`);
  }
  return misses;
}
const db = freshDb();
const orchestrator = createContextOrchestrator({ db, classifier });
const operationMatches = (expected, got) =>
  [].concat(expected).some((e) => (e.endsWith('*') ? got.startsWith(e.slice(0, -1)) : e === got));
function followUpAccuracy(set) {
  const misses = [];
  for (const [opening, followUp, operation, type, answer] of set) {
    const chat = newChat(db);
    const history = [];
    const first = orchestrator.begin({
      userId: 'bench',
      conversationId: chat,
      message: opening,
      history: [],
    });
    first.build({});
    const reply = FIRST_ANSWERS[opening] || answer || 'A complete first answer to the request.';
    first.commit({ answer: reply });
    history.push({ role: 'user', content: opening }, { role: 'assistant', content: reply });
    const turn = orchestrator.begin({
      userId: 'bench',
      conversationId: chat,
      message: followUp,
      history,
    });
    const r = turn.resolution;
    if (!operationMatches(operation, r.operation) || r.taskIntent !== type)
      misses.push(
        `${opening} ⟶ "${followUp}": ${r.operation}/${r.taskIntent} (expected ${[].concat(operation).join('|')}/${type})`,
      );
  }
  return misses;
}
const misses = intentAccuracy(BLIND);
const followUpMisses = followUpAccuracy(FOLLOW_UPS);
const missesB = intentAccuracy(BLIND_B);
const followUpMissesB = followUpAccuracy(FOLLOW_UPS_B);
const missesC = intentAccuracy(BLIND_C);
const followUpMissesC = followUpAccuracy(FOLLOW_UPS_C);

// ------------------------------------------------------------------------------------------- 2. tokens
const SYSTEM =
  "You are Chanakya, a private enterprise AI assistant running entirely on the user's computer. Be precise, calm, and pragmatic. Reply in the user's language style.";
const topics = [
  'monsoon forecasting',
  'GST input credit',
  'Rust lifetimes',
  'Chola bronze casting',
  'index funds',
  'protein folding',
  'Kubernetes ingress',
  'Carnatic ragas',
];
const tokenRows = [];
const buildTimes = [];
for (const turns of [10, 20, 40]) {
  const chat = newChat(db);
  const history = [];
  for (let i = 0; i < turns / 2 - 1; i += 1) {
    const q = `Explain ${topics[i % topics.length]} in detail, part ${i + 1}`;
    const a = `${topics[i % topics.length]}: ${'A detailed, specific explanation sentence with figures and caveats. '.repeat(30)}`;
    const t = orchestrator.begin({
      userId: 'bench',
      conversationId: chat,
      message: q,
      history: [...history],
    });
    t.build({});
    t.commit({ answer: a });
    history.push({ role: 'user', content: q }, { role: 'assistant', content: a });
  }
  const request = 'Draw a line chart of two-wheeler sales in India';
  const chartReply =
    '```chart\n{"chartType":"line","title":"Two-wheeler sales","labels":["2021","2022","2023"],"series":[{"name":"Units (million, estimated)","values":[13.5,15.8,17.2]}]}\n```\nFigures are estimates.';
  const t0 = orchestrator.begin({
    userId: 'bench',
    conversationId: chat,
    message: request,
    history: [...history],
  });
  t0.build({});
  t0.commit({ answer: chartReply });
  history.push({ role: 'user', content: request }, { role: 'assistant', content: chartReply });
  const followUp = '2018 to 2023';
  const turn = orchestrator.begin({
    userId: 'bench',
    conversationId: chat,
    message: followUp,
    history: [...history, { role: 'user', content: followUp }],
  });
  const started = performance.now();
  const built = turn.build({ systemContent: SYSTEM, inputTokens: 3072, historyBudget: 950 });
  buildTimes.push(performance.now() - started);
  const naive =
    estimateTokens(SYSTEM) +
    history.reduce((s, m) => s + estimateTokens(m.content), 0) +
    estimateTokens(followUp);
  const selector = selectRelevantContext({
    query: followUp,
    history,
    intent: 'GENERAL_QA',
    budget: { conversationHistoryBudget: 950, maxRecentMessages: 6 },
    useSummarizer: true,
    userId: null,
    conversationId: null,
  });
  const existing =
    estimateTokens(SYSTEM) + selector.stats.selectedTokens + estimateTokens(followUp);
  const orchestrated =
    estimateTokens(SYSTEM) + built.tokens.history + built.tokens.task + estimateTokens(followUp);
  tokenRows.push({
    turns: history.length,
    naive,
    existing,
    orchestrated,
    operation: turn.resolution.operation,
    relevant: built.history.every((m) => !/Explain /.test(m.content)),
  });
}

// ------------------------------------------------------------------------------------------- 3. stage latency
const resolveTimes = [];
for (let i = 0; i < 60; i += 1) {
  const chat = newChat(db);
  const t = performance.now();
  const turn = orchestrator.begin({
    userId: 'bench',
    conversationId: chat,
    message: BLIND[i % BLIND.length][0],
    history: [],
  });
  resolveTimes.push(performance.now() - t);
  turn?.build({});
}

console.log('\n=== Context Orchestrator benchmark ===');
console.log(
  `classifier: ${classifier.info().intentRows} intent rows / ${classifier.info().operationRows} operation rows, trained in ${trainMs.toFixed(0)} ms (cached afterwards)`,
);
const report = (label, total, list) => {
  console.log(`\n${label}: ${total - list.length}/${total} = ${pct(total - list.length, total)}`);
  for (const m of list) console.log(`  miss: ${m}`);
};
report(
  'Set A (diagnostic; used to find and fix weaknesses) — intent accuracy',
  BLIND.length,
  misses,
);
report(
  'Set A — multi-turn follow-up resolution (operation + task type)',
  FOLLOW_UPS.length,
  followUpMisses,
);
report(
  'Set B (blind when first run: 26/30 intents, 8/10 follow-ups; since then used for fixes) — intent accuracy',
  BLIND_B.length,
  missesB,
);
report(
  'Set B — multi-turn follow-up resolution (operation + task type)',
  FOLLOW_UPS_B.length,
  followUpMissesB,
);
report('Set C (blind; written after all fixes) — intent accuracy', BLIND_C.length, missesC);
report(
  'Set C — multi-turn follow-up resolution (operation + task type)',
  FOLLOW_UPS_C.length,
  followUpMissesC,
);
console.log('\nPrompt tokens for the follow-up "2018 to 2023" (system + history/state + message):');
console.log(
  '  turns | naive full history | existing ContextSelector | Context Orchestrator | vs naive | vs existing | only relevant turns',
);
for (const r of tokenRows)
  console.log(
    `  ${String(r.turns).padStart(5)} | ${String(r.naive).padStart(18)} | ${String(r.existing).padStart(24)} | ${String(r.orchestrated).padStart(20)} | ${('-' + pct(r.naive - r.orchestrated, r.naive)).padStart(8)} | ${(r.orchestrated <= r.existing ? '-' : '+') + pct(Math.abs(r.existing - r.orchestrated), r.existing)} | ${r.relevant} (${r.operation})`,
  );
console.log('\nLocal stage latency (ms):');
console.log(
  `  classify (normalise + entities + rules + SVM): p50 ${percentile(classifyTimes, 50).toFixed(2)}  p95 ${percentile(classifyTimes, 95).toFixed(2)}`,
);
console.log(
  `  begin() total incl. state load + resolve + plan: p50 ${percentile(resolveTimes, 50).toFixed(2)}  p95 ${percentile(resolveTimes, 95).toFixed(2)}`,
);
console.log(
  `  build() context assembly: p50 ${percentile(buildTimes, 50).toFixed(2)}  max ${Math.max(...buildTimes).toFixed(2)}`,
);

// ------------------------------------------------------------------------------------------- 4. live latency
if (live) {
  const base = process.env.OLLAMA_URL || 'http://127.0.0.1:11434';
  const chat = newChat(db);
  const history = [];
  for (let i = 0; i < 9; i += 1) {
    const q = `Explain ${topics[i % topics.length]} briefly, part ${i + 1}`;
    const a = `${topics[i % topics.length]}: ${'A detailed, specific explanation sentence with figures and caveats. '.repeat(30)}`;
    const t = orchestrator.begin({
      userId: 'bench',
      conversationId: chat,
      message: q,
      history: [...history],
    });
    t.build({});
    t.commit({ answer: a });
    history.push({ role: 'user', content: q }, { role: 'assistant', content: a });
  }
  const request = 'Draw a line chart of two-wheeler sales in India';
  const chartReply =
    '```chart\n{"chartType":"line","title":"Two-wheeler sales","labels":["2021","2022","2023"],"series":[{"name":"Units (million, estimated)","values":[13.5,15.8,17.2]}]}\n```\nFigures are estimates.';
  const t0 = orchestrator.begin({
    userId: 'bench',
    conversationId: chat,
    message: request,
    history: [...history],
  });
  t0.build({});
  t0.commit({ answer: chartReply });
  history.push({ role: 'user', content: request }, { role: 'assistant', content: chartReply });
  const followUp = '2018 to 2023';
  const turn = orchestrator.begin({
    userId: 'bench',
    conversationId: chat,
    message: followUp,
    history: [...history, { role: 'user', content: followUp }],
  });
  const built = turn.build({ systemContent: SYSTEM, inputTokens: 3072, historyBudget: 950 });
  const chartRule =
    ' When asked for a chart, reply with ONE fenced block tagged chart containing JSON {"chartType","title","labels","series":[{"name","values"}]} and a one-line note.';
  const prompts = {
    'full history': [
      { role: 'system', content: SYSTEM + chartRule },
      ...history,
      { role: 'user', content: followUp },
    ],
    'context orchestrator': [
      { role: 'system', content: SYSTEM + chartRule },
      ...built.history,
      built.taskMessage,
      { role: 'user', content: followUp },
    ].filter(Boolean),
  };
  const call = async (messages) => {
    const started = performance.now();
    const r = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: liveModel,
        messages,
        stream: false,
        keep_alive: '20s',
        options: { num_ctx: 8192, num_predict: 160, temperature: 0 },
      }),
    });
    const body = await r.json();
    if (!r.ok) throw new Error(body.error || r.statusText);
    return {
      wallMs: performance.now() - started,
      promptTokens: body.prompt_eval_count,
      promptMs: body.prompt_eval_duration / 1e6,
      evalTokens: body.eval_count,
      evalMs: body.eval_duration / 1e6,
      text: body.message?.content || '',
    };
  };
  console.log(`\nLive (${liveModel}, num_ctx 8192, temperature 0, up to 160 output tokens):`);
  await call([{ role: 'user', content: 'Reply with OK.' }]); // load the model once
  const results = { 'full history': [], 'context orchestrator': [] };
  for (let run = 0; run < 3; run += 1)
    for (const [label, messages] of Object.entries(prompts))
      results[label].push(await call(messages));
  for (const [label, runs] of Object.entries(results)) {
    const avg = (k) => runs.reduce((s, r) => s + r[k], 0) / runs.length;
    // Raw model output, before any validator repair: a proper chart fence, a valid chart in the wrong fence (repaired
    // exactly by the validator), or no chart at all.
    const quality = runs
      .map(
        (r) =>
          (/```chart/.test(r.text)
            ? 'chart'
            : mistaggedChart(r.text)
              ? 'chart-in-json-fence'
              : 'no-chart') + (/2018/.test(r.text) && /2023/.test(r.text) ? '+2018..2023' : ''),
      )
      .join(', ');
    console.log(
      `  ${label.padEnd(22)} prompt ${Math.round(avg('promptTokens'))} tok in ${avg('promptMs').toFixed(0)} ms · output ${Math.round(avg('evalTokens'))} tok in ${avg('evalMs').toFixed(0)} ms · wall ${avg('wallMs').toFixed(0)} ms · outputs: ${quality}`,
    );
  }
  console.log('  (the model is unloaded 20 s after the last call)');
}
db.close();
