/**
 * @module optimization/AdaptiveVerification
 * @description Adaptive verification controller replacing blind multi-model merging
 * on every medium/reasoning query with a 4-tier risk- and complexity-aware strategy:
 *
 *   - 'none'        : single model, zero verification overhead (SIMPLE, greetings, lookups, simple QA)
 *   - 'self_check'  : single model with brief inline verification guidance (NORMAL technical/analytical)
 *   - 'lightweight' : single model + zero-cost deterministic quality/citation/contradiction audit
 *                     (and optional single lightweight check only on high-risk low-confidence issues)
 *   - 'multi_model' : existing answerMerger pipeline ONLY for genuinely COMPLEX multi-factor
 *                     trade-off comparisons, VERY_COMPLEX reasoning, or explicit ANSWER_MERGE=always
 */
import { COMPLEXITY_LEVELS } from './QueryComplexityEstimator.js';
import { CANONICAL_INTENTS as I } from './IntentTaxonomy.js';
import { normalizeThinkingLevel } from '../services/thinkingLevel.js';

export const VERIFICATION_MODES = Object.freeze({
  NONE: 'none',
  SELF_CHECK: 'self_check',
  LIGHTWEIGHT: 'lightweight',
  MULTI_MODEL: 'multi_model',
});

const UNCERTAINTY_RE =
  /\b(?:i\s+am\s+not\s+sure|might\s+be\s+wrong|cannot\s+verify|contradict(?:s|ion)?|uncertain|possibly\s+incorrect)\b/i;

/**
 * Decide the verification level for a request before generation.
 *
 * @param {object} args
 * @param {string} args.intent
 * @param {string} args.complexity - SIMPLE | NORMAL | COMPLEX | VERY_COMPLEX
 * @param {object} [args.complexityFeatures]
 * @param {boolean} [args.isHighRisk=false]
 * @param {boolean} [args.thinking=true]
 * @param {boolean} [args.hasTools=false]
 * @param {boolean} [args.hasImages=false]
 * @param {boolean} [args.hasDocuments=false]
 * @param {boolean} [args.isLookupPrefix=false]
 * @param {string|null} [args.intelligenceCategory=null]
 * @param {object|null} [args.retrievalConfidence=null]
 * @returns {{
 *   mode: 'none'|'self_check'|'lightweight'|'multi_model',
 *   useAnswerMerger: boolean,
 *   reason: string,
 * }}
 */
