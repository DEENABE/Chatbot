/**
 * Voice input: turn a recording into text, fully on this PC.
 *
 * The recording is converted to a 16 kHz mono WAV in the browser and sent to the
 * backend, which uses Windows' built-in speech recognition (backend/scripts/
 * transcribe.ps1). Nothing leaves the machine. Languages need the matching
 * Windows speech language installed; otherwise Windows uses the closest one.
 */
import { blobToPcm16k, encodeWav } from './wav.js';
import * as apiService from './api.js';

/** Languages offered in the recorder, with their Windows culture names. */
export const VOICE_LANGUAGES = Object.freeze({
  en: { label: 'English', culture: 'en-US' },
  ta: { label: 'தமிழ்', culture: 'ta-IN' },
  hi: { label: 'हिन्दी', culture: 'hi-IN' },
  te: { label: 'తెలుగు', culture: 'te-IN' },
  kn: { label: 'ಕನ್ನಡ', culture: 'kn-IN' },
  ml: { label: 'മലയാളം', culture: 'ml-IN' },
});

/** The Windows culture for a language; the PC's own variant wins when it matches (en-IN, en-GB…). */
export function windowsCulture(language, systemLocale = navigator.language || '') {
  const entry = VOICE_LANGUAGES[language] || VOICE_LANGUAGES.en;
  const code = language in VOICE_LANGUAGES ? language : 'en';
  return /^[a-z]{2}-[A-Z]{2}$/.test(systemLocale) && systemLocale.startsWith(`${code}-`)
    ? systemLocale
    : entry.culture;
}

/** Nothing to load ahead of time: Windows speech recognition is already on the PC. */
export function warmUpTranscriber() {}

/**
 * Transcribe a recording.
 *
 * @param {Blob} recording - Whatever MediaRecorder produced.
 * @param {{language?: string}} [options] - A VOICE_LANGUAGES key; English by default.
 * @returns {Promise<{text: string, engine: 'windows'}>}
 */
export async function transcribe(recording, { language = 'en' } = {}) {
  const lang = language in VOICE_LANGUAGES ? language : 'en';
  const samples = await blobToPcm16k(recording);
  const formData = new FormData();
  formData.append('audio', encodeWav(samples, 16000), 'audio.wav');
  formData.append('language', windowsCulture(lang));
  const response = await apiService.transcribe.audio(formData);
  return { text: (response.data?.text || '').trim(), engine: 'windows' };
}
