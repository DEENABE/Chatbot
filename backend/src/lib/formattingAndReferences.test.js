import test from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import {
  stripReferenceTags,
  createReferenceStripStream,
  stripReferenceFromBlocks,
} from './cleanReferences.js';
import { parseRichBlocks, normalizeDocumentBlocks } from './documentFormatter.js';
import { renderDocument, blocksToHtml, blocksToText } from '../docintel/generation.js';
import { specToBlocks, specToDeck, writeSpecWorkbook } from '../docintel/reportSpec.js';
import { convertDocument, documentBlocks } from '../docintel/conversion.js';
import { runDocumentIntelligence } from '../docintel/agent.js';
import { verifyOutput } from '../docintel/verify.js';
import { routeDocumentTask } from '../docintel/router.js';
import { OutputStore } from '../fileagent/outputs.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

test('stripReferenceTags removes inline citations & Source footers while preserving download links', () => {
  const input = [
    '## Executive Summary',
    'Revenue grew by 18% in Q3 [Source 1] across all regions [p.4] and exceeded targets [§ Financial Overview].',
    'Key customer retention stayed at 94% (Source 2).',
    '',
    '[report.pdf (42 KB)](#chanakya-output=12345678-1234-1234-1234-1234567890ab)',
    '',
    '_Source: sales.xlsx › sheet "Q3" › rows 2–45_',
    '',
    '### Sources',
    '- sales.xlsx',
  ].join('\n');

  const out = stripReferenceTags(input);
  assert.ok(!/\[Source 1\]|\[p\.4\]|\[§ Financial Overview\]|\(Source 2\)/i.test(out));
  assert.ok(!/_Source:|### Sources|sales\.xlsx/i.test(out));
  assert.ok(out.includes('Revenue grew by 18% in Q3 across all regions and exceeded targets.'));
  assert.ok(out.includes('[report.pdf (42 KB)](#chanakya-output=12345678-1234-1234-1234-1234567890ab)'));
});

test('createReferenceStripStream strips chunked reference tags live without breaking markdown links', () => {
  let received = '';
  const stream = createReferenceStripStream((t) => {
    received += t;
  });
  const tokens = [
    'Total ',
    'sales ',
    'reached ₹10L ',
    '[So',
    'urce ',
    '1]',
    ' in Chennai ',
    '[p.',
    '12]',
    '. Download: ',
    '[Q3 ',
    'Report',
    '](#chanakya-output=abc)',
  ];
  for (const tok of tokens) stream.push(tok);
  stream.flush();

  assert.ok(!/\[Source 1\]|\[p\.12\]/.test(received));
  assert.ok(received.includes('Total sales reached ₹10L in Chennai'));
  assert.ok(received.includes('[Q3 Report](#chanakya-output=abc)'));
});

test('parseRichBlocks preserves headings, single-newline lists, numbered steps, kv, callouts, code, and tables', () => {
  const md = [
    '## Project Overview',
    'Owner: Engineering Team',
    'Quarter: Q4 2026',
    '### Key Highlights',
    '- **Growth:** Up 24% year-over-year [Source 1]',
    '- **Retention:** Improved to 96% [p.3]',
    '### Action Plan',
    '1. Finalize budget allocation',
    '2. Launch regional rollout',
    '> Priority focus remains on customer onboarding speed.',
    '| Region | Revenue |',
    '| --- | --- |',
    '| North | 50000 |',
    '| South | 72000 |',
    '_Source: q4.xlsx › sheet "Data" › rows 2–10_',
  ].join('\n');

  const blocks = parseRichBlocks(md);
  const types = blocks.map((b) => b.type);
  assert.ok(types.includes('heading'));
  assert.ok(types.includes('kv'));
  assert.ok(types.includes('bullets'));
  assert.ok(types.includes('numbered'));
  assert.ok(types.includes('callout'));
  assert.ok(types.includes('table'));

  const flat = JSON.stringify(blocks);
  assert.ok(!/\[Source 1\]|\[p\.3\]|q4\.xlsx/.test(flat));
});

test('normalizeDocumentBlocks splits wall-of-text paragraphs into readable paragraphs', () => {
  const longText = Array.from(
    { length: 8 },
    (_, i) => `Sentence number ${i + 1} explains an important finding about operational efficiency across departments.`,
  ).join(' ');
  const blocks = normalizeDocumentBlocks([{ type: 'paragraph', text: longText }]);
  assert.ok(blocks.length >= 2, `Expected multiple paragraphs, got ${blocks.length}`);
});

test('renderDocument generates richly formatted DOCX, HTML, PPTX, XLSX, MD without references', async () => {
  const blocks = parseRichBlocks([
    '## Executive Summary',
    'Department: Operations',
    'Period: FY 2026',
    'Performance improved steadily across all teams [Source 1].',
    '### Key Findings',
    '- **Cost reduction:** Saved 15% on cloud infrastructure [p.2]',
    '- **Throughput:** Processed 2.4x more documents',
    '### Next Steps',
    '1. Expand automated document ingestion',
    '2. Review monthly KPI dashboards',
    '> All numbers were verified against quarterly ledgers.',
    '| Team | Score |',
    '| --- | --- |',
    '| Alpha | 95 |',
    '| Beta | 88 |',
    '_Source: ledger.xlsx › sheet "Summary"_',
  ].join('\n'));

  // DOCX
  const docxRes = await renderDocument('docx', { title: 'Quarterly Review', blocks, header: 'Quarterly Review' });
  const docxZip = await JSZip.loadAsync(docxRes.buffer);
  const docXml = await docxZip.file('word/document.xml').async('string');
  assert.ok(docXml.includes('Heading1') || docXml.includes('Heading2'));
  assert.ok(docXml.includes('ListBullet'));
  assert.ok(docXml.includes('ListNumber'));
  assert.ok(docXml.includes('1F3864'), 'DOCX table should have navy header fill');
  assert.ok(docXml.includes('F0F4FA'), 'DOCX should include styled callout/kv fill');
  assert.ok(!/\[Source 1\]|\[p\.2\]|ledger\.xlsx/.test(docXml));

  // HTML (used for PDF)
  const html = blocksToHtml({ title: 'Quarterly Review', blocks });
  assert.ok(html.includes('<h1 class="title">Quarterly Review</h1>'));
  assert.ok(html.includes('<table class="kv-table">'));
  assert.ok(html.includes('<ul>') && html.includes('<ol>'));
  assert.ok(html.includes('<blockquote class="callout">'));
  assert.ok(html.includes('<b>Cost reduction:</b>'));
  assert.ok(!/\[Source 1\]|\[p\.2\]|ledger\.xlsx/.test(html));

  // PPTX
  const pptxRes = await renderDocument('pptx', { title: 'Quarterly Review', blocks });
  const pptxZip = await JSZip.loadAsync(pptxRes.buffer);
  const slideFiles = Object.keys(pptxZip.files).filter((f) => /^ppt\/slides\/slide\d+\.xml$/.test(f));
  assert.ok(slideFiles.length >= 4);
  const allSlidesXml = (await Promise.all(slideFiles.map((f) => pptxZip.file(f).async('string')))).join('\n');
  assert.ok(allSlidesXml.includes('b="1"'), 'PPTX should render inline bold runs');
  assert.ok(!allSlidesXml.includes('**Cost reduction:**'), 'PPTX should not leave literal markdown asterisks');
  assert.ok(!/\[Source 1\]|\[p\.2\]|ledger\.xlsx/.test(allSlidesXml));

  // XLSX
  const xlsxRes = await renderDocument('xlsx', { title: 'Quarterly Review', blocks });
  assert.ok(xlsxRes.buffer.length > 500);

  // Markdown & Text
  const mdOut = blocksToText({ title: 'Quarterly Review', blocks }, { markdown: true });
  assert.ok(mdOut.includes('# Quarterly Review') && mdOut.includes('1. Expand automated'));
  assert.ok(!/\[Source 1\]|\[p\.2\]|ledger\.xlsx/.test(mdOut));
});

test('reportSpec hides Source/Sources metadata in blocks, slides, and workbook', async () => {
  const spec = {
    type: 'report',
    title: 'Sales Report',
    subtitle: '',
    sections: [{ heading: 'Overview', level: 1, text: 'Sales increased by 10%.', bullets: [], stats: [], table: 'Sales', chart: null }],
    tables: [{ name: 'Sales', columns: ['Region', 'Amount'], rows: [['East', 100], ['West', 200]], totals: ['Amount'], appendix: false, note: null }],
    charts: [],
    metrics: [{ label: 'Total Amount', value: 300, formula: null }],
    metadata: {},
    sourceFiles: ['secret-internal-file.xlsx'],
    analysis: { facts: ['Total Amount: 300'] },
    warnings: [],
  };

  const blocks = stripReferenceFromBlocks(specToBlocks(spec));
  assert.ok(!JSON.stringify(blocks).includes('secret-internal-file.xlsx'));

  const deck = specToDeck(spec);
  assert.ok(!JSON.stringify(deck).includes('secret-internal-file.xlsx'));

  const wb = await writeSpecWorkbook(spec, { nativeCharts: false });
  const wbZip = await JSZip.loadAsync(wb.buffer);
  const sheetsText = (
    await Promise.all(
      Object.keys(wbZip.files)
        .filter((f) => f.endsWith('.xml'))
        .map((f) => wbZip.file(f).async('string')),
    )
  ).join('\n');
  assert.ok(!sheetsText.includes('secret-internal-file.xlsx'));
});

test('exported PDF/HTML/DOCX strips chat save-as-PDF footers, orphan dividers, emojis, and duplicate title headings', async () => {
  const chatReply = [
    '# AI Evaluation Guide (with Diagram)',
    '',
    '### What is AI Evaluation?',
    'AI evaluation ensures models are accurate, fair, and reliable before deployment. 😊',
    '',
    '| Metric | Typical Range |',
    '| --- | --- |',
    '| Accuracy | 70-95% |',
    '| Budget | ₹10,000 |',
    '',
    '💡 **Chart Insight:** Strong overall model discrimination ability! ✅',
    '',
    '### Common Pitfalls to Avoid',
    '- Testing only on training data (data leakage) ⚠️',
    '- Ignoring edge cases',
    '',
    '---',
    '',
    'You can say **"save this as a PDF"** when you\'re ready to download this complete document with the chart',
    'included! 📌🚀',
  ].join('\n');

  const blocks = parseRichBlocks(chatReply, { stripChatUi: true });
  const html = blocksToHtml({ title: 'AI Evaluation Guide (with Diagram)', blocks });

  // Export prompt footer & trailing orphan divider are completely removed
  assert.ok(!/save this as a PDF/i.test(html), 'chat export hint leaked into HTML/PDF');
  assert.ok(!/ready to download/i.test(html), 'download footer leaked into HTML/PDF');
  assert.ok(!/<hr class="divider"\/>\s*<\/body>/i.test(html), 'orphan trailing divider remained');

  // Decorative chat emojis removed, real currency & content preserved
  assert.ok(!/[😊💡✅⚠️📌🚀]/u.test(html), 'decorative chat emojis leaked into HTML/PDF');
  assert.ok(html.includes('₹10,000'), 'currency symbol should be preserved');
  assert.ok(html.includes('Testing only on training data (data leakage)'), 'bullet content preserved');

  // Title appears once as <h1 class="title">, not duplicated as <h2>
  const titleCount = (html.match(/AI Evaluation Guide \(with Diagram\)/g) || []).length;
  // Once in <title> and once in <h1 class="title"> (not duplicated in body headings)
  assert.equal(titleCount, 2, `Expected title only in <title> and <h1 class="title">, got ${titleCount}`);
});

test('documentBlocks caps huge spreadsheets for visual exports while CSV conversion preserves all rows', async () => {
  const rows = Array.from({ length: 1500 }, (_, i) => ({
    ref: i + 2,
    values: [`Item ${i + 1}`, (i + 1) * 10],
  }));
  const doc = {
    name: 'large-ledger.xlsx',
    ext: '.xlsx',
    kind: 'spreadsheet',
    text: 'Item 1\t10\nItem 1500\t15000',
    tables: [{ name: 'Ledger', columns: ['Item', 'Amount'], rows }],
    warnings: [],
  };

  const blocks = documentBlocks(doc);
  const tbl = blocks.find((b) => b.type === 'table');
  assert.ok(tbl, 'expected table block');
  assert.equal(tbl.rows.length, 1000, 'visual table should cap at 1,000 rows to prevent PDF/DOCX hangs');
  assert.ok(
    blocks.some((b) => b.type === 'paragraph' && /1,000 of 1,500/.test(b.text)),
    'should include truncation note',
  );

  const csvOut = await convertDocument({ doc, target: 'csv' });
  assert.equal(csvOut.length, 1);
  assert.equal(csvOut[0].expectations.records, 1500, 'CSV conversion must retain all 1,500 rows');
});

test('convertDocument .docx -> pdf falls back cleanly to built-in HTML->PDF if LibreOffice fails', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'chanakya-conv-test-'));
  try {
    const fakeDocx = path.join(tmpDir, 'policy.docx');
    await fs.writeFile(fakeDocx, Buffer.from('not-a-real-docx'));
    const doc = {
      name: 'policy.docx',
      ext: '.docx',
      kind: 'word',
      text: 'Security Policy\n\nAll devices must use disk encryption.',
      blocks: [
        { type: 'heading', level: 1, text: 'Security Policy' },
        { type: 'paragraph', text: 'All devices must use disk encryption.' },
      ],
      tables: [],
      warnings: [],
    };
    const fakePdf = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n');
    const outputs = await convertDocument({
      doc,
      target: 'pdf',
      original: { path: fakeDocx },
      soffice: path.join(tmpDir, 'nonexistent-soffice.exe'),
      pdfOptions: {
        browser: 'fake-browser',
        pdfFromHtml: async () => fakePdf,
      },
    });
    assert.equal(outputs.length, 1);
    assert.equal(outputs[0].ext, 'pdf');
    assert.equal(outputs[0].buffer.subarray(0, 5).toString('latin1'), '%PDF-');
    assert.ok(
      outputs[0].notes.some((n) => /LibreOffice could not convert/i.test(n)),
      'expected fallback note explaining LibreOffice fallback',
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('doGenerate falls back cleanly to Markdown drafting when completeJSON fails, producing a verified DOCX', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'chanakya-gen-test-'));
  try {
    const outputs = new OutputStore(tmpDir);
    const emitted = [];
    let jsonAttempts = 0;
    let chatAttempts = 0;
    const res = await runDocumentIntelligence({
      message: 'Create a Word document about Leave Policy guidelines',
      userId: 'test-user',
      documentIds: [],
      emit: (t) => emitted.push(t),
      status: () => {},
      deps: {
        loadDocuments: async () => [],
        outputs,
        completeJSON: async () => {
          jsonAttempts++;
          throw new Error('simulated JSON timeout');
        },
        chat: async () => {
          chatAttempts++;
          return [
            '# Leave Policy Guidelines',
            '',
            '## Annual Leave',
            'Full-time staff accrue 18 days of annual leave per calendar year.',
            '',
            '## Approval Process',
            '- Submit requests at least 5 working days in advance.',
            '- Manager approval is recorded in the HR portal.',
          ].join('\n');
        },
      },
    });
    assert.equal(jsonAttempts, 1, 'should attempt structured JSON once without looping');
    assert.equal(chatAttempts, 1, 'should fall back once to Markdown chat drafting');
    assert.ok(res?.content?.includes('#chanakya-output='), 'expected verified downloadable DOCX link');
    assert.ok(/\.docx/i.test(res.content), 'expected DOCX filename in response');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('Markdown conversion strips formatting tokens from expectations so DOCX/PDF verification passes', async () => {
  const mdText = [
    '# Office Bundle Guide',
    '',
    'Standalone bundle containing **all four local AI modules**.',
    '',
    '- *(Optional, recommended for best offline Indian-language translation)* **IndicTrans2**',
    '- App & API served together at `http://127.0.0.1:3001`',
    '',
    '```bash',
    'npm run dev',
    '```',
  ].join('\n');

  const doc = {
    name: 'README.md',
    ext: '.md',
    kind: 'text',
    text: mdText,
    blocks: [],
    tables: [],
    warnings: [],
  };

  const outputs = await convertDocument({ doc, target: 'docx' });
  assert.equal(outputs.length, 1);
  assert.ok(
    outputs[0].expectations.contains.every((s) => !/[*`]/.test(s)),
    `expectations must not require raw markdown symbols: ${JSON.stringify(outputs[0].expectations.contains)}`,
  );
  const check = await verifyOutput(outputs[0].buffer, 'docx', outputs[0].expectations);
  assert.equal(check.ok, true, `DOCX verification should pass: ${JSON.stringify(check.checks)}`);
});

test('compound "convert to pdf then explain about this" routes with followUp and explains after converting', async () => {
  const docs = [{ id: 'd1', name: 'README.md', kind: 'text', tables: [] }];
  const task = routeDocumentTask('this md file convert to pdf then explain about this', { documents: docs });
  assert.equal(task?.action, 'convert');
  assert.equal(task?.output, 'pdf');
  assert.equal(task?.followUp, 'explain');

  const saveSummaryTask = routeDocumentTask('summarize this and save as pdf', { documents: docs });
  assert.equal(saveSummaryTask?.action, 'summarize');
  assert.equal(saveSummaryTask?.output, 'pdf');

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'chanakya-conv-explain-'));
  try {
    const outputs = new OutputStore(tmpDir);
    const mdDoc = {
      id: 'd1',
      name: 'README.md',
      ext: '.md',
      kind: 'text',
      text: '# Guide\n\n- *(Optional)* Setup guide at `http://127.0.0.1:3001`',
      blocks: [],
      tables: [],
      warnings: [],
    };
    const res = await runDocumentIntelligence({
      message: 'this md file convert to docx then explain about this',
      userId: 'test-user',
      documentIds: ['d1'],
      emit: () => {},
      status: () => {},
      deps: {
        loadDocuments: async () => [mdDoc],
        outputs,
        chat: async (_msgs, { onToken } = {}) => {
          const text = 'This document explains how to run the local server.';
          onToken?.(text);
          return text;
        },
      },
    });
    assert.ok(res?.content?.includes('#chanakya-output='), 'should include verified DOCX download link');
    assert.ok(res?.content?.includes('how to run the local server'), 'should also include explanation');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});
