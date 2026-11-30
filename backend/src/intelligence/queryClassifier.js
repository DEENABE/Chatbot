/**
 * Intelligent query classification for chat.
 *
 * This EXTENDS the existing routers instead of replacing them:
 *   - docqa/queryRouter.js still decides DOCUMENT / GENERAL / HYBRID / FOLLOW_UP for chats with uploads, using
 *     evidence from the documents. When it has a decision, that decision is kept here unchanged.
 *   - services/intentRouter.js still decides the agent and whether computer tools are admitted. This module is only
 *     used on the tool-free General route and can never grant tools.
 *
 * What it adds is the category of everything else (teaching, coding, summarisation, calculation, conversion,
 * personal/project knowledge, follow-up without uploads), the complexity, which context the answer needs, and
 * the answer strategy (one model, or two candidates merged). Rules only: synchronous, no model call. An optional
 * model tie-break (see refineCategory) is used only below the confidence threshold and only when enabled.
 */
import { ANSWER_MODES, QUERY_TYPES as DOC_TYPES } from '../docqa/queryRouter.js';
import { computeDeterministic } from './deterministic.js';
import {
  LLM_CONCEPT_DISTINCTION,
  TEACHING_REACTION,
  TEACHING_REQUEST,
  isLlmTopic,
  isTechnicalTeachingQuery,
} from './teaching.js';
import {
  COMPLEXITY_LEVELS,
  estimateQueryComplexity,
} from '../optimization/QueryComplexityEstimator.js';
import { isFeatureEnabled } from '../optimization/config.js';

export const QUERY_CATEGORIES = Object.freeze({
  GENERAL: 'GENERAL_QUERY',
  DOCUMENT: 'DOCUMENT_QUERY',
  HYBRID: 'HYBRID_QUERY',
  FOLLOW_UP: 'FOLLOW_UP_QUERY',
  TEACHING: 'TEACHING_QUERY',
  KNOWLEDGE: 'KNOWLEDGE_QUERY',
  CODING: 'CODING_QUERY',
  SUMMARIZATION: 'SUMMARIZATION_QUERY',
  CALCULATION: 'CALCULATION_QUERY',
  CONVERSION: 'CONVERSION_QUERY',
});
const C = QUERY_CATEGORIES;

export const COMPLEXITY = Object.freeze({ SIMPLE: 'simple', MEDIUM: 'medium', COMPLEX: 'complex' });

const num = (name, fallback) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};
/** Below this confidence the rules are considered inconclusive (optional model tie-break may run). */
export const confidenceThreshold = () => num('QUERY_CLASSIFIER_MIN_CONFIDENCE', 0.6);

