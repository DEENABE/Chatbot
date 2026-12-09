/**
 * @module services/transcriber
 * @description Speech-to-text for recorded audio.
 *
 * Two engines, in order of preference:
 *
 *  1. Whisper (transformers.js), running locally in the renderer. Far more
 *     accurate than the Windows recogniser — that one turned "show me the
 *     network settings" into "Surely the network settings" on clean synthetic
 *     speech, and tends to return nothing at all for ordinary talking.
 *     Model files bundled under public/models are used first. When none are
 *     bundled, the model weights are fetched once and kept in the browser
 *     cache; the recording itself never leaves this PC.
 *
 *  2. The backend's Windows Speech Recognition route, used when Whisper cannot
 *     load — most likely a first run with no internet.
 *
 * Voice input stopped being accurate when Whisper was made bundled-only while
 * no model was bundled: every recording silently went to engine 2.
 */

import { blobToPcm16k, encodeWav } from './wav.js';
import * as apiService from './api.js';

let transformersPromise = null;
function loadTransformers() {
  if (!transformersPromise) {
    transformersPromise = import('@huggingface/transformers').then((mod) => {
      mod.env.allowLocalModels = true;
      mod.env.localModelPath = new URL('models/', window.location.href).href;
      // Strict offline posture: never silently fetch remote Hugging Face weights; falls back to Windows Speech Recognition.
      mod.env.allowRemoteModels = false;
      mod.env.useBrowserCache = true;
      return mod;
    });
  }
  return transformersPromise;
}

/** Spoken languages offered for voice input: Whisper language name and Windows culture. */
export const VOICE_LANGUAGES = Object.freeze({
  en: { label: 'English', whisper: 'english', culture: 'en-US' },
  ta: { label: 'தமிழ்', whisper: 'tamil', culture: 'ta-IN' },
  hi: { label: 'हिन्दी', whisper: 'hindi', culture: 'hi-IN' },
  te: { label: 'తెలుగు', whisper: 'telugu', culture: 'te-IN' },
  kn: { label: 'ಕನ್ನಡ', whisper: 'kannada', culture: 'kn-IN' },
  ml: { label: 'മലയാളം', whisper: 'malayalam', culture: 'ml-IN' },
});

// English gets the English-only model: noticeably more accurate for English
// (including Indian-accented and code-mixed speech) than the multilingual one.
const ENGLISH_MODEL = 'Xenova/whisper-base.en';
const MULTILINGUAL_MODEL = 'Xenova/whisper-base';

const pipelines = new Map();

/** Windows culture for a language, keeping the PC's region when it matches (en-IN rather than en-US). */
export function windowsCulture(language, systemLocale = navigator.language || '') {
  const entry = VOICE_LANGUAGES[language] || VOICE_LANGUAGES.en;
  const code = language in VOICE_LANGUAGES ? language : 'en';
  return /^[a-z]{2}-[A-Z]{2}$/.test(systemLocale) && systemLocale.startsWith(`${code}-`)
    ? systemLocale
    : entry.culture;
}

/**
 * Load (once per model) the Whisper pipeline. Resolves null when it cannot be
 * loaded, so callers can fall back rather than fail.
 *
 * @returns {Promise<Function|null>}
 */
function loadWhisper(model) {
  if (pipelines.has(model)) return pipelines.get(model);

  const loading = (async () => {
    try {
      const { pipeline } = await loadTransformers();
      try {
        return await pipeline('automatic-speech-recognition', model, { device: 'webgpu' });
      } catch {
        // WebGPU is not always available; WASM works everywhere, just slower.
        return await pipeline('automatic-speech-recognition', model);
      }
    } catch (err) {
      console.warn('Whisper unavailable, falling back to Windows speech:', err?.message);
      // Retry on the next recording (e.g. once the PC is back online).
      pipelines.delete(model);
      return null;
    }
  })();
  pipelines.set(model, loading);
  return loading;
}

const modelFor = (language) => (language === 'en' ? ENGLISH_MODEL : MULTILINGUAL_MODEL);

/** Start fetching the model ahead of the first recording. */
export function warmUpTranscriber(language = 'en') {
  loadWhisper(modelFor(language));
}

/**
 * Transcribe a recording.
 *
 * @param {Blob} recording - Whatever MediaRecorder produced.
 * @param {{language?: string}} [options] - A VOICE_LANGUAGES key; English by default.
 * @returns {Promise<{text: string, engine: 'whisper'|'windows'}>}
 */
export async function transcribe(recording, { language = 'en' } = {}) {
  const lang = language in VOICE_LANGUAGES ? language : 'en';
  const samples = await blobToPcm16k(recording);

  const whisper = await loadWhisper(modelFor(lang));
  if (whisper) {
    const result = await whisper(samples, {
      chunk_length_s: 30,
      stride_length_s: 5,
      // The English-only model rejects language/task options.
      ...(lang === 'en' ? {} : { language: VOICE_LANGUAGES[lang].whisper, task: 'transcribe' }),
    });
    const text = (Array.isArray(result) ? result[0]?.text : result?.text) || '';
    return { text: text.trim(), engine: 'whisper' };
  }

  // Fallback: hand a real WAV to the backend's Windows recogniser.
  const formData = new FormData();
  formData.append('audio', encodeWav(samples, 16000), 'audio.wav');
  formData.append('language', windowsCulture(lang));
  const response = await apiService.transcribe.audio(formData);
  return { text: (response.data?.text || '').trim(), engine: 'windows' };
}
