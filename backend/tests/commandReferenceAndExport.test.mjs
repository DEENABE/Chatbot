// Regression tests for two routing bugs:
//  1. Conversational format requests ("give to word format", "output as pdf") must produce a file, not plain chat.
//  2. A command cited as an example or test ("\"open notepad\" போன்ற ... வருகிறதா") must never be executed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.APP_DATA_PATH = fs.mkdtempSync(path.join(os.tmpdir(), 'cmdref-'));

const { computerTask } = await import('../src/orchestrator/ComputerTaskPolicy.js');
const { appLaunchTask } = await import('../src/orchestrator/AppLaunchTask.js');
const { commandReference } = await import('../src/orchestrator/CommandReference.js');
const { routeAnswerExport } = await import('../src/docintel/agent.js');
const { detectFileTask } = await import('../src/fileagent/intent.js');
const { classifyFileIntent } = await import('../src/docintel/intents.js');
const { createHybridRouter } = await import('../src/router/services/hybridRouter.js');

// ---- Bug 1 ----------------------------------------------------------------------------------------------------------
const FORMAT_REQUESTS = [
  ['this query response give to word format', 'docx'],
  ['otherwise give to pdf format', 'pdf'],
  ['give in word document', 'docx'],
  ['output as pdf', 'pdf'],
  ['send as docx', 'docx'],
  ['above response give to pdf format', 'pdf'],
  ['give it as markdown', 'md'],
];
for (const [message, output] of FORMAT_REQUESTS)
  test(`"${message}" exports the previous answer as ${output}`, () => {
    assert.equal(routeAnswerExport(message)?.output, output);
    assert.equal(routeAnswerExport(message)?.action, 'export');
    assert.equal(computerTask(message), null, 'never a desktop task');
  });

test('conversational format requests are file tasks when documents are attached', () => {
  assert.deepEqual(detectFileTask('otherwise give to pdf format', { hasTextAttachments: true }), {
    kind: 'convert',
    format: 'pdf',
  });
  assert.deepEqual(detectFileTask('output as pdf', { hasTextAttachments: true }), {
    kind: 'convert',
    format: 'pdf',
  });
  assert.equal(
    classifyFileIntent('this query response give to word format', { documents: 1 }),
    'EXPORT',
  );
  // Existing behaviour kept: a create/give-me request is still a report.
  assert.equal(
    detectFileTask('give me this in excel', { hasTextAttachments: true }).kind,
    'report',
  );
});

test('ordinary messages with "give"/"send"/"output" are not export requests', () => {
  for (const message of [
    'give me a detailed explanation of photosynthesis',
    'send an email to my manager',
    'what is the output of this code',
    'give an example of a pdf parser in python',
  ])
    assert.equal(routeAnswerExport(message), null, message);
});

// ---- Bug 2 ----------------------------------------------------------------------------------------------------------
const CITED = [
  `"open notepad" போன்ற நேரடிக் கட்டளைகளுக்கு source: 'heuristic' மற்றும் svmMs: 0 வருகிறதா எனப் பார்க்கவும்`,
  'open notepad போன்ற கட்டளைகள் heuristic ஆக வருமா?',
  'check if "open notepad" returns source heuristic',
  'commands like open notepad should go through the heuristic, for example',
  'check whether open calculator is routed correctly',
  "I typed 'close chrome' and nothing happened, why?",
];
for (const message of CITED)
  test(`cited command is not executed: ${message.slice(0, 50)}`, () => {
    assert.ok(commandReference(message), 'recognised as a reference');
    assert.equal(computerTask(message), null, 'no computer tools admitted');
    assert.equal(appLaunchTask(message), null, 'no app launch');
  });

test('genuine commands still run', () => {
  assert.deepEqual(appLaunchTask('open notepad'), {
    tool: 'app',
    action: 'openApp',
    params: { query: 'notepad' },
  });
  for (const message of [
    'open notepad',
    '"open notepad"',
    'open chrome and check if youtube loads',
    'type "open the door" in notepad',
    'close chrome',
    'install vlc',
    'search google for weather',
    'turn on dark mode',
    'open notepad and type hello',
  ]) {
    assert.equal(commandReference(message), false, message);
    assert.ok(computerTask(message), message);
  }
});

test('hybrid router labels a cited command as a question, not APP_CONTROL', async () => {
  const router = createHybridRouter({
    config: () => ({
      mode: 'hybrid',
      log: false,
      thresholdOverrides: {},
      qwen: { enabled: false },
    }),
  });
  const result = await router.route(CITED[0]);
  assert.equal(result.intent, 'GENERAL_CHAT');
  assert.ok(result.reasons.includes('command-reference'));
  assert.equal((await router.route('open notepad')).intent, 'APP_CONTROL');
});
