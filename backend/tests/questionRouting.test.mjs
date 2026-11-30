// Questions about an attached PDF ("…then analyze which model is best", "which model is best?") get an
// answer from the document, not a table profile or a "Which sheet or table should I use?" question.
// "how claude code is working give to pdf" makes that PDF. Real table requests are unchanged.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'question-routing-'));
process.env.APP_DATA_PATH = dataDir;

const { classifyFileIntent, isDeterministicFileRequest, routeIntelligence } = await import(
  '../src/docintel/intents.js'
);
const { routeTask, runDocumentIntelligence } = await import('../src/docintel/agent.js');
const { OutputStore } = await import('../src/fileagent/outputs.js');

test.after(() => fs.rm(dataDir, { recursive: true, force: true }).catch(() => {}));

const table = (name, columns, rows) => ({
  name,
  columns,
  rows: rows.map((values, i) => ({ values, ref: i + 1 })),
});
// A PDF guide whose pages hold three tables, like an uploaded model-benchmark report.
const guide = {
  id: 'guide',
  name: 'Latest_LLM_Models_2026_Guide.pdf',
  kind: 'pdf',
  text: 'Latest LLM models 2026. Benchmarks for coding and reasoning models.',
  tables: [
    table('Page 2 table 1', ['Model', 'Provider', 'Best for'], [['Model A', 'Lab A', 'Coding']]),
    table('Page 4 table 1', ['Model', 'SWE-bench', 'MMLU'], [['Model A', '82', '92']]),
    table('Page 6 table 1', ['Model', 'Ollama tag', 'VRAM'], [['Model B', 'b:latest', '24GB']]),
  ],
};
const sheets = [
  { id: 's1', name: 'sales.xlsx', kind: 'spreadsheet', tables: [table('North', ['Region', 'Amount'], [['N', '10']])] },
  { id: 's2', name: 'staff.xlsx', kind: 'spreadsheet', tables: [table('Staff', ['Name', 'Salary'], [['A', '5']])] },
];

const BENCHMARK_QUESTION = 'give latest every model benchmark value then analyze which model is best';

test('"analyze which … is best" is a question, not a table profile', () => {
  assert.equal(classifyFileIntent(BENCHMARK_QUESTION, { documents: 1 }), 'QA');
  assert.equal(isDeterministicFileRequest(BENCHMARK_QUESTION, 1), false);
  assert.equal(routeIntelligence(BENCHMARK_QUESTION, [guide]), null);
  assert.equal(routeIntelligence('analyse what drives the growth', [guide]), null);
  // Requests for the profile itself still get it.
  for (const m of ['Analyze this', 'analyze this data and give insights', 'show statistics for this file'])
    assert.equal(routeIntelligence(m, [guide])?.action, 'analyze', m);
  assert.equal(classifyFileIntent('Analyze this'), 'ANALYZE');
  // With a file asked for, the analysis report still runs.
  assert.equal(routeIntelligence('analyze which model is best and make a PDF report', [guide])?.output, 'pdf');
});

test('no "which table?" for questions or for tables inside a PDF', () => {
  for (const m of [BENCHMARK_QUESTION, 'which model is best?', 'how cluade code is working give to pdf'])
    assert.equal(routeTask(m, [guide]), null, m);
  // Spreadsheets: a data request still asks which table; a question does not.
  assert.equal(routeTask('show the details', sheets)?.choose, 'table');
  assert.equal(routeTask('which region has the details?', sheets), null);
  // Naming the table vocabulary keeps the question even in a PDF.
  assert.equal(routeTask('show the table details', [guide])?.action, 'clarify');
});

test('"<topic> give to pdf" is a document request; "How do I make a PDF?" stays a question', () => {
  assert.equal(routeTask('how cluade code is working give to pdf', [])?.action, 'generate');
  assert.equal(routeTask('what is RAG, make it as a word file', [])?.output, 'docx');
  for (const m of ['How do I make a PDF?', 'how do i make a pdf', 'what is a pdf?'])
    assert.equal(routeTask(m, []), null, m);
});

test('with an unrelated PDF attached, "<topic> give to pdf" writes a new document without it', async () => {
  const res = await runDocumentIntelligence({
    message: 'how cluade code is working give to pdf',
    userId: 'u1',
    documentIds: [guide.id],
    emit: () => {},
    status: () => {},
    deps: { loadDocuments: async () => [guide], outputs: new OutputStore(path.join(dataDir, 'o1')) },
  });
  assert.equal(res?.task?.action, 'generate');
  assert.deepEqual(res.task.documents, []);
  assert.doesNotMatch(res.content, /Which sheet or table/);
});

test('with a PDF attached, a bare "give to word" after an answer exports that answer', async () => {
  const res = await runDocumentIntelligence({
    message: 'give to word',
    userId: 'u1',
    documentIds: [guide.id],
    previousAnswer: '## How Claude Code works\n\n1. Reads the project.\n2. Plans.\n3. Edits files.',
    emit: () => {},
    status: () => {},
    deps: { loadDocuments: async () => [guide], outputs: new OutputStore(path.join(dataDir, 'o2')) },
  });
  assert.equal(res?.task?.action, 'export');
  assert.match(res.content, /#chanakya-output=/);
});

test('an ordinary question with a PDF attached is left to the document Q&A', async () => {
  const res = await runDocumentIntelligence({
    message: BENCHMARK_QUESTION,
    userId: 'u1',
    documentIds: [guide.id],
    emit: () => {},
    status: () => {},
    deps: { loadDocuments: async () => [guide], outputs: new OutputStore(path.join(dataDir, 'o3')) },
  });
  assert.equal(res, null);
});
