import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  isNonTranslatableSegment,
  splitIntoTranslationChunks,
  translateSegments,
} from './translationService.js';
import {
  generateTranslatedDocument,
  resolveOutputFormat,
  translateParsedDocument,
  translateUploadedFile,
} from './documentTranslationService.js';
import { detectDocumentTranslationRequest } from './chatTranslationIntent.js';
import {
  locateTranslatorService,
  planTranslatorLaunch,
  translatorCandidates,
} from './indictransProcess.js';
import { folderDocumentIds } from '../docintel/knowledgeScope.js';
import { OutputStore } from '../fileagent/outputs.js';

test('splitIntoTranslationChunks splits long paragraphs without losing text', () => {
  const paragraph = Array.from({ length: 12 }, (_, i) => `Sentence number ${i + 1} explains an important office policy rule clearly.`).join(' ');
  const chunks = splitIntoTranslationChunks(paragraph, 180);
  assert.ok(chunks.length >= 3);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 180, `chunk exceeded limit: ${chunk.length}`);
  }
  assert.match(chunks.join(' '), /Sentence number 1/);
  assert.match(chunks.join(' '), /Sentence number 12/);
});

test('isNonTranslatableSegment preserves numbers, IDs, URLs, and emails', () => {
  assert.equal(isNonTranslatableSegment('12345.67'), true);
  assert.equal(isNonTranslatableSegment('₹ 1,20,000'), true);
  assert.equal(isNonTranslatableSegment('INV-2026-004'), true);
  assert.equal(isNonTranslatableSegment('https://example.local/docs'), true);
  assert.equal(isNonTranslatableSegment('user@office.local'), true);
  assert.equal(isNonTranslatableSegment('Quarterly Sales Report'), false);
  assert.equal(isNonTranslatableSegment('வணக்கம் நண்பரே'), false);
});

test('detectDocumentTranslationRequest recognizes English, Tanglish, native scripts, and output formats', () => {
  assert.deepEqual(detectDocumentTranslationRequest('translate this document to Tamil as pdf'), {
    sourceLanguage: 'auto',
    targetLanguage: 'tam_Taml',
    outputFormat: 'pdf',
  });
  assert.deepEqual(detectDocumentTranslationRequest('from English to Hindi translate and give Word file'), {
    sourceLanguage: 'eng_Latn',
    targetLanguage: 'hin_Deva',
    outputFormat: 'docx',
  });
  assert.deepEqual(detectDocumentTranslationRequest('translate the files in the folder to Telugu'), {
    sourceLanguage: 'auto',
    targetLanguage: 'tel_Telu',
    outputFormat: 'auto',
  });
  assert.deepEqual(detectDocumentTranslationRequest('Tamil la translate pannu'), {
    sourceLanguage: 'auto',
    targetLanguage: 'tam_Taml',
    outputFormat: 'auto',
  });
  assert.deepEqual(detectDocumentTranslationRequest('translate this'), {
    sourceLanguage: 'auto',
    targetLanguage: null,
    outputFormat: 'auto',
  });
  assert.equal(detectDocumentTranslationRequest('summarize this quarterly report'), null);
});

test('planTranslatorLaunch overrides stale .env model paths with local modelsDir', () => {
  const service = {
    dir: path.resolve('D:/office/doc-chat-rag/indictrans-service'),
    modelsDir: path.resolve('D:/office/doc-chat-rag/indictrans-service/models'),
    pythonExe: path.resolve('D:/office/doc-chat-rag/indictrans-service/.venv/Scripts/python.exe'),
    bundledPython: false,
    source: 'bundle indictrans-service',
  };
  const plan = planTranslatorLaunch(service, {
    serviceUrl: 'http://127.0.0.1:8100',
    env: {},
    readFile: () => 'INDICTRANS_MODEL_PATH=E:/stale-drive/indictrans-service/models\n',
    exists: (p) => p === service.modelsDir,
  });
  assert.equal(plan.env.INDICTRANS_MODEL_PATH, service.modelsDir);

  const candidates = translatorCandidates({
    env: {},
    execPath: '',
    appDataPath: '',
    backendDir: path.resolve('D:/office/doc-chat-rag/backend'),
  });
  assert.ok(candidates.some((c) => c.source === 'bundle indictrans-service'));
  assert.ok(candidates.some((c) => c.source === 'parent checkout indictrans-service'));

  const located = locateTranslatorService({
    platform: 'win32',
    env: {},
    execPath: '',
    appDataPath: '',
    backendDir: path.resolve('D:/office/doc-chat-rag/backend'),
    exists: (p) =>
      p === path.join(service.dir, 'app', 'main.py') ||
      p === service.modelsDir ||
      p === path.join(service.dir, '.venv/Scripts/python.exe'),
  });
  assert.equal(located.service?.dir, service.dir);
});

test('translateSegments deduplicates repeated strings and skips numeric cells', async () => {
  let calls = 0;
  const mockTranslate = async ({ text }) => {
    calls += 1;
    return { translation: `[TA] ${text}`, engine: 'indictrans2' };
  };
  const { translations, engine } = await translateSegments({
    segments: ['Department', 'Status', 'Department', '42000', 'Active', 'Active', 'INV-01'],
    sourceLanguage: 'eng_Latn',
    targetLanguage: 'tam_Taml',
    translateFn: mockTranslate,
  });
  assert.equal(calls, 3);
  assert.equal(engine, 'indictrans2');
  assert.deepEqual(translations, [
    '[TA] Department',
    '[TA] Status',
    '[TA] Department',
    '42000',
    '[TA] Active',
    '[TA] Active',
    'INV-01',
  ]);
});

