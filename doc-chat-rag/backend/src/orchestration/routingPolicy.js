/**
 * @module orchestration/routingPolicy
 * @description Query-based dynamic model routing.
 *
 *   analysis (queryAnalyzer signals) ─► 8 normalised features ─► 0-100 complexity score (weighted)
 *        ─► task type ─► task policy (model roles, min/max mode) ─► execution mode FAST | SMART | MULTI | EXPERT
 *        ─► routing decision (strict JSON schema) ─► resolveRoutingDecision(registry) ─► installed Ollama models
 *
 * Execution modes (never more models than the mode allows; the judge/verifier never runs in FAST):
 *   FAST    exactly one model (primary or light), no verification, no judge
 *   SMART   one specialist; an independent verification only when the request needs it
 *   MULTI   two specialists analyse independently; outputs are compared; one synthesis (no separate judge)
 *   EXPERT  at most three generation models; independent analysis, cross-verification, one synthesis
 *
 * Models are named by ROLE in the decision (primary_model, technical_model, reasoning_model, light_model) and
 * resolved against what Ollama reports as installed, healthy, completion-capable and fitting the machine. Embedding
 * models can never be resolved for generation. Task policies are initial defaults, overridable with
 * ROUTER_POLICY_OVERRIDES; the score weights with ROUTER_FEATURE_WEIGHTS; thresholds with ROUTER_*_MAX.
 */
import { getOrchestrationConfig, getRoutingConfig } from './config.js';
import { matchesTag } from '../intelligence/modelRoles.js';

export const EXECUTION_MODES = Object.freeze({ FAST: 'FAST', SMART: 'SMART', MULTI: 'MULTI', EXPERT: 'EXPERT' });
const MODE_ORDER = ['FAST', 'SMART', 'MULTI', 'EXPERT'];
const MODE_COMPLEXITY = Object.freeze({ FAST: 'low', SMART: 'medium', MULTI: 'high', EXPERT: 'very_high' });
export const MODEL_ROLES = Object.freeze(['primary_model', 'technical_model', 'reasoning_model', 'light_model']);

/** Initial feature weights (sum 100). */
export const DEFAULT_FEATURE_WEIGHTS = Object.freeze({
  reasoningDepth: 20,
  subtasks: 15,
  technicalComplexity: 15,
  multipleDomains: 10,
  comparison: 10,
  contextDependency: 10,
  architecture: 10,
  verification: 10,
});
export const FEATURE_KEYS = Object.freeze(Object.keys(DEFAULT_FEATURE_WEIGHTS));

/**
 * Initial task policies: which model roles serve a task (in order of preference) and the band of execution modes
 * the task may use. The score picks the mode inside [minMode, maxMode]; the mode decides how many of `models` run.
 */
export const DEFAULT_TASK_POLICIES = Object.freeze({
  conversation: { models: ['primary_model'], minMode: 'FAST', maxMode: 'FAST' },
  general_knowledge: { models: ['primary_model'], minMode: 'FAST', maxMode: 'SMART' },
  explanation: { models: ['primary_model'], minMode: 'FAST', maxMode: 'SMART' },
  technical_explanation: { models: ['primary_model', 'technical_model'], minMode: 'SMART', maxMode: 'MULTI' },
  simple_coding: { models: ['primary_model'], minMode: 'FAST', maxMode: 'SMART' },
  debugging: { models: ['primary_model', 'technical_model', 'reasoning_model'], minMode: 'SMART', maxMode: 'EXPERT' },
  advanced_coding: { models: ['primary_model', 'technical_model', 'reasoning_model'], minMode: 'MULTI', maxMode: 'EXPERT' },
  arithmetic: { models: ['primary_model'], minMode: 'FAST', maxMode: 'FAST' },
  advanced_math: { models: ['reasoning_model', 'technical_model'], minMode: 'SMART', maxMode: 'MULTI' },
  complex_reasoning: { models: ['reasoning_model', 'technical_model', 'primary_model'], minMode: 'SMART', maxMode: 'EXPERT' },
  comparison: { models: ['primary_model', 'technical_model'], minMode: 'SMART', maxMode: 'MULTI' },
  multi_option_decision: { models: ['primary_model', 'technical_model', 'reasoning_model'], minMode: 'MULTI', maxMode: 'EXPERT' },
  technical_architecture: { models: ['primary_model', 'technical_model', 'reasoning_model'], minMode: 'MULTI', maxMode: 'EXPERT' },
  enterprise_architecture: { models: ['primary_model', 'technical_model', 'reasoning_model'], minMode: 'EXPERT', maxMode: 'EXPERT' },
  extraction: { models: ['light_model', 'primary_model'], minMode: 'FAST', maxMode: 'FAST' },
  short_summary: { models: ['light_model', 'primary_model'], minMode: 'FAST', maxMode: 'FAST' },
  summarization: { models: ['primary_model'], minMode: 'FAST', maxMode: 'SMART' },
  document_qa: { models: ['primary_model'], minMode: 'FAST', maxMode: 'SMART' },
  document_analysis: { models: ['primary_model', 'technical_model', 'reasoning_model'], minMode: 'MULTI', maxMode: 'EXPERT' },
  data_analysis: { models: ['primary_model', 'reasoning_model'], minMode: 'SMART', maxMode: 'MULTI' },
  memory_retrieval: { models: ['primary_model'], minMode: 'FAST', maxMode: 'FAST' },
  current_information: { models: ['primary_model'], minMode: 'FAST', maxMode: 'SMART' },
  tool_action: { models: ['primary_model'], minMode: 'FAST', maxMode: 'FAST', delegate: 'tools' },
  document_generation: { models: ['primary_model'], minMode: 'FAST', maxMode: 'FAST', delegate: 'document-engine' },
});
export const TASK_TYPES = Object.freeze(Object.keys(DEFAULT_TASK_POLICIES));

