/**
 * @module optimization/QueryComplexityEstimator
 * @description Fast, synchronous, zero-LLM query complexity classifier.
 *
 * Classifies user queries into 4 tiers:
 *   - SIMPLE
 *   - NORMAL
 *   - COMPLEX
 *   - VERY_COMPLEX
 *
 * Evaluates 11 lightweight heuristic signals:
 *   1. query length (word/character count)
 *   2. number of instructions / imperative clauses
 *   3. deep vs lightweight reasoning keywords
 *   4. code requirement
 *   5. document requirement
 *   6. multi-step requirement
 *   7. comparison / trade-off requirement
 *   8. calculation requirement
 *   9. tool / action requirement
 *   10. ambiguity / open-endedness
 *   11. number of requested outputs / dimensions
 */

export const COMPLEXITY_LEVELS = Object.freeze({
  SIMPLE: 'SIMPLE',
  NORMAL: 'NORMAL',
  COMPLEX: 'COMPLEX',
  VERY_COMPLEX: 'VERY_COMPLEX',
});

/** Backward-compatible 3-tier complexity string expected by existing UI/tests. */
export function toLegacyComplexity(level) {
  if (level === COMPLEXITY_LEVELS.SIMPLE) return 'simple';
  if (level === COMPLEXITY_LEVELS.COMPLEX || level === COMPLEXITY_LEVELS.VERY_COMPLEX)
    return 'complex';
  return 'medium';
}

const SIMPLE_GREETING =
  /^(?:hi|hello|hey|good\s+(?:morning|afternoon|evening)|thanks?|thank\s+you|ok(?:ay)?|bye|vanakkam|namaste)[!.?\s]*$/i;

const DEEP_REASONING =
  /\b(?:trade-?offs?|pros\s+and\s+cons|advantages\s+and\s+disadvantages|architect(?:ure)?|design\s+(?:a|an|the)\s+(?:system|architecture|pipeline|platform|schema|protocol)|root\s+cause|critique|evaluate|assess|justify|prove|derive|implications?|strategy|migration\s+plan|benchmark|failure\s+modes?|scalability|security\s+audit|comprehensive\s+analysis|in[- ]depth\s+analysis)\b/gi;

const LIGHT_REASONING =
  /\b(?:why\s+(?:does|do|is|are|did|would)|explain|how\s+does|how\s+do|analyze|analyse|recommend|should\s+i|which\s+is\s+better)\b/gi;

const COMPARISON =
  /\b(?:compare|comparison|contrast|versus|vs\.?|differences?\s+between|better\s+than)\b/gi;

const MULTI_STEP =
  /\b(?:step[- ]by[- ]step|first\b[\s\S]{1,80}\bthen\b|after\s+that|finally|end[- ]to[- ]end|pipeline|workflow|phase\s+\d|multi[- ]step|and\s+also|in\s+addition)\b/gi;

