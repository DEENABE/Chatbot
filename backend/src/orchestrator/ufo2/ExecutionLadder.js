/**
 * Hybrid execution priority ladder: L1 native/app API/COM → L2 UIA → L3 Win32 → L4 vision → L5 ask user.
 *
 * Concept adapted from Microsoft UFO² `ufo/automator/puppeteer.py` (ReceiverManager picks an
 * API/COM receiver before the UI-control receiver) and the UIA + grounding merge in
 * `app_agent_processing_strategy.py` (MIT License, Copyright (c) Microsoft Corporation).
 * Re-implemented for Chanakya; no UFO code copied.
 *
 * Chanakya's existing providers map onto the layers:
 *   NATIVE  – app-specific APIs / COM / file writers (e.g. docintel writers, future Office COM MCP)
 *   UIA     – DesktopAccessibility.cs / SemanticUI provider 'UIA' (and 'MSAA' as its accessibility fallback)
 *   WIN32   – User32 window/keyboard primitives (DesktopPrimitiveTools, InputPolicy)
 *   VISION  – LocalVisionAdapter (local Ollama only, off by default)
 *   ASK_USER – stop and ask
 *
 * Safety rules enforced here:
 *  1. Vision is never planned while a healthy native/UIA/Win32 layer supports the action.
 *  2. A failed attempt falls through to the next layer ONLY when the provider proves nothing
 *     happened (unsupported / control not found / provider unavailable). Any other failure stops,
 *     so a state-changing action is never executed twice through two different layers.
 */

export const LAYERS = Object.freeze(['NATIVE', 'UIA', 'WIN32', 'VISION', 'ASK_USER']);
export const LAYER_LEVEL = Object.freeze({ NATIVE: 1, UIA: 2, WIN32: 3, VISION: 4, ASK_USER: 5 });

/** Error codes that prove the provider did not act, so trying the next layer is safe. */
export const FALLTHROUGH_CODES = Object.freeze([
  'UNSUPPORTED',
  'NOT_SUPPORTED',
  'CONTROL_NOT_FOUND',
  'PROVIDER_UNAVAILABLE',
  'PATTERN_NOT_SUPPORTED',
  'APP_API_UNAVAILABLE',
]);

/**
 * @param {object} input
 * @param {Record<string,{supported:boolean, healthy?:boolean, reason?:string}>} input.providers
 * @param {boolean} [input.allowVision=false] trusted startup config (LocalVisionAdapter.enabled)
 * @param {string}  [input.risk] READ | SAFE_WRITE | DANGEROUS | CRITICAL
 * @returns {{attempts:string[], skipped:{layer:string, reason:string}[]}}
 */
export function planLadder({ providers = {}, allowVision = false, risk = 'READ' } = {}) {
  const attempts = [];
  const skipped = [];
  if (risk === 'CRITICAL')
    return {
      attempts: [],
      skipped: LAYERS.map((layer) => ({ layer, reason: 'critical_blocked' })),
    };
  const usable = (layer) =>
    providers[layer]?.supported === true && providers[layer]?.healthy !== false;
  for (const layer of ['NATIVE', 'UIA', 'WIN32']) {
    if (usable(layer)) attempts.push(layer);
    else
      skipped.push({
        layer,
        reason:
          providers[layer]?.reason ||
          (providers[layer] ? 'unhealthy_or_unsupported' : 'not_declared'),
      });
  }
  if (!usable('VISION'))
    skipped.push({ layer: 'VISION', reason: providers.VISION?.reason || 'not_declared' });
  else if (!allowVision) skipped.push({ layer: 'VISION', reason: 'vision_disabled' });
  else if (attempts.length)
    skipped.push({ layer: 'VISION', reason: 'reliable_native_path_available' });
  // Vision-located controls are DANGEROUS in SemanticUI.actionPermission; never use them for writes that
  // were classified safer elsewhere without the approval gate seeing it.
  else attempts.push('VISION');
  attempts.push('ASK_USER');
  return { attempts, skipped };
}

const proven = (result) =>
  result &&
  result.success !== true &&
  FALLTHROUGH_CODES.includes(result.error?.code || result.code) &&
  result.sideEffect !== 'possible';

/**
 * Execute through the planned layers in order.
 * @param {object} input
 * @param {string[]} input.attempts from planLadder
 * @param {(layer:string)=>Promise<object>} input.execute provider call for one layer
 * @param {AbortSignal} [input.signal]
 */
export async function runLadder({ attempts, execute, signal }) {
  const trace = [];
  for (const layer of attempts) {
    if (signal?.aborted) return { success: false, cancelled: true, layer: null, trace };
    if (layer === 'ASK_USER')
      return {
        success: false,
        needsUser: true,
        layer,
        trace,
        message:
          'No automation layer could perform this step. Please do it manually or give more detail.',
      };
    let result;
    try {
      result = await execute(layer);
    } catch (error) {
      result = {
        success: false,
        error: { code: error.code || 'PROVIDER_ERROR', message: error.message },
        sideEffect: error.sideEffect,
      };
    }
    trace.push({
      layer,
      level: LAYER_LEVEL[layer],
      success: result?.success === true,
      code: result?.error?.code || result?.code || null,
    });
    if (result?.success === true) return { ...result, layer, trace };
    if (!proven(result)) return { ...result, success: false, layer, trace, stoppedAt: layer };
  }
  return { success: false, layer: null, trace, message: 'No layer attempted.' };
}