// ---- signals that the analyzer does not already extract --------------------------------------------------------
const ARCH_FACETS =
  /\b(?:architect(?:ure|ural)?|system\s+design|microservices?|monolith(?:ic)?|distributed|scal(?:able|ability|ing)|high[- ]availability|fault[- ]toleran\w*|multi[- ]tenan\w*|event[- ](?:driven|flow|sourcing)|message\s+(?:queue|broker)|kafka|load[- ]balanc\w*|sharding|replication|disaster\s+recovery|data\s+model(?:ling|ing)?|schema(?:\s+design)?|database\s+design|er\s+diagram|rbac|role[- ]based\s+access(?:\s+control)?|access\s+control|permissions?\s+model|infrastructure|kubernetes|deployment\s+(?:strategy|architecture|topology)|migration\s+(?:plan|strategy)|api\s+gateway|caching\s+(?:layer|strategy)|cqrs|service\s+mesh|tenancy|failover|observability|security\s+architecture|roll[- ]?out\s+(?:plan|strategy)|(?:\d+|phased|staged|multi)[- ](?:step|phase|stage)\s+(?:roll[- ]?out|migration)|migrat(?:e|ing|ion)\s+(?:our|the|from|an?)\s+(?:\w+\s+){0,2}(?:authentication|auth|platform|system|infrastructure|architecture|monolith|services?|database|stack))\b/gi;
const ENTERPRISE = /\b(?:enterprise|organi[sz]ation[- ]wide|multi[- ]tenan\w*|compliance|governance|regulat\w+|fintech|banking|soc\s*2|gdpr|hipaa|iso\s*27001|sla|company[- ]wide|\d{2,}[- ](?:developer|engineer|person)s?\s+team)\b/i;
const DESIGN_VERB = /\b(?:design|architect|plan|propose|blueprint|model|structure|lay\s+out|define)\b/i;
const EVALUATE_VERB = /\b(?:evaluate|assess|review|recommend|compare|choose|decide)\b/i;
const TECH_TERMS =
  /\b(?:dns|tcp|udp|ip|http|https|tls|ssl|api|rest|graphql|grpc|websockets?|server-sent\s+events|database|sql|nosql|postgres(?:ql)?|mysql|mongodb|cassandra|redis|elasticsearch|sqlite|index(?:es|ing)?|cach(?:e|ing)|kernel|threads?|process(?:es)?|virtual\s+memory|memory\s+management|garbage\s+collect\w*|compiler|interpreter|runtime|containers?|docker|kubernetes|cloud|servers?|network(?:ing)?|protocols?|encryption|hashing|jwt|oauth|authentication|authori[sz]ation|algorithms?|data\s+structures?|machine\s+learning|neural\s+networks?|llms?|embeddings?|vectors?|rag|transformers?|operating\s+systems?|cpu|gpu|latency|throughput|concurrency|async\w*|load\s+balanc\w*|microservices?|queues?|streaming|big[- ]o|recursion|pointers?|virtuali[sz]ation|firewall|vpn|blockchain|tokens?)\b/gi;
const SUMMARY = /\b(?:summari[sz]e|summary|tl;?dr|key\s+points|gist|in\s+brief|briefly\s+(?:explain|describe)|short\s+summary)\b/i;
const EXTRACT =
  /\b(?:extract|pull\s+out|list\s+(?:all\s+)?(?:the\s+)?(?:names|emails?|dates|numbers|entities|keywords|phone\s+numbers|urls|amounts)|find\s+all\s+(?:the\s+)?(?:names|emails?|dates|numbers|urls)|parse\s+(?:the\s+)?(?:fields|values)|convert\s+(?:this|the|following)\s+(?:text|list|data)\s+(?:to|into)\s+(?:json|csv|a\s+table)|classify\s+(?:this|these|the\s+following))\b/i;
const STEP_BY_STEP = /\b(?:step[- ]by[- ]step|prove|derive|show\s+(?:your|the)\s+(?:work|steps)|reason\s+(?:about|through)|minimum|maximum|optimal|deduce|infer|logic(?:al)?\s+(?:puzzle|reasoning))\b/i;
const TAMIL = /[஀-௿]/;
// "Fix the memory leak …", "why does this crash" — a bug report even when the analyzer saw no coding task verb.
const BUG_FIX = /\b(?:fix|debug|troubleshoot|memory\s+leak|race\s+condition|deadlock|crash(?:es|ing)?|bug|stack\s*trace|exception)\b/i;
// Study plans and courses name technologies without being a system design ("a 4-week plan to learn Kubernetes").
const LEARNING = /\b(?:study\s+plan|learning\s+(?:plan|path|roadmap)|(?:plan|roadmap)\s+(?:for|to)\s+learn\w*|learn(?:ing)?\s+\w+\s+in\s+\d+|curriculum|syllabus|course\s+outline|for\s+beginners)\b/i;

