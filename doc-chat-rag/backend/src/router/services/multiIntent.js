/**
 * Multi-intent detection: "Open Chrome, visit GitHub, download the project and extract it into D drive" is four
 * requests, not one. This module only SPLITS and LABELS; it never executes. A request with several actionable
 * steps is marked requiresPlanning so the existing task planner / Agent Orchestrator handles it with its own
 * permission checks.
 *
 * Splitting is conservative: commas/semicolons, "then", "after that", "and then", "and also", and "and" only when
 * the next word is an action verb ("... and install it"). "Difference between RAM and storage" stays one clause.
 */
const ACTION_VERBS =
  'open|launch|start|run|close|quit|go|visit|navigate|search|google|look|download|extract|unzip|zip|compress|move|copy|delete|remove|rename|create|make|install|uninstall|translate|summari[sz]e|convert|compare|fix|repair|check|turn|play|pause|send|save|show|find|organi[sz]e|set|mute|take|email|print|upload|schedule|write|debug|remember|forget';

const SPLIT = new RegExp(
  [
    `\\s*[;\\n]+\\s*`,
    `\\s*,\\s*(?:and\\s+)?(?:then\\s+)?(?=(?:please\\s+)?(?:${ACTION_VERBS})\\b)`,
    `\\s+(?:and\\s+)?then\\s+`,
    `\\s+after that\\s*,?\\s+`,
    `\\s+and also\\s+`,
    `\\s+and\\s+(?=(?:please\\s+)?(?:${ACTION_VERBS})\\b)`,
  ].join('|'),
  'i',
);

/** Clauses of a message (original text, trimmed). One clause = not a multi-part request. */
export function splitClauses(message) {
  const text = String(message || '').trim();
  if (!text || text.length > 600 || /```/.test(text)) return [text].filter(Boolean);
  return text
    .split(SPLIT)
    .map((part) => (part || '').replace(/^[\s,.;]+|[\s,.;]+$/g, '').trim())
    .filter((part) => part && /[\p{L}\p{N}]/u.test(part));
}

/**
 * Combine per-clause classifications into a multi-intent result, or null when the message is one request.
 * @param {Array<{text:string, intent:string|null, subIntent:string|null, confidence:number, entities?:object}>} steps
 * @param {{requiresComputer:(id:string)=>boolean}} registry
 */
export function combineSteps(steps, registry) {
  if (steps.length < 2) return null;
  const labelled = steps.filter((step) => step.intent);
  if (labelled.length < 2) return null;
  const distinct = new Set(labelled.map((step) => step.intent));
  const actionable = labelled.filter((step) => registry.requiresComputer(step.intent));
  // Two clauses of plain conversation ("hi, how are you") are still one chat turn.
  if (distinct.size < 2 && !actionable.length) return null;
  return {
    intent: labelled[0].intent,
    subIntent: labelled[0].subIntent,
    confidence: Math.min(...labelled.map((step) => step.confidence)),
    requiresPlanning: true,
    steps: labelled.map((step) => ({
      intent: step.intent,
      subIntent: step.subIntent,
      description: step.text,
      confidence: Number(step.confidence.toFixed(3)),
      source: step.source,
      entities: step.entities || {},
    })),
  };
}
