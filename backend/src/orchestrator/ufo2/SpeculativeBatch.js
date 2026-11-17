/**
 * Speculative multi-action admission and execution.
 *
 * Concept adapted from Microsoft UFO² "action sequence" mode (`ufo_config.system.action_sequence`,
 * `AppActionExecutionStrategy` and the early-exit loop in `ufo/client/computer.py`, MIT License,
 * Copyright (c) Microsoft Corporation): the model proposes several actions from one observation and
 * they run back-to-back, saving one LLM round trip per extra action. Re-implemented for Chanakya.
 *
 * Stricter than UFO by design:
 *  - Only READ / SAFE_WRITE actions are ever speculated. The first DANGEROUS / CRITICAL action, or any
 *    action needing confirmation, ends the batch and goes through the normal single-step approval path.
 *  - Every action must name the observation it was planned from (fingerprint) and its target control
 *    must still be present, enabled, visible and signature-identical in the current snapshot.
 *  - An action that may change the screen (navigation, dialog, window switch) is the LAST one admitted;
 *    the agent must re-observe before anything else runs.
 *  - Duplicate actions in one batch are refused.
 *  - Execution stops at the first failure (UFO's early_exit). Verification is never skipped.
 */

export const SPECULATIVE_RISKS = Object.freeze(['READ', 'SAFE_WRITE']);
export const DEFAULT_MAX_BATCH = 4;

const keyOf = (a) => JSON.stringify([a.tool, a.action, a.params ?? {}]);

/**
 * @param {object} input
 * @param {object[]} input.actions proposed by the model, in order. Each: {tool, action, params, risk,
 *   needsConfirmation?, changesScreen?: boolean|'uncertain', expect?: {fingerprint, controlId?, signature?}}
 * @param {{fingerprint:string, controls:{id:string, signature?:string, enabled?:boolean, visible?:boolean}[]}} input.snapshot
 * @returns {{admitted:object[], deferred:object[], reason:string, reobserveAfter:boolean}}
 */
export function admitBatch({ actions, snapshot, maxBatch = DEFAULT_MAX_BATCH }) {
  const list = Array.isArray(actions) ? actions : [];
  const controls = new Map((snapshot?.controls || []).map((c) => [c.id, c]));
  const admitted = [];
  const seen = new Set();
  let reason = 'all_admitted';
  let reobserveAfter = false;
  let i = 0;
  for (; i < list.length; i++) {
    const a = list[i];
    if (admitted.length >= Math.max(1, Math.min(maxBatch, 10))) {
      reason = 'batch_limit';
      break;
    }
    if (!a || typeof a.tool !== 'string' || typeof a.action !== 'string') {
      reason = 'malformed_action';
      break;
    }
    if (!SPECULATIVE_RISKS.includes(a.risk)) {
      reason = 'risk_requires_single_step';
      break;
    }
    if (a.needsConfirmation) {
      reason = 'confirmation_required';
      break;
    }
    if (!snapshot?.fingerprint || a.expect?.fingerprint !== snapshot.fingerprint) {
      reason = 'stale_observation';
      break;
    }
    if (a.expect?.controlId !== undefined) {
      const c = controls.get(a.expect.controlId);
      if (!c) {
        reason = 'control_missing';
        break;
      }
      if (c.enabled === false || c.visible === false) {
        reason = 'control_not_actionable';
        break;
      }
      if (a.expect.signature && c.signature !== a.expect.signature) {
        reason = 'control_changed';
        break;
      }
    }
    const k = keyOf(a);
    if (seen.has(k)) {
      reason = 'duplicate_action';
      break;
    }
    seen.add(k);
    admitted.push(a);
    if (a.changesScreen === true || a.changesScreen === 'uncertain') {
      reobserveAfter = true;
      i++;
      reason = i < list.length ? 'reobserve_required' : 'all_admitted';
      break;
    }
  }
  // The first action is always the one the single-step path would run; if even it fails admission
  // the caller falls back to the normal single-step path for it.
  return { admitted, deferred: list.slice(i), reason, reobserveAfter };
}

/**
 * Run admitted actions in order with early exit. `execute` is the existing single-step executor
 * (it keeps its own permission check). `verify` runs after each action; a failed verification stops.
 */
export async function runBatch({ admitted, execute, verify, signal }) {
  const results = [];
  let stoppedBy = null;
  for (const action of admitted) {
    if (signal?.aborted) {
      stoppedBy = 'cancelled';
      break;
    }
    let r;
    try {
      r = await execute(action);
    } catch (error) {
      r = {
        success: false,
        error: { code: error.code || 'EXECUTION_ERROR', message: error.message },
      };
    }
    if (r?.success === true && verify) {
      const v = await verify(action, r);
      if (v?.verified !== true)
        r = { ...r, success: false, verification: v, error: { code: 'VERIFICATION_FAILED' } };
    }
    results.push({ action, result: r });
    if (r?.success !== true) {
      stoppedBy = 'failure';
      break;
    }
  }
  const executed = results.length;
  return {
    results,
    stoppedBy,
    skipped: admitted.length - executed,
    metrics: {
      proposed: admitted.length,
      executed,
      // One model call planned all executed actions; single-step would have needed `executed` calls.
      llmCallsSaved: Math.max(0, executed - 1),
    },
  };
}