const clamp01 = (n) => Math.max(0, Math.min(1, Number.isFinite(n) ? n : 0));
const distinct = (re, text) => new Set((String(text || '').match(re) || []).map((s) => s.toLowerCase().replace(/\s+/g, ' '))).size;

/** Number of enumerated facets ("services, data model, event flow, … and a migration plan"). */
function facetCount(text) {
  const s = String(text || '');
  const afterColon = s.includes(':') ? s.slice(s.indexOf(':') + 1) : s;
  const commas = (afterColon.match(/,/g) || []).length;
  const numbered = (s.match(/(?:^|\s)\(?\d\)\s|(?:^|\n)\s*(?:[-*•]|\d+[.)])\s+/g) || []).length;
  return Math.max(commas >= 2 ? commas + 1 : 0, numbered);
}

/**
 * Text cues the analyzer does not already extract. Counts and booleans only: the analysis (which is cached and
 * reported) never has to carry the query text.
 */
export function extractRoutingCues(query = '') {
  const text = String(query || '');
  return {
    techTerms: distinct(TECH_TERMS, text),
    archFacets: distinct(ARCH_FACETS, text),
    enterprise: ENTERPRISE.test(text),
    designVerb: DESIGN_VERB.test(text),
    evaluateVerb: EVALUATE_VERB.test(text),
    facets: facetCount(text),
    tamil: TAMIL.test(text),
    summary: SUMMARY.test(text),
    extract: EXTRACT.test(text),
    stepByStep: STEP_BY_STEP.test(text),
    bugFix: BUG_FIX.test(text),
    learning: LEARNING.test(text),
    chars: text.length,
  };
}

/**
 * The eight routing features, each normalised to 0..1, from the analyzer's signals and the text cues.
 * Not a length heuristic: word count never contributes on its own.
 */
export function extractRoutingFeatures(analysis, query = '', context = {}) {
  const a = analysis || {};
  const s = a.signals || {};
  const cues = query ? extractRoutingCues(query) : a.routingCues || extractRoutingCues('');
  const tasks = a.codingTasks || [];
  const { techTerms, archFacets, enterprise, designVerb, facets } = cues;
  const steps = Number(a.estimatedSteps) || 1;

  const reasoningDepth = clamp01(
    Math.max(
      a.mathDifficulty === 'reasoning' ? 0.9 : 0,
      s.deepAnalysis ? 0.7 : 0,
      a.decision && a.options >= 2 ? 0.7 : a.decision ? 0.5 : 0,
      cues.stepByStep ? 0.6 : 0,
      tasks.some((k) => ['debugging', 'modification', 'repo_analysis', 'feature'].includes(k)) ? 0.6 : 0,
      s.explanatory ? 0.35 : 0,
      a.mathDifficulty === 'basic' ? 0.3 : 0,
      a.reasoningRequired ? 0.3 : 0,
    ) + (s.deepAnalysis && (a.decision || a.mathRequired) ? 0.1 : 0),
  );

  const subtasks = clamp01((steps - 1) / 4 + Math.max(0, facets - 2) * 0.1);

  const codingWeight = tasks.length
    ? Math.max(
        ...tasks.map((k) => ({ feature: 1, modification: 0.9, repo_analysis: 0.9, debugging: 0.7, refactoring: 0.7, review: 0.65, testing: 0.6, generation: 0.45, explanation: 0.3 })[k] || 0.4),
      ) + 0.1 * (tasks.length - 1)
    : 0;
  const technicalComplexity = clamp01(
    Math.max(codingWeight, Math.min(0.6, techTerms * 0.2)) +
      (s.hasCode ? 0.1 : 0) +
      (s.stackTrace ? 0.15 : 0) +
      (tasks.length && techTerms >= 2 ? 0.1 : 0),
  );

  const domains = [
    a.codingRequired,
    a.mathRequired,
    a.documentsRequired || a.dataAnalysis,
    a.freshnessRequired,
    ['finance', 'legal', 'medical'].includes(a.domain) || s.highStakes,
    archFacets >= 1 || enterprise,
    a.toolRequired,
  ].filter(Boolean).length;
  const multipleDomains = clamp01((domains - 1) / 2);

  const comparison = clamp01(
    Math.max(a.options >= 3 ? 1 : 0, a.options === 2 ? 0.75 : 0, a.comparison ? 0.6 : 0, a.decision ? 0.4 : 0),
  );

  const docCount = Number(context.documentCount) || 0;
  const contextDependency = clamp01(
    Math.max(
      a.documentComparison ? 1 : 0,
      a.dataAnalysis ? 0.8 : 0,
      a.documentsRequired && docCount > 1 ? 0.7 : 0,
      a.documentsRequired ? 0.5 : 0,
      a.freshnessRequired ? 0.5 : 0,
      s.conversationMemory || s.personalMemory ? 0.5 : 0,
      (a.ambiguity || 0) >= 4 ? 0.3 : 0,
    ),
  );

  const architecture = clamp01(
    (archFacets === 0 ? 0 : designVerb || cues.evaluateVerb ? 0.45 + 0.15 * (archFacets - 1) : 0.2 * archFacets) +
      (enterprise && archFacets ? 0.25 : 0),
  );

  const verification = clamp01(
    Math.max(
      s.verifyAsk ? 1 : 0,
      s.highStakes ? 0.7 : 0,
      a.accuracyRequirement === 'high' ? 0.5 : 0,
      a.mathDifficulty === 'reasoning' ? 0.5 : 0,
    ),
  );

  return {
    features: {
      reasoningDepth: round2(reasoningDepth),
      subtasks: round2(subtasks),
      technicalComplexity: round2(technicalComplexity),
      multipleDomains: round2(multipleDomains),
      comparison: round2(comparison),
      contextDependency: round2(contextDependency),
      architecture: round2(architecture),
      verification: round2(verification),
    },
    cues,
  };
}