export function decideVerificationMode({
  intent = I.GENERAL_QA,
  complexity = COMPLEXITY_LEVELS.NORMAL,
  complexityFeatures = {},
  isHighRisk = false,
  thinking = true,
  thinkingLevel = null,
  hasTools = false,
  hasImages = false,
  hasDocuments = false,
  isLookupPrefix = false,
  intelligenceCategory = null,
  retrievalConfidence = null,
} = {}) {
  const mergeEnv = String(process.env.ANSWER_MERGE || 'auto').toLowerCase();
  const effort = normalizeThinkingLevel(thinkingLevel, thinking === false ? 'low' : 'medium');

  // Never multi-model verify tools, vision, lookup tables, calculations, or Low thinking effort
  if (hasTools || hasImages || isLookupPrefix || intent === I.CALCULATION) {
    return {
      mode: isHighRisk ? VERIFICATION_MODES.LIGHTWEIGHT : VERIFICATION_MODES.NONE,
      useAnswerMerger: false,
      reason: hasTools ? 'tool-route' : 'single-pass-eligible',
    };
  }

  if (effort === 'low' || thinking === false) {
    return {
      mode: VERIFICATION_MODES.NONE,
      useAnswerMerger: false,
      reason: 'low-effort-preference',
    };
  }

  // Document QA / summaries: simple & normal queries stay single-model for low latency;
  // high (COMPLEX) & very high (VERY_COMPLEX) document/RAG questions use grounded multi-model ensemble
  // (controlled by DOC_ANSWER_MERGE=auto|always|off, default: auto) followed by ragOutlet citation verification.
  if (hasDocuments || [I.DOCUMENT_QA, I.DOCUMENT_SUMMARY, I.DOCUMENT_TRANSFORM, I.DOCUMENT_GENERATION].includes(intent)) {
    const lowConfidence = retrievalConfidence && retrievalConfidence.confidence < 0.55;
    const docMergeEnv = String(process.env.DOC_ANSWER_MERGE || 'auto').toLowerCase();
    const isComplexDoc =
      complexity === COMPLEXITY_LEVELS.VERY_COMPLEX || complexity === COMPLEXITY_LEVELS.COMPLEX;
    if (mergeEnv !== 'off' && docMergeEnv !== 'off' && (docMergeEnv === 'always' || isComplexDoc)) {
      return {
        mode: VERIFICATION_MODES.MULTI_MODEL,
        useAnswerMerger: true,
        grounded: true,
        reason:
          docMergeEnv === 'always'
            ? 'doc-merge-always'
            : lowConfidence
              ? 'doc-low-confidence-merge'
              : 'doc-complex-multi-model',
      };
    }
    return {
      mode:
        lowConfidence || isHighRisk || effort === 'high'
          ? VERIFICATION_MODES.LIGHTWEIGHT
          : VERIFICATION_MODES.SELF_CHECK,
      useAnswerMerger: false,
      grounded: true,
      reason: lowConfidence
        ? 'low-retrieval-confidence'
        : effort === 'high'
          ? 'high-effort-document-grounding'
          : 'document-grounding',
    };
  }

  const mergeEligibleCategory =
    !intelligenceCategory ||
    ['GENERAL_QUERY', 'TEACHING_QUERY', 'KNOWLEDGE_QUERY', 'FOLLOW_UP_QUERY', 'CODING_QUERY'].includes(
      intelligenceCategory,
    );

  if (mergeEnv === 'always' && mergeEligibleCategory && intent !== I.CODING) {
    return {
      mode: VERIFICATION_MODES.MULTI_MODEL,
      useAnswerMerger: true,
      reason: 'env-always',
    };
  }

  // Simple queries, conversations, memory lookups, translations -> single best model, zero merge overhead.
  // Explicit HIGH thinking level adds inline self-check on substantive SIMPLE queries.
  if (
    complexity === COMPLEXITY_LEVELS.SIMPLE ||
    [I.CONVERSATION, I.MEMORY_QA, I.TRANSLATION].includes(intent)
  ) {
    if (effort === 'high' && ![I.CONVERSATION, I.MEMORY_QA, I.TRANSLATION].includes(intent)) {
      return {
        mode: VERIFICATION_MODES.SELF_CHECK,
        useAnswerMerger: false,
        reason: 'high-effort-self-check',
      };
    }
    return {
      mode: VERIFICATION_MODES.NONE,
      useAnswerMerger: false,
      reason: 'simple-direct',
    };
  }

  // High (COMPLEX) & Very High (VERY_COMPLEX) queries -> multi-model panel (3+ models + intelligent synthesis).
  // Routine/Normal/Complex coding stays fast on the specialist coder; only VERY_COMPLEX architectural coding uses the panel.
  const codingAllowed = intent !== I.CODING || complexity === COMPLEXITY_LEVELS.VERY_COMPLEX;
  if (
    mergeEnv !== 'off' &&
    mergeEligibleCategory &&
    codingAllowed &&
    (complexity === COMPLEXITY_LEVELS.VERY_COMPLEX || complexity === COMPLEXITY_LEVELS.COMPLEX)
  ) {
    return {
      mode: VERIFICATION_MODES.MULTI_MODEL,
      useAnswerMerger: true,
      reason: isHighRisk
        ? 'high-risk-complex'
        : complexity === COMPLEXITY_LEVELS.VERY_COMPLEX
          ? 'very-complex-multi-model-panel'
          : 'complex-multi-model-panel',
    };
  }

  // Ambiguous, high-risk, or explicit HIGH thinking effort NORMAL queries -> lightweight verification
  if (complexityFeatures.ambiguity || isHighRisk || intent === I.WINDOWS_REPAIR || effort === 'high') {
    return {
      mode: VERIFICATION_MODES.LIGHTWEIGHT,
      useAnswerMerger: false,
      reason: isHighRisk ? 'high-risk' : effort === 'high' ? 'high-effort-lightweight' : 'ambiguous-or-repair',
    };
  }

  // Standard NORMAL queries -> single model with inline self-check
  return {
    mode: VERIFICATION_MODES.SELF_CHECK,
    useAnswerMerger: false,
    reason: 'normal-single-model',
  };
}

/**
 * Fast, zero-LLM deterministic post-generation audit for lightweight verification mode.
 * Checks for empty answers, hedging/contradiction cues, and invalid document citations.
 */
export function runLightweightAudit({ answer = '', sources = [], confidenceReport = null } = {}) {
  const text = String(answer || '').trim();
  const issues = [];

  if (!text) issues.push('empty-answer');
  if (UNCERTAINTY_RE.test(text)) issues.push('uncertainty-detected');

  if (sources.length) {
    const cited = [...text.matchAll(/\[Source\s+(\d+)\]/gi)].map((m) => Number(m[1]));
    const outOfRange = cited.filter((n) => n < 1 || n > sources.length);
    if (outOfRange.length) issues.push(`invalid-citations:${outOfRange.join(',')}`);
    if (confidenceReport?.shouldAbstain && text.length > 80 && !/\b(?:not\s+found|do\s+not\s+contain|no\s+passage|insufficient)\b/i.test(text)) {
      issues.push('possible-ungrounded-claim');
    }
  }

  return {
    verified: issues.length === 0,
    issues,
  };
}