const CODE_REQ =
  /```|\b(?:implement|refactor|debug|optimize|write\s+(?:a\s+|an\s+|the\s+)?(?:function|class|script|program|api|endpoint|module|query|test|algorithm|component)|stack\s*trace|traceback|TypeError|SyntaxError|ReferenceError|sql\s+query|regex|unit\s+tests?)\b/i;

const COMPLEX_CODE =
  /\b(?:full[- ]stack|microservice|distributed|concurrent|thread[- ]safe|async\s+queue|compiler|parser|authentication|authorization|database\s+migration|production[- ]ready|architecture|end[- ]to[- ]end)\b/i;

const CALC_REQ =
  /\b(?:calculate|compute|total|sum|average|percentage|compound\s+interest|roi|margin|ratio|formula|equation|solve)\b|\d+\s*[*\/+\-^%]\s*\d+/i;

const ACTION_REQ =
  /\b(?:open|launch|start|close|turn\s+(?:on|off)|enable|disable|set|change|install|uninstall|restart|kill|stop|delete|move|copy|rename|fix|repair|diagnose|troubleshoot|check\s+(?:cpu|ram|memory|disk|processes|services|network|wifi))\b/i;

const INSTRUCTION_VERBS =
  /\b(?:list|explain|compare|analyze|analyse|summarize|summarise|write|create|build|implement|design|show|give|provide|calculate|convert|translate|include|ensure|verify|describe|outline|evaluate|recommend)\b/gi;

const AMBIGUOUS_CUES =
  /\b(?:something|anything|stuff|things|somehow|maybe|not\s+sure|depends|whatever|help\s+me\s+with)\b/i;

const MULTI_OUTPUT_PATTERNS = [
  /\b(?:with|including|covering|for|in\s+terms\s+of)\s+(?:the\s+)?[\w\s-]{2,40},\s*[\w\s-]{2,40}\s+(?:and|&)\s+[\w\s-]{2,40}/i,
  /\b(?:both|all\s+\d+|three|four|five|several|multiple)\s+(?:aspects|factors|dimensions|options|approaches|examples|metrics|parts|sections|steps|scenarios|deliverables)\b/i,
];

const countMatches = (regex, text) => {
  const m = text.match(regex);
  return m ? m.length : 0;
};

const wordCount = (text) => (String(text || '').match(/[\p{L}\p{N}']+/gu) || []).length;

/**
 * Estimate query complexity with zero LLM calls.
 *
 * @param {object} input
 * @param {string} input.message
 * @param {Array} [input.history]
 * @param {boolean} [input.hasAttachments]
 * @param {boolean} [input.hasImages]
 * @param {boolean} [input.hasTools]
 * @param {string|null} [input.intent]
 * @param {number} [input.documentCount]
 * @returns {{
 *   level: 'SIMPLE'|'NORMAL'|'COMPLEX'|'VERY_COMPLEX',
 *   legacyLevel: 'simple'|'medium'|'complex',
 *   score: number,
 *   features: object,
 *   reasons: string[],
 *   isHighRisk: boolean,
 * }}
 */
export function estimateQueryComplexity({
  message = '',
  history = [],
  hasAttachments = false,
  hasImages = false,
  hasTools = false,
  intent = null,
  documentCount = 0,
} = {}) {
  const text = String(message || '').trim();
  const words = wordCount(text);
  const chars = text.length;

  // Fast exit for greetings or trivial single-line queries
  if (!text || SIMPLE_GREETING.test(text)) {
    return {
      level: COMPLEXITY_LEVELS.SIMPLE,
      legacyLevel: 'simple',
      score: 4,
      features: {
        words,
        chars,
        instructions: 0,
        deepReasoningHits: 0,
        lightReasoningHits: 0,
        comparisonHits: 0,
        multiStepHits: 0,
        codeRequired: false,
        documentRequired: false,
        calculationRequired: false,
        toolActionRequired: false,
        ambiguity: false,
        requestedOutputs: 1,
      },
      reasons: ['greeting-or-empty'],
      isHighRisk: false,
    };
  }

  const questions = (text.match(/\?/g) || []).length;
  const bullets = (text.match(/(?:^|\n)\s*(?:\d+[.)]|[-*•])\s+/g) || []).length;
  const sentences = text.split(/[.!?\n]+/).filter((s) => s.trim().length > 3).length;
  const instructionVerbs = countMatches(INSTRUCTION_VERBS, text);
  const deepReasoningHits = countMatches(DEEP_REASONING, text);
  const lightReasoningHits = countMatches(LIGHT_REASONING, text);
  const comparisonHits = countMatches(COMPARISON, text);
  const multiStepHits = countMatches(MULTI_STEP, text);
  const codeRequired = CODE_REQ.test(text) || intent === 'CODING';
  const complexCode = COMPLEX_CODE.test(text);
  const documentRequired =
    Boolean(hasAttachments) ||
    documentCount > 0 ||
    ['DOCUMENT_QA', 'DOCUMENT_SUMMARY', 'DOCUMENT_TRANSFORM', 'DOCUMENT_GENERATION'].includes(
      intent,
    );
  const calculationRequired = CALC_REQ.test(text) || intent === 'CALCULATION';
  const toolActionRequired =
    Boolean(hasTools) || ['WINDOWS_ACTION', 'WINDOWS_REPAIR', 'FILE_OPERATION'].includes(intent);
  const ambiguity =
    AMBIGUOUS_CUES.test(text) ||
    (words <= 4 && !questions && !ACTION_REQ.test(text) && !Array.isArray(history)?.length);

  // Estimate number of distinct requested outputs / evaluation dimensions
  let requestedOutputs = Math.max(1, questions);
  if (bullets >= 2) requestedOutputs = Math.max(requestedOutputs, bullets);
  if (MULTI_OUTPUT_PATTERNS.some((re) => re.test(text))) {
    requestedOutputs = Math.max(requestedOutputs, 3);
  }
  const commaAndList = text.match(/\b\w+\s*,\s*\w+(?:\s*,\s*\w+)*\s*,?\s+and\s+\w+\b/i);
  if (commaAndList) {
    const items = commaAndList[0].split(/,|\band\b/i).filter((s) => s.trim()).length;
    requestedOutputs = Math.max(requestedOutputs, Math.min(items, 6));
  }

  let score = 0;
  const reasons = [];

  // 1. Length contribution
  if (words > 120 || chars > 800) {
    score += 24;
    reasons.push('very-long-query');
  } else if (words > 55 || chars > 360) {
    score += 15;
    reasons.push('long-query');
  } else if (words > 18) {
    score += 8;
    reasons.push('medium-length');
  } else if (words > 8) {
    score += 3;
  }

  // 2. Instruction density
  const instructions = Math.max(instructionVerbs, bullets);
  if (instructions >= 4 || bullets >= 3) {
    score += 20;
    reasons.push('multi-instruction');
  } else if (instructions >= 2 || sentences >= 3) {
    score += 9;
    reasons.push('compound-instructions');
  }

  // 3. Reasoning signals (deep vs lightweight)
  if (deepReasoningHits > 0) {
    score += Math.min(30, 18 + (deepReasoningHits - 1) * 7);
    reasons.push('deep-reasoning');
  } else if (lightReasoningHits > 0) {
    score += words >= 20 ? 12 : 7;
    reasons.push('light-reasoning');
  }

  // 4. Comparison & trade-off
  if (comparisonHits > 0) {
    score += 16;
    reasons.push('comparison');
  }

  // 5. Multi-step
  if (multiStepHits > 0 || intent === 'MULTI_STEP_REASONING') {
    score += 16;
    reasons.push('multi-step');
  }

  // 6. Code requirement
  if (codeRequired) {
    score += complexCode ? 24 : words > 22 ? 14 : 9;
    reasons.push(complexCode ? 'complex-coding' : 'coding');
  }

  // 7. Document requirement
  if (documentRequired) {
    if (documentCount > 1 || intent === 'DOCUMENT_SUMMARY' || intent === 'DOCUMENT_GENERATION') {
      score += 16;
      reasons.push('document-synthesis');
    } else {
      score += 8;
      reasons.push('document-qa');
    }
  }

  // 8. Calculation
  if (calculationRequired && words > 10) {
    score += 6;
    reasons.push('calculation');
  }

  // 9. Tool / action
  if (toolActionRequired) {
    score += multiStepHits > 0 ? 12 : 4;
    reasons.push('tool-action');
  }

  // 10. Requested outputs / dimensions
  if (requestedOutputs >= 3) {
    score += Math.min(20, 10 + (requestedOutputs - 2) * 4);
    reasons.push(`multi-output:${requestedOutputs}`);
  } else if (requestedOutputs === 2) {
    score += 5;
  }

  // 11. Vision / ambiguity adjustments
  if (hasImages) {
    score += 8;
    reasons.push('vision');
  }
  if (ambiguity) {
    score += 4;
    reasons.push('ambiguous');
  }

  // Explicit intent overrides for ultra-focused low-overhead queries
  if (
    intent === 'MEMORY_QA' &&
    words <= 10 &&
    !comparisonHits &&
    !multiStepHits &&
    !deepReasoningHits
  ) {
    score = Math.min(score, 12);
    reasons.push('direct-memory-lookup');
  } else if (
    intent === 'TRANSLATION' &&
    words <= 25 &&
    !multiStepHits &&
    !deepReasoningHits
  ) {
    score = Math.min(score, 18);
    reasons.push('direct-translation');
  } else if (
    intent === 'CALCULATION' &&
    words <= 12 &&
    !comparisonHits &&
    !deepReasoningHits
  ) {
    score = Math.min(score, 14);
    reasons.push('direct-calculation');
  }

  score = Math.max(0, Math.min(100, Math.round(score)));

  let level = COMPLEXITY_LEVELS.NORMAL;
  if (score >= 70) level = COMPLEXITY_LEVELS.VERY_COMPLEX;
  else if (score >= 46) level = COMPLEXITY_LEVELS.COMPLEX;
  else if (score < 20) level = COMPLEXITY_LEVELS.SIMPLE;

  // High-risk detection for security/destructive actions, medical/legal/financial claims, or complex system edits
  const isHighRisk =
    /\b(?:delete|format|wipe|registry|firewall|admin|production\s+database|drop\s+table|security\s+vulnerability|exploit|credential|encryption\s+key|legal\s+contract|medical\s+dosage)\b/i.test(
      text,
    ) ||
    (level === COMPLEXITY_LEVELS.VERY_COMPLEX && (deepReasoningHits > 0 || toolActionRequired));

  return {
    level,
    legacyLevel: toLegacyComplexity(level),
    score,
    features: {
      words,
      chars,
      instructions,
      questions,
      bullets,
      deepReasoningHits,
      lightReasoningHits,
      comparisonHits,
      multiStepHits,
      codeRequired,
      documentRequired,
      calculationRequired,
      toolActionRequired,
      ambiguity,
      requestedOutputs,
    },
    reasons,
    isHighRisk,
  };
}