const round2 = (n) => Math.round(n * 100) / 100;

/** Weights from config, re-normalised so they always sum to 100. Unknown or invalid keys are ignored. */
export function resolveWeights(overrides = null) {
  const w = { ...DEFAULT_FEATURE_WEIGHTS };
  if (overrides && typeof overrides === 'object')
    for (const k of FEATURE_KEYS) if (Number.isFinite(Number(overrides[k])) && Number(overrides[k]) >= 0) w[k] = Number(overrides[k]);
  const total = Object.values(w).reduce((a, b) => a + b, 0);
  if (!(total > 0)) return { ...DEFAULT_FEATURE_WEIGHTS };
  return Object.fromEntries(Object.entries(w).map(([k, v]) => [k, (v * 100) / total]));
}

// ---- complexity classifier interface ----------------------------------------------------------------------------
/**
 * A complexity classifier maps the normalised features to a 0-100 score:
 *   { name: string, classify(features, { weights }) → { score: number, contributions?: object, confidence?: number } }
 * The rule-based classifier is the default. A future trained classifier (e.g. a small logistic model exported to
 * JSON) can be installed with setComplexityClassifier(); its output is validated and the rules are used whenever it
 * fails or returns something malformed.
 */
export const ruleBasedClassifier = Object.freeze({
  name: 'rules',
  classify(features, { weights = DEFAULT_FEATURE_WEIGHTS } = {}) {
    const contributions = {};
    let score = 0;
    for (const k of FEATURE_KEYS) {
      contributions[k] = round2(clamp01(features[k]) * (weights[k] || 0));
      score += contributions[k];
    }
    return { score: Math.round(Math.max(0, Math.min(100, score))), contributions, confidence: 0.8 };
  },
});

let activeClassifier = ruleBasedClassifier;
export function setComplexityClassifier(classifier) {
  if (classifier === null) {
    activeClassifier = ruleBasedClassifier;
    return;
  }
  if (!classifier || typeof classifier.classify !== 'function' || typeof classifier.name !== 'string')
    throw new TypeError('A complexity classifier needs a name and a classify(features) function.');
  activeClassifier = classifier;
}
export const getComplexityClassifier = () => activeClassifier;

function scoreFeatures(features, weights) {
  if (activeClassifier !== ruleBasedClassifier) {
    try {
      const out = activeClassifier.classify(features, { weights });
      const score = Number(out?.score);
      if (Number.isFinite(score) && score >= 0 && score <= 100)
        return { ...ruleBasedClassifier.classify(features, { weights }), score: Math.round(score), classifier: activeClassifier.name, confidence: Number(out.confidence) || 0.7 };
    } catch {
      /* fall through to the rules */
    }
    return { ...ruleBasedClassifier.classify(features, { weights }), classifier: 'rules', classifierFallback: activeClassifier.name };
  }
  return { ...ruleBasedClassifier.classify(features, { weights }), classifier: 'rules' };
}

export function modeForScore(score, thresholds = getRoutingConfig().thresholds) {
  const n = Number(score) || 0;
  if (n <= thresholds.fastMax) return 'FAST';
  if (n <= thresholds.smartMax) return 'SMART';
  if (n <= thresholds.multiMax) return 'MULTI';
  return 'EXPERT';
}

const modeIndex = (m) => Math.max(0, MODE_ORDER.indexOf(m));
const clampMode = (mode, min, max) => MODE_ORDER[Math.min(modeIndex(max), Math.max(modeIndex(min), modeIndex(mode)))];
/** Lowest score that falls in `mode` (used when a task policy lifts the mode). */
const modeFloor = (mode, t) => ({ FAST: 0, SMART: t.fastMax + 1, MULTI: t.smartMax + 1, EXPERT: t.multiMax + 1 })[mode];
const modeCeil = (mode, t) => ({ FAST: t.fastMax, SMART: t.smartMax, MULTI: t.multiMax, EXPERT: 100 })[mode];

