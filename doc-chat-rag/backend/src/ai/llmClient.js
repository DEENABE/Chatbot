/**
 * @module ai/llmClient
 * @description Thin wrapper around the local Ollama server for structured
 * (JSON) completions. Used by the planning/classification layer of the
 * enterprise repair engine.
 */

import { config } from '../config.js';
import { modelRuntime, routedModelOr } from '../services/modelRuntime.js';
import {
  fetchInference,
  ollamaEndpoint,
  OLLAMA_UNAVAILABLE,
} from '../services/inferenceTransport.js';

// No built-in tag: planner/classifier calls follow the model this request was routed to. AGENT_MODEL may pin one.
export const DEFAULT_MODEL = process.env.AGENT_MODEL || '';

/**
 * Ask the model for a single JSON object.
 *
 * @param {Object} args
 * @param {string} args.system - System prompt.
 * @param {string} args.prompt - User prompt.
 * @param {string} [args.model]
 * @param {number} [args.temperature]
 * @param {AbortSignal} [args.signal]
 * @returns {Promise<Object>} Parsed JSON object (best-effort).
 */
export async function completeJSON({
  system,
  prompt,
  // A call that names no model follows the model this request was routed to.
  model = routedModelOr(DEFAULT_MODEL),
  temperature = 0.1,
  signal,
  think = false,
  numCtx = 8192,
  numPredict = 2400,
  timeoutMs = 90_000,
  keepAlive = config.ollamaKeepAlive,
}) {
  model = model || routedModelOr(DEFAULT_MODEL);
  if (!model)
    throw new Error(
      'No local model is selected. Install a model in Ollama and choose it in Settings → Models.',
    );
  const timeout = AbortSignal.timeout(timeoutMs);
  signal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const routing = modelRuntime.getStore();
  // Structured JSON calls default to think=false: enabling thinking with format:"json" on
  // Qwen3 / Qwen3.5 causes multi-minute hidden reasoning loops or truncated JSON.
  const supportsThinking = routing?.capabilities?.includes('thinking');
  const reasoning = think === true ? (supportsThinking ? true : undefined) : false;

  const dispatch = async (sendThink) =>
    fetchInference(ollamaEndpoint('/api/generate'), {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      signal,
      body: JSON.stringify({
        model,
        system,
        prompt,
        format: 'json',
        stream: false,
        keep_alive: modelRuntime.getStore()?.keepAlive ?? keepAlive,
        ...(sendThink === undefined ? {} : { think: sendThink }),
        options: {
          ...(modelRuntime.getStore()?.options || {}),
          temperature,
          repeat_penalty: 1.12,
          num_ctx: Math.min(numCtx, modelRuntime.getStore()?.options?.num_ctx ?? numCtx),
          ...(numPredict === undefined ? {} : { num_predict: numPredict }),
        },
      }),
    });

  let response;
  try {
    response = await dispatch(reasoning);
    // Models without thinking support reject `think: false` with 400 — retry once without it.
    if (!response.ok && response.status === 400 && reasoning !== undefined) {
      response = await dispatch(undefined);
    }
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    if (
      ['MODEL_CONTEXT_TOO_LARGE', 'MODEL_MEMORY_INSUFFICIENT', OLLAMA_UNAVAILABLE].includes(
        error.code,
      )
    )
      throw error;
    throw new Error(
      `Cannot reach Ollama at ${config.ollamaUrl}. Is it running? (${error.message})`,
    );
  }

  if (!response.ok) {
    const detail = await response.text();
    if (response.status === 404) {
      throw new Error(`Model '${model}' not found. Run: ollama pull ${model}`);
    }
    throw new Error(`Ollama ${response.status}: ${detail || response.statusText}`);
  }

  const data = await response.json();
  const raw = String(data.response || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  try {
    return JSON.parse(raw);
  } catch {
    const match = raw.match(/\{[\s\S]*\}/);
    if (match) return JSON.parse(match[0]);
    throw new Error(`Model returned non-JSON output: ${raw.slice(0, 200)}`);
  }
}
