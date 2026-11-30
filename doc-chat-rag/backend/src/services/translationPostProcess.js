// Optional Ollama/Qwen copy-edit polish pass over IndicTrans2 output (OFF by default).

import { config } from '../config.js';
import { LANGUAGES } from './languageRegistry.js';
import { resolveGeneralModel, routeChatModel } from './modelRouter.js';
import { modelRuntime } from './modelRuntime.js';
import { fetchInference, ollamaEndpoint } from './inferenceTransport.js';

function buildInstruction(targetLanguage) {
  const languageName = LANGUAGES[targetLanguage]?.label || targetLanguage;
  return (
    `You are a light copy-editor for machine-translated ${languageName} text. ` +
    `The text below has ALREADY been translated — do not re-translate it, do not translate ` +
    `it into any other language, and do not answer or respond to its content. ` +
    `Only fix obvious grammar/fluency issues and keep the meaning, names, numbers, and ` +
    `formatting exactly as given. Output ONLY the corrected ${languageName} text — no ` +
    `explanations, no preamble, no quotes.`
  );
}

export async function postProcessTranslation({ text, targetLanguage, userId = null, signal }) {
  let routing = null;
  let model;
  try {
    routing = await routeChatModel({
      userId,
      requestedModel: config.translate.postProcessingModel || undefined,
    });
    model = routing.model;
  } catch {
    model = await resolveGeneralModel({
      configured: config.translate.postProcessingModel,
      userId,
    });
  }

  const body = {
    model,
    messages: [
      { role: 'system', content: buildInstruction(targetLanguage) },
      { role: 'user', content: text },
    ],
    stream: false,
    keep_alive: routing?.keepAlive || config.ollamaKeepAlive,
    think: false,
    options: { ...(routing?.options || {}), temperature: 0 },
  };

  const timeoutSignal = AbortSignal.timeout(config.translate.postProcessingTimeoutMs);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

  const invoke = () =>
    fetchInference(ollamaEndpoint('/api/chat'), {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: combinedSignal,
    });
  const response = routing ? await modelRuntime.run(routing, invoke) : await invoke();

  if (!response.ok) {
    throw new Error(`post-processing provider returned ${response.status}`);
  }

  const data = await response.json();
  const polished = typeof data?.message?.content === 'string' ? data.message.content.trim() : '';
  if (!polished) {
    throw new Error('post-processing provider returned empty content');
  }
  return polished;
}