// ---- task type ----------------------------------------------------------------------------------------------------
/** The task category a request belongs to (drives the policy). Ordered from most to least specific. */
export function detectTaskType(analysis, cues = {}) {
  const a = analysis || {};
  const s = a.signals || {};
  const tasks = a.codingTasks || [];
  // A text classifier's tool guess (e.g. "passes a pole … platform" read as a repair request) does not outrank a
  // clear multi-step maths problem: real computer actions never reach the router (the chat route skips it).
  if (a.toolRequired && !(a.mathRequired && ['reasoning', 'basic'].includes(a.mathDifficulty))) return 'tool_action';
  if (a.documentGeneration) return 'document_generation';
  if (s.greeting || a.domain === 'conversation') return 'conversation';
  if ((s.personalMemory || s.conversationMemory) && !a.documentsRequired && !a.codingRequired) return 'memory_retrieval';
  const archDesign = cues.archFacets >= 1 && !cues.learning && (cues.designVerb || cues.evaluateVerb || s.deepAnalysis);
  if (archDesign && cues.enterprise && (cues.archFacets >= 2 || cues.facets >= 3)) return 'enterprise_architecture';
  if (archDesign && !s.definitional && (cues.archFacets >= 2 || cues.designVerb)) return 'technical_architecture';
  if (a.codingRequired) {
    const change = tasks.some((k) => ['feature', 'repo_analysis'].includes(k));
    // One bug with a short snippet is debugging (one model); a fix that also needs tests, a root-cause
    // investigation or several coordinated changes is advanced coding (Qwen3.5 + Qwen3 14B).
    const steps = Number(a.estimatedSteps) || 1;
    const multiPart = tasks.length >= 3 || steps >= 4 || (tasks.length >= 2 && (s.deepAnalysis || cues.techTerms >= 2));
    if (change || (multiPart && tasks.some((k) => ['modification', 'debugging', 'testing', 'refactoring'].includes(k)))) return 'advanced_coding';
    if (tasks.some((k) => ['debugging', 'review', 'refactoring', 'testing', 'modification'].includes(k)) || (cues.bugFix && (s.hasCode || s.stackTrace))) return 'debugging';
    return 'simple_coding';
  }
  if (a.dataAnalysis) return 'data_analysis';
  if (a.documentComparison || (a.documentsRequired && s.deepAnalysis)) return 'document_analysis';
  if (cues.extract && !a.documentComparison) return 'extraction';
  if (cues.summary) return !a.documentsRequired && (cues.chars || 0) <= 2500 ? 'short_summary' : 'summarization';
  if (a.documentsRequired) return 'document_qa';
  if (a.mathDifficulty === 'arithmetic') return 'arithmetic';
  if (a.mathRequired && a.mathDifficulty === 'reasoning') return 'advanced_math';
  if (a.mathRequired && a.mathDifficulty === 'basic') return (a.estimatedSteps || 1) >= 2 || cues.stepByStep ? 'advanced_math' : 'arithmetic';
  if ((a.comparison || a.options >= 2) && ((a.options >= 2 && a.decision) || a.options >= 3)) return 'multi_option_decision';
  if (a.comparison || a.options >= 2) return 'comparison';
  if (s.deepAnalysis || cues.stepByStep || (a.decision && (s.highStakes || (a.estimatedSteps || 1) >= 2))) return 'complex_reasoning';
  if (a.freshnessRequired) return 'current_information';
  if ((s.explanatory || s.definitional) && cues.techTerms >= 1 && !s.definitional) return 'technical_explanation';
  if (s.explanatory) return 'explanation';
  return 'general_knowledge';
}

/** Task policies with ROUTER_POLICY_OVERRIDES applied (validated: unknown roles/modes are ignored). */
export function getTaskPolicies(overrides = getRoutingConfig().policyOverrides) {
  const out = {};
  for (const [task, base] of Object.entries(DEFAULT_TASK_POLICIES)) {
    const o = overrides && typeof overrides[task] === 'object' ? overrides[task] : {};
    const models = Array.isArray(o.models) ? o.models.filter((r) => MODEL_ROLES.includes(r)) : [];
    out[task] = {
      ...base,
      models: models.length ? [...new Set(models)].slice(0, 3) : [...base.models],
      minMode: MODE_ORDER.includes(String(o.minMode).toUpperCase()) ? String(o.minMode).toUpperCase() : base.minMode,
      maxMode: MODE_ORDER.includes(String(o.maxMode).toUpperCase()) ? String(o.maxMode).toUpperCase() : base.maxMode,
    };
    if (modeIndex(out[task].minMode) > modeIndex(out[task].maxMode)) out[task].maxMode = out[task].minMode;
  }
  return out;
}

function needsSmartVerification(analysis, features, taskType, routingCfg) {
  if (routingCfg.smartVerification === 'off') return false;
  if (routingCfg.smartVerification === 'always') return true;
  if (['advanced_math', 'complex_reasoning', 'data_analysis'].includes(taskType)) return true;
  if (taskType === 'debugging' && analysis.accuracyRequirement === 'high') return true;
  return features.verification >= 0.7;
}

