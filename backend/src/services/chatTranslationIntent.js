import { AUTO } from './languageRegistry.js';

/**
 * Deterministic detector for chat messages asking to translate attached/uploaded documents
 * (English, native Indic scripts, and Tanglish).
 *
 * Examples matched:
 *   - "translate this to Tamil"
 *   - "translate this document into Hindi and generate a Word file"
 *   - "Tamil la translate pannu and give pdf"
 *   - "from English to Telugu translate"
 *   - "இந்த ஆவணத்தை ஆங்கிலத்தில் மொழிபெயர்"
 */

const TRANSLATE_VERB =
  /\b(?:translat(?:e|ed|ing|ion)|convert\s+(?:the\s+)?language|mozhi\s*peyar|molipeyar|anuvad)\b|மொழி\s*பெயர்|अनुवाद|ಅನುವಾದ|అనువాద|വിവർത്തന/i;

const LANGUAGE_PATTERNS = [
  ['eng_Latn', /\b(?:english|eng|angilam|aangilam)\b|ஆங்கில|अंग्रेज़|अंग्रेजी|ఇంగ్లీష్|ಇಂಗ್ಲಿಷ್|ഇംഗ്ലീഷ്/i],
  ['hin_Deva', /\b(?:hindi|hin|indhi)\b|हिन्दी|हिंदी|ஹிந்தி|இந்தி|హిందీ|ಹಿಂದಿ|ഹിന്ദി/i],
  ['tam_Taml', /\b(?:tamil|tam|tamizh)\b|தமிழ்|தமிழி|तमिल|తమిళ|ತಮಿಳು|തമിഴ്/i],
  ['kan_Knda', /\b(?:kannada|kan)\b|ಕನ್ನಡ|கன்னட|कन्नड़|కన్నడ|കന്നഡ/i],
  ['tel_Telu', /\b(?:telugu|tel)\b|తెలుగు|தெலுங்கு|तेलुगु|ತೆಲುಗು|തെലുങ്ക്/i],
  ['mal_Mlym', /\b(?:malayalam|mal)\b|മലയാളം|மலையாள|मलयालम|మలయాళం|ಮಲಯಾಳಂ/i],
];

const OUTPUT_FORMAT_PATTERNS = [
  ['pdf', /\bpdf\b/i],
  ['docx', /\b(?:ms[ -]?word|word(?:\s+(?:file|doc|document))?|docx)\b|வேர்ட்/i],
  ['xlsx', /\b(?:excel|xlsx|spreadsheet|workbook)\b|எக்செல்/i],
  ['pptx', /\b(?:ppt|pptx|powerpoint|slides?|presentation)\b/i],
  ['csv', /\bcsv\b/i],
  ['md', /\b(?:markdown|md)\b/i],
  ['txt', /\b(?:txt|plain\s*text|text\s*file|notepad)\b/i],
  ['html', /\bhtml\b/i],
];

function findLanguageCode(fragment) {
  if (!fragment) return null;
  for (const [code, rx] of LANGUAGE_PATTERNS) {
    if (rx.test(fragment)) return code;
  }
  return null;
}

function findOutputFormat(text) {
  for (const [fmt, rx] of OUTPUT_FORMAT_PATTERNS) {
    if (rx.test(text)) return fmt;
  }
  return 'auto';
}

/**
 * @param {string} message
 * @returns {null | { sourceLanguage: string, targetLanguage: string | null, outputFormat: string }}
 */
export function detectDocumentTranslationRequest(message) {
  const text = String(message || '').trim();
  if (!text || !TRANSLATE_VERB.test(text)) return null;

  const outputFormat = findOutputFormat(text);

  // Explicit "from <source> to/into <target>" pattern
  const fromTo = text.match(
    /\bfrom\s+([\p{L}\s]{2,25}?)\s+(?:to|into)\s+([\p{L}\s]{2,25}?)(?=\s+(?:and|as|in|file|doc|docx|pdf|excel|xlsx|word|format|please)\b|[.,;!?]|$)/iu,
  );
  if (fromTo) {
    const src = findLanguageCode(fromTo[1]);
    const tgt = findLanguageCode(fromTo[2]);
    if (tgt) {
      return {
        sourceLanguage: src || AUTO,
        targetLanguage: tgt,
        outputFormat,
      };
    }
  }

  // "<source> to <target>" pattern (e.g. "english to tamil translate")
  const pairMatch = text.match(
    /([\p{L}]{3,20})\s*(?:to|->|→)\s*([\p{L}]{3,20})/iu,
  );
  if (pairMatch) {
    const src = findLanguageCode(pairMatch[1]);
    const tgt = findLanguageCode(pairMatch[2]);
    if (tgt && src !== tgt) {
      return {
        sourceLanguage: src || AUTO,
        targetLanguage: tgt,
        outputFormat,
      };
    }
  }

  // "to/into/in <target>" pattern (check every occurrence so "in the folder to Tamil" still finds Tamil)
  for (const m of text.matchAll(/\b(?:to|into|in)\s+([\p{L}]{3,20})\b/giu)) {
    const tgt = findLanguageCode(m[1]);
    if (tgt) {
      return { sourceLanguage: AUTO, targetLanguage: tgt, outputFormat };
    }
  }

  // Tanglish / native script mentions (e.g. "tamil la translate pannu", "இந்தியில் மொழிபெயர்")
  const mentioned = [];
  for (const [code, rx] of LANGUAGE_PATTERNS) {
    const m = text.match(rx);
    if (m) mentioned.push({ code, index: m.index ?? 0 });
  }
  mentioned.sort((a, b) => a.index - b.index);

  if (mentioned.length >= 2) {
    return {
      sourceLanguage: mentioned[0].code,
      targetLanguage: mentioned[mentioned.length - 1].code,
      outputFormat,
    };
  }
  if (mentioned.length === 1) {
    return {
      sourceLanguage: AUTO,
      targetLanguage: mentioned[0].code,
      outputFormat,
    };
  }

  // User asked to translate the attached document without naming a target language.
  return {
    sourceLanguage: AUTO,
    targetLanguage: null,
    outputFormat,
  };
}
