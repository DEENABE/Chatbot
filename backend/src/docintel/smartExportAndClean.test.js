import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import {
  answerBlocks,
  extractSubstantiveResponses,
  getRecentSynthesizedExport,
  isCompareBestReceiptMessage,
  isExportReceiptMessage,
  routeAnswerExport,
  runDocumentIntelligence,
} from './agent.js';
import { validateSpec } from './explainer.js';
import { cleanChatProseForDocument, parseRichBlocks } from '../lib/documentFormatter.js';
import { ensureDiagramBlock } from '../lib/diagramRenderer.js';
import { OutputStore } from '../fileagent/outputs.js';

const USER_EXAMPLE_RESPONSE_1 = `Hi mariya! 👋 There seems to be some confusion here—there's no officially recognized model called "GPT Astra" in my knowledge base up to 2026. It might refer to a custom/local variant, or perhaps you're thinking of models like Qwen3.5, DeepSeek R1, or cloud-based giants like OpenAI's GPT-4! 🌟 Let me clarify how popular LLMs differ from each other:

## 🔍 Key Differences Between Major Models

| **Feature** | **GPT Series (OpenAI)** | **Local Models (e.g., Qwen3.5, DeepSeek R1)** |
| --- | --- | --- |
| **Deployment** | Cloud-hosted (paid API) | Run locally on your device ✅ |
| **Privacy** | Data sent to OpenAI servers | Fully private—no data leaves your computer 🛡️ |
| **Customization** | Limited by provider | Modify training/data for specific needs 🔧 |
| **Cost** | Subscription/API fees | One-time hardware cost (free after setup) 💰 |

## 🧠 How Local Models Like Qwen3.5 Work vs GPT

- **Training Data & Knowledge Cutoff:** Local models (like Ollama's qwen3:14b) can be fine-tuned with your own data for specialized tasks! 🎯
- **Context Window & Speed:** Local models prioritize speed and efficiency on your hardware ⚡

## 💡 Why Choose One Over the Other?

- **For Privacy/Security:** Use local models like \`qwen2.5-coder:14b\` to handle sensitive IT workloads 🔒
- **For Cutting-Edge Features:** GPT-4 still leads in benchmarks like reasoning & multilingual support 🌍

Would you like me to help set up a local model for your department's needs? 😊 Just say "save this as a Word document" if you'd like a comparison table! 📝`;

const RESPONSE_2_DOCKER = `Hello mariya! Great question! Let me explain how Docker containers work:

## Docker Container Architecture

Docker packages applications with all dependencies into portable units.

### Key Benefits
- **Consistency:** Runs identically across dev, staging, and production.
- **Isolation:** Each container runs in its own isolated namespace.

Hope this helps! Let me know if you'd like a Kubernetes comparison.`;