/** Verifier role for an author role: a different model family, the reasoning model first. */
function verifierRoleFor(authorRole) {
  return authorRole === 'reasoning_model' ? 'primary_model' : 'reasoning_model';
}

function reasonFor(taskType, mode, score, policy, liftedBy) {
  const label = taskType.replace(/_/g, ' ');
  const base = `${label[0].toUpperCase()}${label.slice(1)}`;
  const how = { FAST: 'one model', SMART: 'one specialist', MULTI: 'two specialists', EXPERT: 'up to three specialists with cross-verification' }[mode];
  return `${base}: score ${score} → ${mode.toLowerCase()} (${how})${liftedBy ? `; ${liftedBy}` : ''}.`.slice(0, 200);
}

/**
 * The routing decision for an analysed query (pure; no I/O). Shape (validated by validateRoutingDecision):
 * { intent, domain, task_type, complexity_score, raw_score, complexity, execution_mode, selected_models,
 *   verifier_model, synthesis_model, verification_required, judge_required, features, contributions, reason,
 *   classifier, confidence, language, policy }
 */
export function decideRouting(analysis, query = '', context = {}) {
  const cfg = context.cfg || getOrchestrationConfig();
  const r = cfg.routing || getRoutingConfig();
  const { features, cues } = extractRoutingFeatures(analysis, query, context);
  const weights = resolveWeights(r.weights);
  const scored = scoreFeatures(features, weights);
  const taskType = detectTaskType(analysis, cues);
  const policies = getTaskPolicies(r.policyOverrides);
  const policy = policies[taskType] || policies.general_knowledge;
  let maxMode = policy.maxMode;
  let lifted = null;
  // Multi-model execution switched off (MULTI_MODEL_ENABLED=false / ANSWER_MERGE=off): one model, no verification.
  if (cfg.multiModel === false && modeIndex(maxMode) > modeIndex('SMART')) {
    maxMode = 'SMART';
    lifted = 'multi-model execution disabled';
  }
  const scoreMode = modeForScore(scored.score, r.thresholds);
  const mode = clampMode(scoreMode, modeIndex(policy.minMode) > modeIndex(maxMode) ? maxMode : policy.minMode, maxMode);
  let score = scored.score;
  if (mode !== scoreMode) {
    score = Math.min(modeCeil(mode, r.thresholds), Math.max(modeFloor(mode, r.thresholds), score));
    lifted ||= modeIndex(mode) > modeIndex(scoreMode) ? `${taskType.replace(/_/g, ' ')} needs at least ${mode.toLowerCase()}` : `${taskType.replace(/_/g, ' ')} needs no more than ${mode.toLowerCase()}`;
  }
  const n = r.modelsPerMode[mode] || 1;
  const selected = policy.models.slice(0, n);
  // MULTI/EXPERT need distinct roles; pad from the other generation roles in a sensible order.
  for (const role of ['primary_model', 'technical_model', 'reasoning_model']) if (selected.length < n && !selected.includes(role)) selected.push(role);
  const verification =
    mode === 'EXPERT' ? true : mode === 'SMART' && cfg.multiModel !== false ? needsSmartVerification(analysis, features, taskType, r) : false;
  const verifier = !verification
    ? null
    : mode === 'EXPERT'
      ? selected.includes('reasoning_model') ? 'reasoning_model' : selected[selected.length - 1]
      : verifierRoleFor(selected[0]);
  const pool = [...new Set([...selected, verifier].filter(Boolean))];
  const synthesis = mode === 'FAST' || (mode === 'SMART' && !verification)
    ? selected[0]
    : pool.includes('primary_model')
      ? 'primary_model'
      : pool.includes('technical_model')
        ? 'technical_model'
        : selected[0];
  return {
    intent: analysis?.intent || 'answer',
    domain: analysis?.domain || 'general',
    task_type: taskType,
    complexity_score: score,
    raw_score: scored.score,
    complexity: MODE_COMPLEXITY[mode],
    execution_mode: mode.toLowerCase(),
    selected_models: selected,
    verifier_model: verifier,
    synthesis_model: synthesis,
    verification_required: Boolean(verification),
    judge_required: mode === 'EXPERT',
    features,
    contributions: scored.contributions,
    reason: reasonFor(taskType, mode, score, policy, lifted),
    classifier: scored.classifier,
    confidence: Math.round((Number(analysis?.confidence) || scored.confidence || 0.7) * 100) / 100,
    language: cues.tamil ? 'ta' : 'en',
    policy: { minMode: policy.minMode, maxMode, delegate: policy.delegate || null },
  };
}

// ---- strict schema ----------------------------------------------------------------------------------------------
const DECISION_KEYS = new Set([
  'intent', 'domain', 'task_type', 'complexity_score', 'raw_score', 'complexity', 'execution_mode', 'selected_models',
  'verifier_model', 'synthesis_model', 'verification_required', 'judge_required', 'features', 'contributions', 'reason',
  'classifier', 'confidence', 'language', 'policy', 'query_id', 'fallback',
]);
const MODE_LIMITS = Object.freeze({ fast: [1, 1], smart: [1, 1], multi: [2, 2], expert: [2, 3] });

