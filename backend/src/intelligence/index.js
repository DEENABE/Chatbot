/**
 * Intelligence layer for the existing chat route (routes/chat.js). One entry point, planTurn(), returns everything
 * the route needs to answer a tool-free chat turn well:
 *   - the query category, complexity and confidence (queryClassifier.js),
 *   - prompt guidance: teaching plan, category, answer length, reply language,
 *   - a deterministic result for calculations / unit conversions,
 *   - the answer strategy (one model, or two candidates merged) and, for coding questions, the coding role model.
 * It never touches computer tools, document access or memory storage; those stay with the existing modules.
 */
import {
  QUERY_CATEGORIES,
  answerStrategy,
  categoryGuidance,
  classifyQuery,
  lengthGuidance,
} from './queryClassifier.js';
import { teachingGuidance, teachingPlan } from './teaching.js';
import { languageGuidance, replyLanguage } from './language.js';
import { formatNumber } from './deterministic.js';

export { QUERY_CATEGORIES } from './queryClassifier.js';
export { mergeAnswers, MergeUnavailableError } from './answerMerger.js';
export {
  resolveRoleFromModels,
  resolvePanelModels,
  roleStatus,
  recordModelFailure,
  recordModelSuccess,
} from './modelRoles.js';

/** A message that is nothing but arithmetic is answered exactly, without a model. */
export function directAnswer(plan) {
  const computed = plan?.classification?.computed;
  if (!computed?.pure) return null;
  return computed.kind === 'calculation'
    ? `**${computed.expression} = ${formatNumber(computed.result)}**`
    : `**${computed.text}**`;
}

export function planTurn({
  message,
  history = [],
  documentRoute = null,
  wantsKnowledge = false,
  hasAttachments = false,
  hasImages = false,
  thinking = true,
  intentHint = null,
}) {
  const classification = classifyQuery({ message, history, documentRoute, wantsKnowledge, hasAttachments, intentHint });
  const teaching =
    classification.category === QUERY_CATEGORIES.TEACHING || classification.teaching
      ? teachingPlan({ message, history })
      : null;
  const language = replyLanguage(message);
  const guidance = [
    teaching ? teachingGuidance(teaching) : categoryGuidance(classification, message),
    classification.computed
      ? `COMPUTED RESULT (calculated exactly by the app; use it as-is and never recompute it): ${classification.computed.text}`
      : '',
    // Technical lessons already define their own structured depth; avoid telling the model to cap a lesson to "a few sentences".
    teaching?.isTechnical && !['quiz', 'exercises', 'recap'].includes(teaching.mode)
      ? ''
      : lengthGuidance(classification),
    languageGuidance(language),
  ].filter(Boolean);
  // Images are answered by the vision-capable routed model alone.
  const strategy = hasImages ? 'single' : answerStrategy(classification, { thinking });
  return {
    classification,
    teaching,
    language,
    strategy,
    guidance: guidance.length ? `\n\nANSWER GUIDANCE\n${guidance.join('\n')}` : '',
    // Coding questions prefer the coding role model when it is installed (resolved by the caller).
    preferredRole: classification.category === QUERY_CATEGORIES.CODING ? 'coding' : null,
  };
}

/** Public summary sent to the client: no model names, no internals. */
export const publicPlan = (plan) => ({
  category: plan.classification.category,
  complexity: plan.classification.complexity,
  ...(plan.teaching ? { teaching: { level: plan.teaching.level, mode: plan.teaching.mode } } : {}),
});