test('translateParsedDocument translates structured docs and generates downloadable DOCX', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'chanakya-translate-test-'));
  try {
    const store = new OutputStore(tmpDir);
    const parsedDoc = {
      name: 'OfficePolicy.docx',
      ext: '.docx',
      kind: 'word',
      text: 'Leave Policy\n\nEmployees receive paid annual leave every year.',
      tables: [],
      blocks: [
        { type: 'heading', level: 1, text: 'Leave Policy' },
        { type: 'paragraph', text: 'Employees receive paid annual leave every year.' },
        { type: 'list', items: ['Apply in advance', 'Notify your manager'] },
      ],
      warnings: [],
    };
    const mockTranslate = async ({ text }) => ({
      translation: `தமிழ்: ${text}`,
      engine: 'indictrans2',
    });

    const result = await translateParsedDocument({
      parsedDoc,
      sourceLanguage: 'auto',
      targetLanguage: 'tam_Taml',
      outputFormat: 'auto',
      userId: 'user-1',
      outputs: store,
      translateFn: mockTranslate,
    });

    assert.equal(result.sourceLanguage, 'eng_Latn');
    assert.equal(result.targetLanguage, 'tam_Taml');
    assert.equal(result.outputFormat, 'docx');
    assert.match(result.translatedMarkdown, /தமிழ்: Leave Policy/);
    assert.match(result.translatedMarkdown, /தமிழ்: Apply in advance/);
    assert.equal(result.outputs.length, 1);
    assert.equal(result.outputs[0].name, 'OfficePolicy-Tamil.docx');

    const stored = await store.get('user-1', result.outputs[0].id);
    assert.ok(stored);
    const bytes = await fs.readFile(stored.path);
    assert.equal(bytes.subarray(0, 2).toString('ascii'), 'PK');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('translateUploadedFile translates CSV spreadsheets while preserving numeric data and generates XLSX', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'chanakya-translate-csv-'));
  try {
    const csvPath = path.join(tmpDir, 'Sales.csv');
    await fs.writeFile(csvPath, 'Region,Manager,Revenue\nChennai,Ravi,125000\nMadurai,Priya,98000\n', 'utf8');
    const store = new OutputStore(path.join(tmpDir, 'outputs'));

    const result = await translateUploadedFile({
      filePath: csvPath,
      originalName: 'Sales.csv',
      mimeType: 'text/csv',
      sourceLanguage: 'auto',
      targetLanguage: 'hin_Deva',
      outputFormat: 'auto',
      userId: 'user-1',
      outputs: store,
      translateFn: async ({ text }) => ({ translation: `हिन्दी:${text}`, engine: 'ollama' }),
    });

    assert.equal(result.sourceLanguage, 'eng_Latn');
    assert.equal(result.outputFormat, 'xlsx');
    assert.equal(result.sheets.length, 1);
    assert.equal(result.sheets[0].columns[0], 'हिन्दी:Region');
    assert.equal(result.sheets[0].rows[0][0], 'हिन्दी:Chennai');
    assert.equal(String(result.sheets[0].rows[0][2]), '125000');
    assert.equal(result.outputs[0].name, 'Sales-Hindi.xlsx');

    const extraMd = await generateTranslatedDocument({
      userId: 'user-1',
      title: result.title,
      translatedText: result.translatedMarkdown,
      blocks: result.blocks,
      sheets: result.sheets,
      format: 'md',
      targetLanguage: 'hin_Deva',
      sourceFileName: 'Sales.csv',
      outputs: store,
    });
    assert.equal(extraMd.outputs[0].name, 'Sales-Hindi.md');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('resolveOutputFormat picks smart defaults and folderDocumentIds detects generic uploaded folders', async () => {
  assert.equal(resolveOutputFormat('auto', { ext: '.xlsx', tables: [{ name: 'S1' }] }), 'xlsx');
  assert.equal(resolveOutputFormat('auto', { ext: '.pptx', tables: [] }), 'pptx');
  assert.equal(resolveOutputFormat('auto', { ext: '.pdf', tables: [] }), 'docx');
  assert.equal(resolveOutputFormat('pdf', { ext: '.docx', tables: [] }), 'pdf');

  const docs = [
    { id: 'doc-1', name: 'a.pdf', relativePath: 'Reports/Q1/a.pdf', folder: 'Reports/Q1' },
    { id: 'doc-2', name: 'b.docx', relativePath: 'Reports/b.docx', folder: 'Reports' },
    { id: 'doc-3', name: 'standalone.txt', relativePath: undefined },
  ];
  assert.deepEqual(
    await folderDocumentIds('u1', 'Summarize files in the Reports folder', { documents: docs }),
    ['doc-1', 'doc-2'],
  );
  assert.deepEqual(
    await folderDocumentIds('u1', 'What is inside the uploaded folder?', { documents: docs }),
    ['doc-1', 'doc-2'],
  );
});