/**
 * Strictly validate a routing decision (ours or one produced by a model). Returns { ok, errors, value }.
 * Rejects unknown keys, unknown roles, embedding roles, out-of-range scores, mode/model-count mismatches and a
 * judge or verifier in FAST mode.
 */
export function validateRoutingDecision(d) {
  const errors = [];
  if (!d || typeof d !== 'object' || Array.isArray(d)) return { ok: false, errors: ['decision must be an object'], value: null };
  for (const k of Object.keys(d)) if (!DECISION_KEYS.has(k)) errors.push(`unknown key ${k}`);
  const str = (k, max = 80) => {
    if (typeof d[k] !== 'string' || !d[k].trim() || d[k].length > max) errors.push(`${k} must be a non-empty string (<= ${max})`);
  };
  str('intent');
  str('domain');
  str('reason', 240);
  if (!TASK_TYPES.includes(d.task_type)) errors.push('task_type is not a known task');
  if (!Number.isInteger(d.complexity_score) || d.complexity_score < 0 || d.complexity_score > 100) errors.push('complexity_score must be an integer 0-100');
  if (!['low', 'medium', 'high', 'very_high'].includes(d.complexity)) errors.push('complexity must be low|medium|high|very_high');
  const limits = MODE_LIMITS[d.execution_mode];
  if (!limits) errors.push('execution_mode must be fast|smart|multi|expert');
  if (!Array.isArray(d.selected_models) || !d.selected_models.length) errors.push('selected_models must be a non-empty array');
  else {
    if (d.selected_models.some((m) => !MODEL_ROLES.includes(m))) errors.push('selected_models contains an unknown or non-generation role');
    if (new Set(d.selected_models).size !== d.selected_models.length) errors.push('selected_models must be unique');
    if (limits && (d.selected_models.length < limits[0] || d.selected_models.length > limits[1]))
      errors.push(`${d.execution_mode} mode needs ${limits[0]}-${limits[1]} selected models`);
  }
  if (typeof d.verification_required !== 'boolean') errors.push('verification_required must be boolean');
  if (d.verifier_model !== null && d.verifier_model !== undefined && !MODEL_ROLES.includes(d.verifier_model)) errors.push('verifier_model must be a generation role or null');
  if (d.synthesis_model !== null && d.synthesis_model !== undefined && !MODEL_ROLES.includes(d.synthesis_model)) errors.push('synthesis_model must be a generation role or null');
  if (d.execution_mode === 'fast' && (d.verification_required || d.judge_required || d.verifier_model)) errors.push('fast mode never verifies or judges');
  if (d.execution_mode === 'multi' && d.judge_required) errors.push('multi mode has no separate judge');
  if (d.verification_required && !d.verifier_model) errors.push('verification_required needs a verifier_model');
  if (d.features !== undefined) {
    if (!d.features || typeof d.features !== 'object') errors.push('features must be an object');
    else for (const [k, v] of Object.entries(d.features)) if (!FEATURE_KEYS.includes(k) || !(Number(v) >= 0 && Number(v) <= 1)) errors.push(`feature ${k} must be a known feature in 0..1`);
  }
  return { ok: errors.length === 0, errors, value: errors.length ? null : d };
}

/** Parse untrusted routing JSON (e.g. from a model); null unless it passes the strict schema. */
export function parseRoutingDecision(raw) {
  let obj = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  const { ok, value } = validateRoutingDecision(obj);
  return ok ? value : null;
}

/** Decision used when routing itself fails: the primary model, alone. */
export function fallbackRoutingDecision(error) {
  return {
    intent: 'answer',
    domain: 'general',
    task_type: 'general_knowledge',
    complexity_score: 0,
    raw_score: 0,
    complexity: 'low',
    execution_mode: 'fast',
    selected_models: ['primary_model'],
    verifier_model: null,
    synthesis_model: 'primary_model',
    verification_required: false,
    judge_required: false,
    reason: 'Router fallback: answered by the primary model.',
    classifier: 'fallback',
    confidence: 0,
    language: 'en',
    policy: { minMode: 'FAST', maxMode: 'FAST', delegate: null },
    fallback: String(error?.message || error || 'routing failed').slice(0, 160),
  };
}

/** Internal mode name (FAST…) of a decision. */
export const decisionMode = (decision) => String(decision?.execution_mode || 'fast').toUpperCase();
export const modeAllowsMultipleModels = (mode) => ['SMART', 'MULTI', 'EXPERT'].includes(String(mode || '').toUpperCase());

// ---- model resolution -------------------------------------------------------------------------------------------
const FALLBACK_ROLES = Object.freeze({
  primary_model: ['technical_model', 'light_model', 'reasoning_model'],
  technical_model: ['primary_model', 'reasoning_model'],
  reasoning_model: ['technical_model', 'primary_model'],
  light_model: ['primary_model'],
});

const usable = (entry) => Boolean(entry && entry.completion && !entry.embedding && entry.healthy !== false);

/**
 * The installed model for a role: a configured tag (exact Ollama name or alias), else an installed model of the
 * role's family. Only completion-capable, healthy, non-embedding models qualify; fitting models are preferred.
 */
