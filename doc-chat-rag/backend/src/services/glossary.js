// Minimal terminology/glossary mechanism applied before English-source translation.

const GLOSSARY = Object.freeze({
  bearing: { tam_Taml: 'தாங்கி' },
  shaft: { tam_Taml: 'தண்டு' },
});

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Replaces known glossary terms in `text` with their pre-approved
 * translation for `targetLanguage`, matching whole words only.
 * Only applies when `sourceLanguage` is English.
 */
export function applyGlossary(text, sourceLanguage, targetLanguage) {
  if (sourceLanguage !== 'eng_Latn' || !text) return text;

  let result = text;
  for (const [term, translations] of Object.entries(GLOSSARY)) {
    const replacement = translations[targetLanguage];
    if (!replacement) continue;
    const pattern = new RegExp(`\\b${escapeRegExp(term)}\\b`, 'gi');
    result = result.replace(pattern, replacement);
  }
  return result;
}
