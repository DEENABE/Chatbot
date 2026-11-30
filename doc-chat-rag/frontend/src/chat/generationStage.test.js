import test from 'node:test';
import assert from 'node:assert/strict';
import { advanceStage, stageLabel } from './generationStage.js';

test('stage labels: Receiving → Thinking → Generating, long stages say Still thinking / Almost done', () => {
  assert.equal(stageLabel('receiving', 0), 'Receiving');
  assert.equal(stageLabel('thinking', 1000), 'Thinking');
  assert.equal(stageLabel('thinking', 9000), 'Still thinking');
  assert.equal(stageLabel('thinking', 30000), 'Almost done');
  assert.equal(stageLabel('generating', 2000), 'Generating');
  assert.equal(stageLabel('generating', 25000), 'Almost done');
  assert.equal(stageLabel('waiting', 0), 'Waiting for your other chat to finish');
  assert.equal(stageLabel(null, 0), null);
});

test('labels never contain a model name or an internal step', () => {
  for (const stage of ['receiving', 'waiting', 'thinking', 'generating'])
    for (const ms of [0, 10000, 60000])
      assert.doesNotMatch(stageLabel(stage, ms), /qwen|gemma|deepseek|phi|model|agent|candidate|retriev/i);
});

test('stages only move forward', () => {
  assert.equal(advanceStage('receiving', 'thinking'), 'thinking');
  assert.equal(advanceStage('thinking', 'generating'), 'generating');
  assert.equal(advanceStage('generating', 'thinking'), 'generating');
  assert.equal(advanceStage('receiving', 'waiting'), 'waiting');
  assert.equal(advanceStage('waiting', 'thinking'), 'thinking');
  assert.equal(advanceStage('thinking', 'waiting'), 'thinking');
  assert.equal(advanceStage('thinking', 'bogus'), 'thinking');
});