export function resolveRoleModel(registry, role, { routing = getRoutingConfig(), exclude = [] } = {}) {
  const def = routing.roles?.[role];
  if (!def) return null;
  const models = (registry?.models || []).filter((m) => usable(m) && !exclude.includes(m.id));
  const ranked = [...models].sort((x, y) => Number(y.fitsMemory !== false) - Number(x.fitsMemory !== false));
  for (const tag of def.tags) {
    const hit = ranked.find((m) => m.id === tag || matchesTag(m.id, tag));
    if (hit) return hit.id;
  }
  const family = ranked.find((m) => def.family.test(m.id));
  return family ? family.id : null;
}

/** Friendly label for an installed model id ("Qwen3.5 9B"), falling back to a shortened tag. */
export function modelLabel(id, routing = getRoutingConfig()) {
  if (!id) return null;
  for (const def of Object.values(routing.roles || {})) if (def.tags.some((t) => t === id || matchesTag(id, t)) || def.family.test(id)) return def.label;
  return String(id).replace(/^hf\.co\/[^/]+\//, '').replace(/-GGUF/i, '').replace(/:latest$/, '');
}

/**
 * Map a decision's roles to installed models. Keeps every mode inside its model budget, prefers distinct models
 * for MULTI/EXPERT, and records why a fallback was used.
 * @returns {{ mode, models: string[], roles: object, verifier: string|null, synthesizer: string|null,
 *            allowed: string[], fallbacks: string[], verification: 'required'|'not_required'|'unavailable' }}
 */
export function resolveRoutingDecision(decision, registry, { routing = getRoutingConfig() } = {}) {
  const mode = decisionMode(decision);
  const fallbacks = [];
  const roles = {};
  const resolve = (role, exclude = []) => {
    const direct = resolveRoleModel(registry, role, { routing, exclude });
    if (direct) return direct;
    for (const alt of FALLBACK_ROLES[role] || []) {
      const id = resolveRoleModel(registry, alt, { routing, exclude });
      if (id) {
        fallbacks.push(`${role} unavailable → ${alt}`);
        return id;
      }
    }
    return null;
  };
  const models = [];
  for (const role of decision.selected_models || []) {
    // MULTI/EXPERT want independent models: a role that resolves to an already-chosen model tries its alternatives.
    let id = resolve(role, mode === 'MULTI' || mode === 'EXPERT' ? models : []);
    if (!id && models.length) {
      fallbacks.push(`${role}: no further distinct model installed`);
      continue;
    }
    if (!id) continue;
    roles[role] = id;
    if (!models.includes(id)) models.push(id);
  }
  if (!models.length) {
    // Nothing matched any role: any healthy completion model (never an embedding model).
    const any = (registry?.models || []).find((m) => usable(m) && m.fitsMemory !== false) || (registry?.models || []).find(usable);
    if (any) {
      models.push(any.id);
      fallbacks.push('no configured role installed → first available chat model');
    }
  }
  let verifier = null;
  let verification = decision.verification_required ? 'required' : 'not_required';
  if (decision.verification_required && decision.verifier_model) {
    const author = models[0];
    const pool = mode === 'EXPERT' ? models : [];
    verifier = roles[decision.verifier_model] && roles[decision.verifier_model] !== author ? roles[decision.verifier_model] : null;
    if (!verifier) {
      const candidate = resolve(decision.verifier_model, [author]);
      verifier = candidate && candidate !== author && (mode !== 'EXPERT' || pool.includes(candidate) || models.length < (routing.modelsPerMode.EXPERT || 3)) ? candidate : null;
    }
    if (!verifier && mode === 'EXPERT') verifier = models.find((id) => id !== author) || null;
    if (!verifier) {
      verification = 'unavailable';
      fallbacks.push('no independent verifier model installed');
    } else roles.verifier = verifier;
  }
  const allowed = [...new Set([...models, verifier].filter(Boolean))];
  const synthRole = decision.synthesis_model;
  let synthesizer = synthRole && roles[synthRole] ? roles[synthRole] : null;
  if (!synthesizer && synthRole) {
    const cand = resolveRoleModel(registry, synthRole, { routing });
    if (cand && allowed.includes(cand)) synthesizer = cand;
  }
  if (!synthesizer) synthesizer = allowed.find((id) => /qwen3\.5/i.test(id)) || models[0] || null;
  return { mode, models, roles, verifier, synthesizer, allowed, fallbacks, verification };
}

/** Compact, UI/telemetry-safe view (no query text). */
export function publicRoutingDecision(decision, resolution = null) {
  if (!decision) return null;
  return {
    mode: decisionMode(decision),
    score: decision.complexity_score,
    complexity: decision.complexity,
    taskType: decision.task_type,
    intent: decision.intent,
    domain: decision.domain,
    selectedRoles: decision.selected_models,
    verificationRequired: decision.verification_required,
    judgeRequired: decision.judge_required,
    reason: decision.reason,
    ...(decision.fallback ? { fallback: decision.fallback } : {}),
    ...(resolution
      ? {
          selectedModels: resolution.allowed,
          verifier: resolution.verifier,
          synthesizer: resolution.synthesizer,
          resolutionFallbacks: resolution.fallbacks,
        }
      : {}),
  };
}
