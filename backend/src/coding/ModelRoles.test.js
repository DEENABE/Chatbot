import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyModel,
  modelForStage,
  parameterBillions,
  resolveModelRoles,
} from './ModelRoles.js';

const model = (id, extra = {}) => ({
  id,
  family: extra.family || id.split(':')[0],
  capabilities: ['completion', 'tools'],
  local: true,
  ...extra,
});
const coder14 = model('qwen2.5-coder:14b', { parameterSize: '14.8B', family: 'qwen2' });
const coder7 = model('qwen2.5-coder:7b', { parameterSize: '7.6B', family: 'qwen2' });
const qwen3 = model('qwen3:8b', {
  parameterSize: '8.2B',
  family: 'qwen3',
  capabilities: ['completion', 'tools', 'thinking'],
});
const llama = model('llama3.1:8b', { parameterSize: '8.0B', family: 'llama' });
const embed = model('nomic-embed-text:latest', { capabilities: ['embedding'] });

test('parameter size comes from Ollama metadata or the tag', () => {
  assert.equal(parameterBillions(coder14), 14.8);
  assert.equal(parameterBillions({ id: 'qwen3:8b' }), 8);
  assert.equal(parameterBillions({ id: 'x', parameterSize: '600M' }), 0.6);
  assert.equal(parameterBillions({ id: 'mystery' }), null);
});

test('installed Qwen3 8B reasons and Qwen2.5-Coder 14B codes', () => {
  const roles = resolveModelRoles([llama, coder7, qwen3, coder14, embed]);
  assert.equal(roles.mode, 'dual');
  assert.equal(roles.coder.id, 'qwen2.5-coder:14b');
  assert.equal(roles.reasoner.id, 'qwen3:8b');
  assert.equal(roles.reasoner.thinking, true);
  assert.equal(modelForStage(roles, 'plan'), 'qwen3:8b');
  assert.equal(modelForStage(roles, 'analyse'), 'qwen3:8b');
  assert.equal(modelForStage(roles, 'implement'), 'qwen2.5-coder:14b');
  assert.equal(modelForStage(roles, 'test'), null);
});

test('nothing is assumed installed: missing reasoner degrades to single-model mode', () => {
  const roles = resolveModelRoles([coder14, llama], { preferredReasoner: 'qwen3:8b' });
  assert.equal(roles.mode, 'single');
  assert.equal(roles.reasoner, null);
  assert.equal(roles.coder.id, 'qwen2.5-coder:14b');
  assert.match(roles.reasons.join(' '), /ollama pull qwen3:8b/);
});

test('explicit choices are honoured only when installed and capable', () => {
  let roles = resolveModelRoles([coder14, coder7, qwen3], { coder: 'qwen2.5-coder:7b' });
  assert.equal(roles.coder.id, 'qwen2.5-coder:7b');
  roles = resolveModelRoles([coder14, qwen3], { coder: 'deepseek-coder:33b' });
  assert.equal(roles.coder.id, 'qwen2.5-coder:14b');
  assert.match(roles.reasons[0], /not installed/);
  roles = resolveModelRoles([coder14, qwen3], { reasoner: 'off' });
  assert.equal(roles.mode, 'single');
  assert.equal(roles.reasoner, null);
  roles = resolveModelRoles([coder14, qwen3], { preferredReasoner: 'qwen3' });
  assert.equal(roles.reasoner.id, 'qwen3:8b');
});

test('qwen3-coder and embedding models are never picked as the reasoner', () => {
  const qwen3coder = model('qwen3-coder:30b', { parameterSize: '30.5B' });
  assert.equal(classifyModel(qwen3coder).reasoner, 0);
  assert.ok(classifyModel(qwen3coder).coder > 0);
  assert.deepEqual(classifyModel(embed), { coder: 0, reasoner: 0 });
  const roles = resolveModelRoles([qwen3coder, embed]);
  assert.equal(roles.coder.id, 'qwen3-coder:30b');
  assert.equal(roles.mode, 'single');
});

test('no tools-capable model means the agent is unavailable', () => {
  const roles = resolveModelRoles([embed, { ...qwen3, capabilities: ['completion'] }]);
  assert.equal(roles.mode, 'unavailable');
  assert.equal(roles.coder, null);
});

test('HuggingFace Q5_K_M tags resolve cleanly for dual-model coding and preferredReasoner=off works', () => {
  const hfQwen3 = model('hf.co/Qwen/Qwen3-14B-GGUF:Q5_K_M', {
    parameterSize: '14.8B',
    family: 'qwen3',
    capabilities: ['completion', 'tools', 'thinking'],
  });
  const hfDeepseek = model('hf.co/bartowski/DeepSeek-R1-Distill-Qwen-14B-GGUF:Q5_K_M', {
    parameterSize: '14.8B',
    family: 'qwen2',
    capabilities: ['completion', 'tools', 'thinking'],
  });
  assert.ok(classifyModel(hfQwen3).reasoner > 0);
  assert.ok(classifyModel(hfDeepseek).reasoner > 0);
  const dual = resolveModelRoles([hfQwen3, hfDeepseek, embed], {
    preferredCoder: hfQwen3.id,
    preferredReasoner: hfDeepseek.id,
  });
  assert.equal(dual.mode, 'dual');
  assert.equal(dual.coder.id, hfQwen3.id);
  assert.equal(dual.reasoner.id, hfDeepseek.id);
  const single = resolveModelRoles([hfQwen3, hfDeepseek], {
    preferredCoder: hfQwen3.id,
    preferredReasoner: 'off',
  });
  assert.equal(single.mode, 'single');
  assert.equal(single.reasoner, null);
});