async function readDocxText(buffer) {
  const zip = await JSZip.loadAsync(buffer);
  const xml = await zip.file('word/document.xml').async('string');
  return xml.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

test('cleanChatProseForDocument & answerBlocks remove greetings, user names, emojis, and chat sign-offs while preserving letters', () => {
  const { blocks, tables } = answerBlocks(USER_EXAMPLE_RESPONSE_1, { userNames: ['mariya'] });
  const joined = blocks
    .map((b) =>
      b.text ||
      (b.items ? b.items.join(' ') : '') ||
      (b.rows ? b.rows.flat().join(' ') : ''),
    )
    .join('\n');

  assert.equal(tables.length, 1);
  assert.doesNotMatch(joined, /\bhi\s+mariya\b/i, 'greeting + name removed');
  assert.doesNotMatch(joined, /there seems to be some confusion here/i, 'confusion banter removed');
  assert.doesNotMatch(joined, /let me clarify how popular/i, 'intro transition removed');
  assert.doesNotMatch(joined, /would you like me to help/i, 'closing chat offer removed');
  assert.doesNotMatch(joined, /save this as a word document/i, 'chat export hint removed');
  assert.doesNotMatch(joined, /[👋🌟🔍✅🛡️🔧💰🧠🎯⚡💡🔒🌍😊📝]/u, 'emojis removed');
  assert.match(joined, /Key Differences Between Major Models/);
  assert.match(joined, /Run locally on your device/);

  // Formal letter salutations like "Dear Hiring Manager," must be preserved.
  const letter = parseRichBlocks('# Leave Request\n\nDear Hiring Manager,\n\nI am requesting two days of leave.', {
    stripChatUi: true,
    userNames: ['mariya'],
  });
  assert.ok(
    letter.some((b) => b.type === 'paragraph' && /Dear Hiring Manager,/.test(b.text)),
    'formal letter salutation preserved',
  );

  // Chat rendering (stripChatUi: false) keeps greetings intact.
  const chatBlocks = parseRichBlocks('Hi mariya! Welcome back.', { stripChatUi: false });
  assert.match(chatBlocks[0].text, /Hi mariya!/);

  // AI-generated document spec validation also strips stray greetings & user names.
  const spec = validateSpec(
    {
      title: 'Quarterly Plan',
      blocks: [
        { type: 'paragraph', text: 'Hi mariya! Sure! Here is your quarterly plan:' },
        { type: 'heading', level: 2, text: 'Goals' },
        { type: 'bullets', items: ['Ship v2.0', 'Reduce latency by 30%'] },
        { type: 'paragraph', text: 'Would you like me to create a timeline too?' },
      ],
    },
    false,
    'Create a quarterly plan in Word',
    { userNames: ['mariya'] },
  );
  assert.ok(spec);
  const specText = spec.blocks.map((b) => b.text || (b.items || []).join(' ')).join(' ');
  assert.doesNotMatch(specText, /mariya/i);
  assert.doesNotMatch(specText, /would you like/i);
  assert.match(specText, /Ship v2\.0/);

  // Comparison docs do NOT get an unwanted auto-inserted Visual Flow Diagram.
  const noAutoDiagram = ensureDiagramBlock('Key Differences Between Major Models', blocks, 'save as word');
  assert.equal(
    noAutoDiagram.some((b) => b.type === 'diagram'),
    false,
    'ordinary comparison export should not inject a spurious flow diagram',
  );

  // Leading lowercase after stripping greeting gets capitalized cleanly.
  assert.equal(
    cleanChatProseForDocument('Hi mariya! local models run offline.', {
      userNames: ['mariya'],
      isOpening: true,
    }),
    'Local models run offline.',
  );
});

test('consecutive "save as word" then "save as pdf" exports Response 1 both times (never the Word receipt) and Response 2 exports ONLY Response 2', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'chanakya-smart-export-'));
  try {
    const outputs = new OutputStore(tmpDir);
    const deps = { outputs, loadDocuments: async () => [] };
    const history = [
      { role: 'user', content: 'compare GPT Astra and local models' },
      { role: 'assistant', content: USER_EXAMPLE_RESPONSE_1 },
    ];

    // Turn 1: "save as word" -> exports Response 1 as DOCX (clean, no greetings)
    const sub1 = extractSubstantiveResponses(history);
    assert.equal(sub1.length, 1);
    const wordRes = await runDocumentIntelligence({
      message: 'save as word',
      userId: 'u-mariya',
      conversationId: 'conv-1',
      userNames: ['mariya'],
      substantiveResponses: sub1,
      previousAnswer: sub1.at(-1).content,
      emit: () => {},
      deps,
    });
    assert.ok(wordRes);
    assert.equal(wordRes.result.status, 'ok');
    assert.ok(isExportReceiptMessage(wordRes.content), 'Word receipt is recognized as an export receipt');

    const wordId = wordRes.content.match(/#chanakya-output=([0-9a-f-]{36})/i)?.[1];
    assert.ok(wordId);
    const wordFile = await outputs.get('u-mariya', wordId);
    const wordText = await readDocxText(await fs.readFile(wordFile.path));
    assert.match(wordText, /Key Differences Between Major Models/);
    assert.match(wordText, /Run locally on your device/);
    assert.doesNotMatch(wordText, /Hi mariya/i);
    assert.doesNotMatch(wordText, /Would you like me to/i);
    assert.doesNotMatch(wordText, /Visual Flow Diagram/i);

    // Push user "save as word" + assistant receipt into chat history
    history.push({ role: 'user', content: 'save as word' });
    history.push({ role: 'assistant', content: wordRes.content });

    // Turn 2: "save as html" (fast offline check without needing Chromium, same export pipeline as PDF)
    const sub2 = extractSubstantiveResponses(history);
    assert.equal(sub2.length, 1, 'Word export receipt must be skipped');
    const htmlRes = await runDocumentIntelligence({
      message: 'save as html',
      userId: 'u-mariya',
      conversationId: 'conv-1',
      userNames: ['mariya'],
      substantiveResponses: sub2,
      previousAnswer: sub2.at(-1).content,
      emit: () => {},
      deps,
    });
    assert.ok(htmlRes);
    const htmlId = htmlRes.content.match(/#chanakya-output=([0-9a-f-]{36})/i)?.[1];
    const htmlFile = await outputs.get('u-mariya', htmlId);
    const htmlText = await fs.readFile(htmlFile.path, 'utf8');
    assert.match(htmlText, /Key Differences Between Major Models/);
    assert.match(htmlText, /Run locally on your device/);
    assert.doesNotMatch(htmlText, /the previous answer as Word/i, 'must NOT export the Word receipt');
    assert.doesNotMatch(htmlText, /Verified: file is not empty/i, 'must NOT export verification text');
    assert.doesNotMatch(htmlText, /Hi mariya/i);

    // Turn 3: New question -> Response 2 (Docker). Exporting must ONLY export Response 2 (not queued with Response 1!)
    history.push({ role: 'user', content: 'save as html' });
    history.push({ role: 'assistant', content: htmlRes.content });
    history.push({ role: 'user', content: 'explain docker containers' });
    history.push({ role: 'assistant', content: RESPONSE_2_DOCKER });

    const sub3 = extractSubstantiveResponses(history);
    assert.equal(sub3.length, 2);

    const r2Word = await runDocumentIntelligence({
      message: 'save as word',
      userId: 'u-mariya',
      conversationId: 'conv-1',
      userNames: ['mariya'],
      substantiveResponses: sub3,
      previousAnswer: sub3.at(-1).content,
      emit: () => {},
      deps,
    });
    const r2Id = r2Word.content.match(/#chanakya-output=([0-9a-f-]{36})/i)?.[1];
    const r2Text = await readDocxText(await fs.readFile((await outputs.get('u-mariya', r2Id)).path));
    assert.match(r2Text, /Docker Container Architecture/);
    assert.doesNotMatch(r2Text, /GPT Series/, 'Response 2 export must NOT queue Response 1');
    assert.doesNotMatch(r2Text, /Hello mariya/i);

    // Explicit response 1 selection works even after Response 2!
    const r1Explicit = await runDocumentIntelligence({
      message: 'save response 1 as word',
      userId: 'u-mariya',
      conversationId: 'conv-1',
      userNames: ['mariya'],
      substantiveResponses: sub3,
      previousAnswer: sub3.at(-1).content,
      emit: () => {},
      deps,
    });
    const r1Id = r1Explicit.content.match(/#chanakya-output=([0-9a-f-]{36})/i)?.[1];
    const r1Text = await readDocxText(await fs.readFile((await outputs.get('u-mariya', r1Id)).path));
    assert.match(r1Text, /Key Differences Between Major Models/);
    assert.doesNotMatch(r1Text, /Docker Container Architecture/);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('routeAnswerExport and compare-every-response generate the best consolidated document cleanly', async () => {
  // Routing checks
  for (const [msg, expectedOutput] of [
    ['compare every response and generate the best response as pdf', 'pdf'],
    ['compare every response generate the best response pdf', 'pdf'],
    ['compare all responses and give best response word', 'docx'],
    ['evaluate all responses and save the best one as word', 'docx'],
    ['compare response 1 and response 2 and generate the best word', 'docx'],
  ]) {
    const routed = routeAnswerExport(msg);
    assert.ok(routed, msg);
    assert.equal(routed.action, 'export', msg);
    assert.equal(routed.output, expectedOutput, msg);
    assert.equal(routed.compareBest, true, msg);
  }

  assert.equal(routeAnswerExport('save response 1 as pdf')?.responseIndex, 1);
  assert.equal(routeAnswerExport('response 2 word')?.responseIndex, 2);
  assert.equal(routeAnswerExport('export second response as docx')?.responseIndex, 2);

  // End-to-end compare-best with mock AI synthesizer
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'chanakya-compare-best-'));
  try {
    const outputs = new OutputStore(tmpDir);
    let sawAllResponses = false;
    const deps = {
      outputs,
      loadDocuments: async () => [],
      chat: async (messages) => {
        const userMsg = messages.find((m) => m.role === 'user')?.content || '';
        sawAllResponses = userMsg.includes('Response 1') && userMsg.includes('Response 2');
        return [
          'Hi mariya! Here is the best synthesized document:',
          '',
          '# Consolidated Local AI & Container Deployment Guide',
          '',
          '## Key Model Comparison',
          'Local models like Qwen3.5 and DeepSeek R1 provide full data privacy and zero recurring API fees.',
          '',
          '## Containerized Deployment',
          'Docker isolates services for consistent execution across environments.',
          '',
          'Would you like me to deploy this for you?',
        ].join('\n');
      },
    };
    const history = [
      { role: 'user', content: 'compare local vs cloud models' },
      { role: 'assistant', content: USER_EXAMPLE_RESPONSE_1 },
      { role: 'user', content: 'explain docker' },
      { role: 'assistant', content: RESPONSE_2_DOCKER },
    ];
    const substantive = extractSubstantiveResponses(history);

    const bestRes = await runDocumentIntelligence({
      message: 'compare every response and generate the best response as word',
      userId: 'u-mariya',
      conversationId: 'conv-best',
      userNames: ['mariya'],
      substantiveResponses: substantive,
      previousAnswer: substantive.at(-1).content,
      emit: () => {},
      deps,
    });
    assert.ok(sawAllResponses, 'AI synthesizer received both responses');
    assert.equal(bestRes.result.status, 'ok');
    assert.ok(isCompareBestReceiptMessage(bestRes.content));
    assert.ok(isExportReceiptMessage(bestRes.content));

    const bestId = bestRes.content.match(/#chanakya-output=([0-9a-f-]{36})/i)?.[1];
    const bestText = await readDocxText(await fs.readFile((await outputs.get('u-mariya', bestId)).path));
    assert.match(bestText, /Consolidated Local AI/);
    assert.match(bestText, /Docker isolates services/);
    assert.doesNotMatch(bestText, /Hi mariya/i, 'greetings stripped even if model added one');
    assert.doesNotMatch(bestText, /Would you like me to/i);

    // Immediate follow-up "save as html" after compare-best reuses the synthesized best document!
    const cachedBest = getRecentSynthesizedExport('u-mariya', 'conv-best', substantive.length);
    assert.ok(cachedBest && cachedBest.includes('Consolidated Local AI'));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
