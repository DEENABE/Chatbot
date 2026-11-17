/**
 * Glue between the hybrid router and the existing chat route (routes/chat.js) / orchestrator route.
 *
 * Contract with the existing architecture (unchanged by this module):
 *   - Tool admission stays with ComputerTaskPolicy.computerTask(). The hybrid router NEVER grants computer tools:
 *     when a turn was admitted as a computer task, the existing classifyIntent() result is kept as-is (the hybrid
 *     decision is only logged); when it was not, the hybrid decision can only choose between TOOL-FREE agents.
 *   - Attachments / images keep the existing document router (docqa/queryRouter.js).
 *   - Execution of anything stays with the Agent Orchestrator and its permission gates.
 *
 * In `hybrid` mode the decision refines tool-free turns:
 *   - WINDOWS_REPAIR -> the windows-repair agent on the general (tool-free) route;
 *   - a confident non-repair intent overrides a keyword-only legacy repair guess ("what is a printer driver");
 *   - TEACHING / CODING / MEMORY become a category hint for intelligence/planTurn when its own rules found
 *     nothing specific (CODING then prefers the coding role model, as before);
 *   - multi-step requests are reported with requiresPlanning + steps.
 * In `shadow` mode the router runs (local stages only, no model fallback) and is logged; nothing changes.
 */
import { hybridRouter } from './hybridRouter.js';
import { logRouting } from './routingLog.js';
import { routerMode } from '../config.js';

const TOOL_FREE_AGENT_BY_INTENT = Object.freeze({ WINDOWS_REPAIR: 'windows-repair' });
const HINTABLE = new Set(['TEACHING', 'CODING', 'MEMORY', 'TRANSLATION', 'GENERAL_KNOWLEDGE']);
const REPAIR_APPLY_MIN = 0.7;
const OVERRIDE_REPAIR_MIN = 0.85;

/**
 * Run the hybrid router for one chat turn. Never throws: on any failure the existing routing simply continues.
 * @returns {Promise<null | {mode:string, result:object, canApply:boolean}>}
 */
export async function routeChatTurn({
  message,
  computerRequest = null,
  hasAttachments = false,
  hasImages = false,
  signal,
  resolveModel = null,
  router = null,
}) {
  const mode = routerMode();
  if (mode === 'legacy' || typeof message !== 'string' || !message.trim()) return null;
  const canApply = mode === 'hybrid' && !computerRequest && !hasAttachments && !hasImages;
  try {
    // The model fallback runs only when its answer could change this turn's routing.
    const result = await (router || hybridRouter()).route(message, {
      signal,
      allowFallback: canApply,
      resolveModel,
    });
    return { mode, result, canApply };
  } catch (error) {
    if (signal?.aborted) throw error;
    console.warn(
      '[intent-router] hybrid routing failed, using the existing router:',
      error.message,
    );
    return null;
  }
}

/**
 * Apply the hybrid decision to the existing classifyIntent() result where allowed.
 * @returns {{classification:object, applied:boolean}}
 */
export function refineClassification(classification, turn) {
  const result = turn?.result;
  if (!turn || turn.mode !== 'hybrid' || !turn.canApply || result?.decision !== 'accepted')
    return { classification, applied: false };
  // Tools are never in play here (canApply requires no computerRequest); keep it that way explicitly.
  if (classification.requiresTools || classification.agentId === 'document-intelligence')
    return { classification, applied: false };
  const basis = `hybrid:${result.source}`;
  const toolFreeAgent = TOOL_FREE_AGENT_BY_INTENT[result.intent];
  if (
    toolFreeAgent &&
    result.confidence >= REPAIR_APPLY_MIN &&
    classification.agentId !== toolFreeAgent
  )
    return {
      classification: {
        ...classification,
        intent: 'windows_repair',
        agentId: toolFreeAgent,
        confidence: result.confidence,
        basis,
      },
      applied: true,
    };
  if (
    !toolFreeAgent &&
    classification.agentId === 'windows-repair' &&
    classification.basis?.startsWith('keyword') &&
    result.confidence >= OVERRIDE_REPAIR_MIN
  )
    return {
      classification: {
        ...classification,
        intent: 'general_chat',
        agentId: 'general-chat',
        confidence: result.confidence,
        basis,
      },
      applied: true,
    };
  return { classification, applied: false };
}

/** Category hint for intelligence/planTurn (tool-free turns only). */
export function planHint(turn) {
  const result = turn?.result;
  if (!turn || turn.mode !== 'hybrid' || !turn.canApply || result?.decision !== 'accepted')
    return null;
  return HINTABLE.has(result.intent)
    ? { intent: result.intent, subIntent: result.subIntent, confidence: result.confidence }
    : null;
}

/** Log the decision next to the legacy one. Returns the log id (used for feedback). */
export function recordChatRouting(turn, { userId, conversationId, query, legacyAgent, applied }) {
  if (!turn?.result) return null;
  return logRouting(turn.result, {
    userId,
    conversationId,
    query,
    mode: turn.mode,
    legacyAgent,
    applied,
  });
}

/** What the client sees: labels and confidence only — no thresholds, model names or internals. */
export function publicRoute(turn, { logId = null, applied = false, computerRequest = null } = {}) {
  const result = turn?.result;
  if (!result) return null;
  return {
    mode: turn.mode,
    intent: result.intent,
    subIntent: result.subIntent,
    confidence: result.confidence,
    source: result.source,
    decision: result.decision,
    applied,
    requiresPlanning: result.requiresPlanning,
    steps: result.steps.map(({ intent, subIntent, description }) => ({
      intent,
      subIntent,
      description,
    })),
    // An action-type intent that the existing admission policy did not admit is answered without tools.
    actionNotAdmitted: !!(
      result.requiresComputer &&
      !computerRequest &&
      result.decision === 'accepted'
    ),
    ...(logId ? { feedbackId: logId } : {}),
  };
}