const CODE_FENCE = /```/;
const STACK_TRACE =
  /\b(?:Traceback \(most recent call last\)|TypeError|ReferenceError|SyntaxError|NullPointerException|Exception in thread|at [\w$.]+ \([^)]*:\d+:\d+\)|error\s+(?:TS|CS)\d+|segmentation fault)\b/;
const CODING =
  /\b(?:write|create|implement|build|generate|fix|debug|refactor|optimi[sz]e|review|convert)\b[^.?!]{0,60}\b(?:code|function|method|class|script|program|regex|regular expression|query|sql|api|endpoint|component|unit tests?|algorithm|module|snippet)\b|\b(?:in|using|with)\s+(?:python|javascript|typescript|java|c\+\+|c#|go|golang|rust|php|ruby|kotlin|swift|bash|powershell|sql)\b|\b(?:compile|runtime|syntax) error\b|\bstack ?trace\b/i;
const SUMMARIZATION =
  /\b(?:summari[sz]e|summary|summarise|tl;?dr|key (?:points|takeaways)|main points|in brief|briefly|condense|gist)\b/i;
const CONVERSION_FORMAT =
  /\bconvert\b[^.?!]{0,80}\b(?:to|into)\s+(?:json|csv|xml|yaml|markdown|table|html|bullet points?|a list)\b/i;
// The person asks about themselves, their saved preferences or their project ("what do you know about me",
// "what did I tell you about my project", "remind me what my stack is").
const KNOWLEDGE =
  /\b(?:what (?:do|did) (?:you|u) (?:know|remember) about (?:me|my)|what did i (?:tell|say)|do you remember|remind me|my (?:preferences?|profile|project|stack|tech stack|architecture|setup|notes)|our (?:project|architecture|stack|codebase|decisions?))\b/i;
// A short message that only makes sense after the previous answer.
const FOLLOW_UP =
  /^(?:and|also|but|so|then|ok(?:ay)?|what about|how about|why|why not|how so|really|more|continue|go on|elaborate|explain (?:that|it|this|again|more|further)|explain the (?:first|second|third|fourth|fifth|last|next|previous) (?:point|step|one|part|example)|(?:the )?(?:first|second|third|fourth|fifth|last) (?:point|step|one|part|example)|give (?:me )?(?:another|more) examples?|another example|can you (?:simplify|elaborate|expand)|simpler|shorter|in (?:tamil|english|tanglish|hindi)|same (?:for|with)|what does that mean|example\??$)/i;
const BACK_REFERENCE =
  /\b(?:you (?:said|mentioned|wrote)|your (?:previous|last|earlier) (?:answer|reply|point)|the (?:above|previous|last) (?:answer|point|step|example|code)|that (?:point|step|example|code|answer))\b/i;
const REASONING =
  /\b(?:compare|comparison|contrast|versus|vs\.?|pros and cons|trade-?offs?|advantages and disadvantages|analy[sz]e|analysis|evaluate|assess|critique|justify|prove|derive|why (?:does|do|is|are|did|would)|what would happen|implications?|design (?:a|an|the)|architect|strategy|plan for|step[- ]by[- ]step reasoning|root cause|which is better|should i)\b/i;

const words = (text) => (String(text).match(/[\p{L}\p{N}']+/gu) || []).length;

export function estimateComplexity(message, context = {}) {
  if (isFeatureEnabled('complexityEstimator')) {
    return estimateQueryComplexity({ message, ...context }).legacyLevel;
  }
  const text = String(message || '');
  const count = words(text);
  const questions = (text.match(/\?/g) || []).length;
  const reasoning = REASONING.test(text);
  const listed = (text.match(/(?:^|\n)\s*(?:\d+[.)]|[-*•])\s+/g) || []).length;
  if ((reasoning && count >= 8) || count > 80 || questions >= 3 || listed >= 3)
    return COMPLEXITY.COMPLEX;
  if (count <= 12 && questions <= 1 && !reasoning) return COMPLEXITY.SIMPLE;
  return COMPLEXITY.MEDIUM;
}

const hasHistory = (history) =>
  Array.isArray(history) &&
  history.some((item) => item?.role === 'assistant' && String(item.content || '').trim());

/** Map the document router's decision (when there is one) onto the shared categories. */
function fromDocumentRoute(documentRoute) {
  if (!documentRoute) return null;
  if (documentRoute.type === DOC_TYPES.FOLLOW_UP)
    return {
      category: C.FOLLOW_UP,
      answerMode: documentRoute.mode,
      confidence: documentRoute.confidence ?? 0.8,
    };
  if (documentRoute.mode === ANSWER_MODES.DOCUMENT)
    return { category: C.DOCUMENT, answerMode: ANSWER_MODES.DOCUMENT, confidence: documentRoute.confidence ?? 0.8 };
  if (documentRoute.mode === ANSWER_MODES.HYBRID)
    return { category: C.HYBRID, answerMode: ANSWER_MODES.HYBRID, confidence: documentRoute.confidence ?? 0.7 };
  // GENERAL from the document router: the uploads are irrelevant; classify the message on its own below.
  return null;
}

/**
 * @param {object} input
 * @param {string} input.message
 * @param {Array} [input.history] - earlier turns of this conversation only.
 * @param {object|null} [input.documentRoute] - the docqa routeQuery() decision, when the chat has uploads.
 * @param {boolean} [input.wantsKnowledge] - the person asked for their workspace documents by name.
 * @param {boolean} [input.hasAttachments] - documents are in scope for this turn.
 * @param {object|null} [input.intentHint] - accepted hybrid-router intent ({intent, confidence}); used only when
 *   the rules below find nothing more specific than the default GENERAL category.
 * @returns {{category:string, complexity:string, confidence:number, basis:string, needsHistory:boolean,
 *   needsMemory:boolean, needsDocuments:boolean, computed:object|null, teaching:boolean, answerMode?:string}}
 */
export function classifyQuery({
  message = '',
  history = [],
  documentRoute = null,
  wantsKnowledge = false,
  hasAttachments = false,
  intentHint = null,
} = {}) {
  const text = String(message || '').trim();
  const detailedComplexity = isFeatureEnabled('complexityEstimator')
    ? estimateQueryComplexity({ message: text, history, hasAttachments })
    : null;
  const complexity = detailedComplexity ? detailedComplexity.legacyLevel : estimateComplexity(text);
  const followable = hasHistory(history);
  const base = {
    complexity,
    complexityTier:
      detailedComplexity?.level ||
      (complexity === COMPLEXITY.SIMPLE
        ? COMPLEXITY_LEVELS.SIMPLE
        : complexity === COMPLEXITY.COMPLEX
          ? COMPLEXITY_LEVELS.COMPLEX
          : COMPLEXITY_LEVELS.NORMAL),
    complexityScore: detailedComplexity?.score ?? null,
    isHighRisk: detailedComplexity?.isHighRisk ?? false,
    needsHistory: followable,
    needsMemory: false,
    needsDocuments: false,
    computed: null,
    teaching: false,
  };
  const out = (fields) => ({ ...base, ...fields });

  const doc = fromDocumentRoute(documentRoute);
  if (doc)
    return out({
      ...doc,
      basis: `document-router:${documentRoute.basis || documentRoute.type}`,
      needsDocuments: doc.answerMode !== ANSWER_MODES.GENERAL,
      needsHistory: followable || doc.category === C.FOLLOW_UP,
      // A document summary is still a document answer; the flag lets the prompt ask for structure.
      summarization: SUMMARIZATION.test(text),
    });
  if (hasAttachments || wantsKnowledge)
    return out({
      category: C.DOCUMENT,
      confidence: 0.75,
      basis: wantsKnowledge ? 'keyword:knowledge-base' : 'attachments',
      needsDocuments: true,
    });

  const computed = computeDeterministic(text);
  if (computed)
    return out({
      category: computed.kind === 'conversion' ? C.CONVERSION : C.CALCULATION,
      confidence: 0.95,
      basis: `deterministic:${computed.kind}`,
      computed,
      complexity: COMPLEXITY.SIMPLE,
    });
  if (CONVERSION_FORMAT.test(text))
    return out({ category: C.CONVERSION, confidence: 0.75, basis: 'keyword:format-conversion' });

  const shortMessage = words(text) <= 8;
  const teachingFollowUp = followable && lastTurnWasTeaching(history, text) && TEACHING_REACTION.test(text);
  if (followable && ((shortMessage && FOLLOW_UP.test(text)) || BACK_REFERENCE.test(text) || teachingFollowUp))
    return out({
      category: C.FOLLOW_UP,
      confidence: BACK_REFERENCE.test(text) ? 0.85 : 0.78,
      basis: teachingFollowUp ? 'keyword:teaching-reaction' : 'keyword:follow-up',
      needsHistory: true,
      // A follow-up of a lesson keeps teaching ("explain the second point again", "simpler", "puriyala").
      teaching: TEACHING_REQUEST.test(text) || teachingFollowUp || lastTurnWasTeaching(history, text),
    });

  if (CODE_FENCE.test(text) || STACK_TRACE.test(text) || CODING.test(text)) {
    // "Explain this code" is teaching about code; "write/fix code" is a coding task.
    const explain = /\b(?:explain|what does|how does|teach|understand)\b/i.test(text) && !/\b(?:write|fix|debug|implement|refactor)\b/i.test(text);
    return out({
      category: explain ? C.TEACHING : C.CODING,
      confidence: CODE_FENCE.test(text) || STACK_TRACE.test(text) ? 0.9 : 0.75,
      basis: CODE_FENCE.test(text) ? 'code-block' : STACK_TRACE.test(text) ? 'stack-trace' : 'keyword:coding',
      teaching: explain,
    });
  }
  if (KNOWLEDGE.test(text))
    return out({ category: C.KNOWLEDGE, confidence: 0.8, basis: 'keyword:personal-knowledge', needsMemory: true });
  if (SUMMARIZATION.test(text))
    return out({ category: C.SUMMARIZATION, confidence: 0.7, basis: 'keyword:summarize', needsHistory: followable });
  if (TEACHING_REQUEST.test(text) || isTechnicalTeachingQuery(text))
    return out({
      category: C.TEACHING,
      confidence: TEACHING_REQUEST.test(text) ? 0.75 : 0.78,
      basis: TEACHING_REQUEST.test(text) ? 'keyword:teaching' : 'keyword:technical-teaching',
      teaching: true,
    });
  const hinted = fromIntentHint(intentHint);
  if (hinted) return out(hinted);
  // A question about a concept ("what is recursion?") is general; answered plainly, not as a lesson.
  return out({
    category: C.GENERAL,
    confidence: /\?$|^(?:what|who|when|where|which|how|why|is|are|can|does|do)\b/i.test(text) ? 0.7 : 0.55,
    basis: 'default',
  });
}

/** Map an accepted hybrid-router intent onto a category (services: router/services/chatIntegration.planHint). */
function fromIntentHint(hint) {
  if (!hint?.intent || !(hint.confidence > 0)) return null;
  const confidence = Math.min(0.9, hint.confidence);
  const basis = `hybrid-router:${hint.intent.toLowerCase()}`;
  if (hint.intent === 'TEACHING') return { category: C.TEACHING, confidence, basis, teaching: true };
  if (hint.intent === 'CODING') return { category: C.CODING, confidence, basis };
  if (hint.intent === 'MEMORY') return { category: C.KNOWLEDGE, confidence, basis, needsMemory: true };
  return null;
}

function lastTurnWasTeaching(history, message = '') {
  // The client's history may already end with the current message; look at the turn before it.
  const last = [...(Array.isArray(history) ? history : [])]
    .reverse()
    .find((h) => h?.role === 'user' && String(h.content || '').trim() !== String(message).trim());
  const prev = String(last?.content || '');
  return !!last && (TEACHING_REQUEST.test(prev) || isTechnicalTeachingQuery(prev));
}

/**
 * Answer strategy for the classified query.
 *   simple  → one model;
 *   medium  → one model (the prompt asks for a self-check);
 *   complex → two independent candidates, a judge when they disagree, one synthesised answer.
 * Multi-model merging never runs for document, calculation, conversion or coding answers (evidence, deterministic
 * results or the coding pipeline are the right tools there), when reasoning effort is set to Low, or when
 * ANSWER_MERGE=off. ANSWER_MERGE=always merges every eligible category regardless of complexity (for testing).
 */
export function answerStrategy(classification, { thinking = true } = {}) {
  const setting = String(process.env.ANSWER_MERGE || 'auto').toLowerCase();
  if (setting === 'off' || thinking === false) return 'single';
  const eligible = [C.GENERAL, C.TEACHING, C.KNOWLEDGE, C.FOLLOW_UP].includes(classification.category);
  if (eligible) {
    if (setting === 'always') return 'merge';
    return classification.complexity === COMPLEXITY.COMPLEX ? 'merge' : 'single';
  }
  const docEligible = [C.DOCUMENT, C.HYBRID].includes(classification.category);
  const docSetting = String(process.env.DOC_ANSWER_MERGE || 'off').toLowerCase();
  if (docEligible && docSetting !== 'off') {
    if (docSetting === 'always') return 'merge';
    return classification.complexity === COMPLEXITY.COMPLEX ? 'merge' : 'single';
  }
  return 'single';
}

/** Prompt guidance for answer length and shape by complexity. */
export function lengthGuidance(classification) {
  if (classification.category === C.CALCULATION || classification.category === C.CONVERSION)
    return 'Answer in one or two sentences, stating the computed result first.';
  if (classification.complexity === COMPLEXITY.SIMPLE)
    return 'This is a simple question: answer directly and briefly (a few sentences) unless the person asks for more.';
  if (classification.complexity === COMPLEXITY.COMPLEX)
    return 'This is a complex question: answer thoroughly with clear structure (short headings or numbered points), state assumptions, and say plainly where you are uncertain.';
  return 'Answer with the detail the question needs, no more. Before finishing, check the answer for errors and unsupported claims.';
}

export function categoryGuidance(classification, message = '') {
  switch (classification.category) {
    case C.CODING:
      return 'CODING: Give working, complete code in fenced blocks with the language named, then a short explanation of how it works and how to run it. Point out assumptions and edge cases.';
    case C.SUMMARIZATION:
      return 'SUMMARY: Give a concise summary with the key points as bullets; do not add facts that were not in the material.';
    case C.KNOWLEDGE:
      return 'PERSONAL KNOWLEDGE: Answer only from the saved memory and profile supplied above. If nothing relevant is saved, say so plainly and do not guess.';
    case C.FOLLOW_UP:
      return 'FOLLOW-UP: This message continues the previous answer in this conversation. Resolve what "it", "that" or "the second point" refers to from the conversation before answering.';
    case C.CONVERSION:
      return classification.computed
        ? ''
        : 'CONVERSION: Convert exactly as asked and keep every value; do not drop or invent data.';
    default:
      if (classification.complexity !== COMPLEXITY.SIMPLE && message && isLlmTopic(message)) {
        return `${LLM_CONCEPT_DISTINCTION} Never invent mathematical formulas; prefer correctness and clarity over maximum detail.`;
      }
      return '';
  }
}

/**
 * Optional model tie-break for inconclusive rules (QUERY_CLASSIFIER_MODEL=on). Uses the lightweight classifier
 * role model with a short timeout; any failure keeps the rules' answer. Off by default: on a 6 GB GPU a second
 * model load before every uncertain message costs more than the misclassification it would prevent.
 */
export async function refineCategory(classification, { message, complete, timeoutMs = 4000 } = {}) {
  if (String(process.env.QUERY_CLASSIFIER_MODEL || 'off').toLowerCase() !== 'on') return classification;
  if (classification.confidence >= confidenceThreshold() || typeof complete !== 'function')
    return classification;
  if ([C.DOCUMENT, C.HYBRID, C.CALCULATION, C.CONVERSION].includes(classification.category))
    return classification;
  try {
    const result = await Promise.race([
      complete({
        system:
          'Classify the user message. Reply with JSON {"category": one of GENERAL_QUERY, TEACHING_QUERY, CODING_QUERY, SUMMARIZATION_QUERY, KNOWLEDGE_QUERY, FOLLOW_UP_QUERY}.',
        prompt: String(message || '').slice(0, 1000),
      }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), timeoutMs).unref?.()),
    ]);
    const category = result?.category;
    if (!Object.values(C).includes(category) || [C.DOCUMENT, C.HYBRID].includes(category))
      return classification;
    return {
      ...classification,
      category,
      confidence: Math.max(classification.confidence, 0.65),
      basis: `${classification.basis}+model`,
      teaching: category === C.TEACHING || classification.teaching,
      needsMemory: category === C.KNOWLEDGE || classification.needsMemory,
    };
  } catch {
    return classification;
  }
}
