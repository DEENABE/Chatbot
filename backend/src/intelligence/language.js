import { detectLanguage } from '../services/languageDetect.js';

/**
 * Which language style the reply should use. Script-based detection (services/languageDetect.js) covers Tamil,
 * Hindi, Telugu, Kannada and Malayalam text; romanised Tamil ("Tanglish") and Hindi ("Hinglish") are written in
 * Latin script, so they are recognised by common function words. Pure heuristics: no model call.
 */
const SCRIPT_NAMES = Object.freeze({
  tam_Taml: 'Tamil',
  hin_Deva: 'Hindi',
  tel_Telu: 'Telugu',
  kan_Knda: 'Kannada',
  mal_Mlym: 'Malayalam',
});
const TANGLISH =
  /\b(?:enna|ennaku|enakku|epdi|eppadi|eppo|enga|sollu|sollunga|solla|panna|pannu|pannunga|pannalam|irukku|iruku|illa|illai|venum|vendam|theriyum|theriyala|puriyala|puriyuthu|konjam|romba|naan|nee|neenga|unga|ungaluku|enoda|ennoda|yen|edhuku|edhu|aana|seri|sari|vanakkam|machan|nanba|da|di|la|thaan|dhaan|kudu|kudunga|paaru|vaa|po)\b/gi;
const HINGLISH =
  /\b(?:kya|kaise|kaisa|kyun|kyon|hai|hain|nahi|nahin|mujhe|mera|meri|tum|aap|batao|bataiye|samjhao|samjhaiye|karo|kijiye|kaun|kahan|accha|acha|theek|bhai|yaar|hoga|chahiye)\b/gi;

export function replyLanguage(message) {
  const text = String(message || '').slice(0, 2000);
  const script = detectLanguage(text);
  if (script.language && SCRIPT_NAMES[script.language])
    return { language: SCRIPT_NAMES[script.language], style: 'native-script' };
  const words = text.match(/[A-Za-z']+/g) || [];
  if (words.length) {
    const tamil = (text.match(TANGLISH) || []).length;
    const hindi = (text.match(HINGLISH) || []).length;
    // Two or more marker words (or one in a very short message) is a reliable signal; a single "da" in a long
    // English paragraph is not.
    const enough = (count) => count >= 2 || (count === 1 && words.length <= 4);
    if (enough(tamil) && tamil >= hindi) return { language: 'Tanglish', style: 'romanised' };
    if (enough(hindi)) return { language: 'Hinglish', style: 'romanised' };
  }
  return { language: 'English', style: 'default' };
}

export function languageGuidance({ language }) {
  if (language === 'English') return '';
  if (language === 'Tanglish')
    return 'LANGUAGE: The user writes in Tanglish (Tamil in English letters). Reply in the same natural Tanglish style; keep technical terms in English.';
  if (language === 'Hinglish')
    return 'LANGUAGE: The user writes in Hinglish (Hindi in English letters). Reply in the same natural Hinglish style; keep technical terms in English.';
  return `LANGUAGE: The user writes in ${language}. Reply in ${language} script; keep technical terms, code and commands in English.`;
}
