/**
 * Multi-model router for the coding agent.
 *
 * Two roles, resolved only from models that Ollama reports as installed (/api/tags + /api/show):
 *   - reasoner (Qwen3 8B preferred): requirements analysis, planning, task decomposition,
 *     failure analysis and code review. Advisory text only; it never calls tools.
 *   - coder (Qwen2.5-Coder 14B preferred): code generation, patches, debugging, refactoring,
 *     tests. The only role that proposes tool actions.
 *
 * Nothing is assumed installed: a preferred tag that is missing falls back to the best
 * installed match, and a missing reasoner degrades to single-model mode (coder does all).
 */

export const STAGE_ROLES = Object.freeze({
  scan: 'system',
  classify: 'system',
  plan: 'reasoner',
  implement: 'coder',
  patch: 'coder',
  review: 'reasoner',
  test: 'system',
  analyse: 'reasoner',
  correct: 'coder',
  verify: 'system',
});

const CODER = /coder|codellama|starcoder|codestral|codegemma|devstral/i;
// Qwen3 general models (not qwen3-coder, not embedding/vl variants), including HuggingFace GGUF tags.
const QWEN3 = /^(?:hf\.co\/[^/]+\/)?(?:qwen[_-])?qwen3(?![-.]?coder)(?![-.]?(?:embedding|vl))(?:[:.-]|$)/i;
const OTHER_REASONERS = /^(?:hf\.co\/[^/]+\/)?(?:deepseek-r1|qwq|phi4-reasoning|magistral|gpt-oss)(?:[:.-]|$)/i;
const NON_CHAT = /embed|bge|nomic|minilm|whisper|llava|vision|-vl\b/i;

/** Parameter count in billions from Ollama metadata ("8.2B") or the tag (":14b"). */
export function parameterBillions(model) {
  const declared = String(model?.parameterSize || '').match(/^([\d.]+)\s*([BM])$/i);
  if (declared) return Number(declared[1]) / (declared[2].toUpperCase() === 'M' ? 1000 : 1);
  const tag = String(model?.id || '').match(/[:-]([\d.]+)b\b/i);
  return tag ? Number(tag[1]) : null;
}

const has = (model, capability) =>
  Array.isArray(model?.capabilities) && model.capabilities.includes(capability);

/** Which roles one installed model can serve, and how well (higher is better). */
export function classifyModel(model) {
  const id = String(model?.id || '');
  const family = String(model?.family || '');
  const usable = id && model?.local !== false && !NON_CHAT.test(id) && has(model, 'completion');
  if (!usable) return { coder: 0, reasoner: 0 };
  const size = parameterBillions(model) || 0;
  const coder = CODER.test(`${id} ${family}`)
    ? has(model, 'tools')
      ? 100 + (/qwen2\.5-coder/i.test(id) ? 20 : 0) - Math.abs(size - 14)
      : 0
    : 0;
  let reasoner = 0;
  if (QWEN3.test(id)) reasoner = 100 - Math.abs(size - 8) * 2;
  else if (OTHER_REASONERS.test(id) || has(model, 'thinking')) reasoner = 60 - Math.abs(size - 8);
  // A 30B+ reasoner next to a 14B coder cannot share a consumer GPU; rank it low.
  if (reasoner && size > 20) reasoner -= 40;
  return { coder: Math.max(0, coder), reasoner: Math.max(0, reasoner) };
}

const matchTag = (models, tag) =>
  tag && models.find((item) => item.id === tag || item.id === `${tag}:latest`);

/**
 * Resolve the reasoner and coder for a task.
 * @param {object[]} models installed local models (discoverCodingModels().models)
 * @param {{coder?:string, reasoner?:string, preferredCoder?:string, preferredReasoner?:string}} choice
 *   coder/reasoner: explicit UI choice ('auto' or a tag; reasoner may be 'off').
 */
export function resolveModelRoles(models, choice = {}) {
  const installed = (Array.isArray(models) ? models : []).filter((m) => m && m.id);
  const ranked = installed.map((model) => ({ model, score: classifyModel(model) }));
  const best = (role) =>
    ranked
      .filter((item) => item.score[role] > 0)
      .sort((a, b) => b.score[role] - a.score[role] || (b.model.size || 0) - (a.model.size || 0))[0]
      ?.model;
  const reasons = [];

  let coder = null;
  if (choice.coder && choice.coder !== 'auto') {
    coder = matchTag(installed, choice.coder);
    if (!coder) reasons.push(`Selected coder ${choice.coder} is not installed.`);
    else if (!has(coder, 'tools'))
      (reasons.push(`${coder.id} has no tool support; it cannot act as the coder.`),
        (coder = null));
  }
  coder ||= matchTag(installed, choice.preferredCoder);
  if (coder && !has(coder, 'tools')) coder = null;
  coder ||= best('coder') || installed.find((m) => has(m, 'tools') && has(m, 'completion')) || null;

  let reasoner = null;
  let mode = 'dual';
  if (choice.reasoner === 'off' || (!choice.reasoner && choice.preferredReasoner === 'off')) {
    mode = 'single';
    reasons.push('Reasoning model turned off: the coder plans and analyses on its own.');
  } else {
    if (choice.reasoner && choice.reasoner !== 'auto') {
      reasoner = matchTag(installed, choice.reasoner);
      if (!reasoner) reasons.push(`Selected reasoning model ${choice.reasoner} is not installed.`);
    }
    reasoner ||= matchTag(installed, choice.preferredReasoner);
    if (reasoner && !has(reasoner, 'completion')) reasoner = null;
    reasoner ||= best('reasoner') || null;
    if (reasoner && coder && reasoner.id === coder.id) reasoner = null;
    if (!reasoner) {
      mode = 'single';
      reasons.push(
        'No separate reasoning model is installed (run "ollama pull qwen3:8b"); the coder works alone.',
      );
    }
  }
  if (!coder) reasons.push('No installed model supports tools; install qwen2.5-coder:14b.');
  const summary = (m) =>
    m && {
      id: m.id,
      family: m.family || null,
      parameterSize: m.parameterSize || (parameterBillions(m) ? `${parameterBillions(m)}B` : null),
      size: m.size || 0,
      contextWindow: m.contextWindow || null,
      thinking: has(m, 'thinking'),
    };
  return {
    mode: coder ? mode : 'unavailable',
    coder: summary(coder),
    reasoner: mode === 'dual' ? summary(reasoner) : null,
    reasons,
    stages: STAGE_ROLES,
    candidates: {
      coder: ranked.filter((i) => i.score.coder > 0).map((i) => i.model.id),
      reasoner: ranked.filter((i) => i.score.reasoner > 0).map((i) => i.model.id),
    },
  };
}

/** Model tag that runs a pipeline stage, given resolved roles. */
export function modelForStage(roles, stage) {
  const role = STAGE_ROLES[stage];
  if (role === 'reasoner') return roles?.reasoner?.id || null;
  if (role === 'coder') return roles?.coder?.id || null;
  return null;
}
