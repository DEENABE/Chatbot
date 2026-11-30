// Which of a conversation's uploads a follow-up question (sent without new files) is about.
// Searching every file in the chat let an earlier PDF answer questions about the Excel
// uploaded after it, so a follow-up stays on the latest upload unless it names another file.

import { parseInlineKnowledgeMentions } from './ragPipeline.js';
import { fuzzyTokenMatch } from './structuredStore.js';

const ALL_FILES =
  /\b(?:both|compare|comparison|all\s+(?:the\s+|my\s+|these\s+|of\s+the\s+)?(?:files|documents|docs|uploads|attachments|library)|every\s+(?:file|document|upload))\b|(?:^|\s)#(?:all|files|documents|docs|library)\b/i;

// "in the pdf", "excel-la", "from the word file" point at an upload; "Generate PDF" or
// "convert to excel" ask for an output format and must not.
const pointsAt = (kind) =>
  new RegExp(
    `(?:\\b(?:in|from|of|on|inside|uploaded|attached)\\s+(?:the\\s+|that\\s+|this\\s+|my\\s+)?(?:${kind})\\b|\\b(?:that|this)\\s+(?:${kind})\\b|\\b(?:${kind})[\\s-]*(?:la|lla|il|ile|file|document|doc|data|sheet)\\b)`,
    'i',
  );
const FILE_KINDS = [
  [pointsAt('pdfs?'), /\.pdf$/i],
  [
    pointsAt('excel|xlsx?|xlsm|csv|tsv|spread\\s*sheets?|work\\s*books?'),
    /\.(?:xlsx|xlsm|xls|csv|tsv)$/i,
  ],
  [pointsAt('docx?|word'), /\.docx?$/i],
  [pointsAt('pptx?|power\\s*point|slides'), /\.pptx?$/i],
];

const words = (text) =>
  ` ${String(text || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()} `;

/**
 * @param {{id:string, name:string}[]} documents the conversation's uploads
 * @param {string[]} latestIds documents attached to the most recent upload message
 * @param {string} message the question
 * @param {string[]} [preferredIds] documents the question's content matched (or the previous answer cited)
 * @returns {string[]} document ids to search
 */
// Generic filename segments that should never match an unrelated question on their own.
const GENERIC_FILENAME_TOKENS = new Set(
  `edited edit final draft copy new old latest updated revised backup sample example test demo
  temp tmp data records record report reports guide manual handbook policy policies document
  documents doc docs file files sheet sheets notes note list table summary overview analysis
  details detail info resume cv invoice statement contract agreement presentation deck slides
  book workbook project system plan form template version ver rev page part section chapter
  appendix attachment upload export output input result results pdf docx xlsx pptx csv txt
  and the for with from into about your our this that`
    .split(/\s+/)
    .filter(Boolean),
);

/** Distinctive tokens in a document filename (stripping extension and generic suffix words). */
export function documentNameTokens(filename) {
  const stem = words(String(filename || '').replace(/\.[^.]+$/, '')).trim();
  return stem
    .split(/\s+/)
    .filter((token) => token.length >= 5 && !/^\d+$/.test(token) && !GENERIC_FILENAME_TOKENS.has(token));
}

/**
 * Uploads the message names by file name ("what does the leave policy say" → leave-policy.txt,
 * "what about deenthayalan details" → Deenathayalan_S-edited.pdf) or Open-WebUI `#filename` tag.
 */
export function namedDocuments(documents, message) {
  const question = words(message);
  const questionTokens = question.trim().split(/\s+/).filter((t) => t.length >= 4);
  const inline = parseInlineKnowledgeMentions(message, { chatDocuments: documents });
  const inlineSet = new Set(inline.matchedDocumentIds);
  return documents.filter((doc) => {
    if (inlineSet.has(doc.id)) return true;
    const rawStem = String(doc.name || '').replace(/\.[^.]+$/, '');
    const stem = words(rawStem).trim();
    if (stem.length >= 3 && question.includes(` ${stem} `)) return true;
    // Strip common revision suffixes like "-edited", "_final", "_v2", " (1)" before checking stem.
    const cleanStem = words(
      rawStem.replace(/(?:[-_\s]+(?:edited|final|draft|copy|updated|revised|v\d+)|\s*\(\d+\))+$/gi, ''),
    ).trim();
    if (cleanStem.length >= 3 && question.includes(` ${cleanStem} `)) return true;
    // Distinctive filename token match (exact or typo-tolerant for longer names like "Deenathayalan").
    const distinctive = documentNameTokens(doc.name);
    if (!distinctive.length) return false;
    // If a filename has only 1 distinctive token (e.g. Deenathayalan_S-edited.pdf -> ["deenathayalan"]),
    // matching that distinctive token identifies the document. If a filename has multiple distinctive
    // tokens (e.g. Vulnerability_Analysis_and_Remediation_Guide.docx -> ["vulnerability", "remediation"]),
    // require either a multi-token match or a very distinctive (>= 8 chars) token alongside file/doc context,
    // or exact match of >= 2 tokens so ordinary speech doesn't false-trigger.
    const matched = distinctive.filter((dt) =>
      questionTokens.some((qt) => qt === dt || fuzzyTokenMatch(qt, dt)),
    );
    if (!matched.length) return false;
    if (distinctive.length === 1) return matched[0].length >= 7;
    return matched.length >= 2;
  });
}

/** Uploads of the kind the message points at ("in the pdf", "excel-la"). */
export function documentsOfMentionedKind(documents, message) {
  const kinds = FILE_KINDS.filter(([word]) => word.test(message || '')).map(([, ext]) => ext);
  return documents.filter((doc) => kinds.some((ext) => ext.test(doc.name)));
}

/** "in the pdf", "from the excel", "this word file": the message points at an upload by its kind. */
export const mentionsUploadKind = (message) =>
  FILE_KINDS.some(([word]) => word.test(message || ''));

/** "both", "compare", "all the files": the message is about every upload in the chat. */
export const mentionsAllFiles = (message) => ALL_FILES.test(message || '');

export function pickConversationDocuments(documents, latestIds, message, preferredIds = []) {
  const ids = (list) => list.map((doc) => doc.id);
  if (documents.length <= 1 || ALL_FILES.test(message || '')) return ids(documents);

  const named = namedDocuments(documents, message);
  if (named.length) return ids(named);

  const byKind = documentsOfMentionedKind(documents, message);
  if (byKind.length) return ids(byKind);

  // The files whose content the question matches, or that the answer it follows cited.
  const preferred = documents.filter((doc) => preferredIds.includes(doc.id));
  if (preferred.length) return ids(preferred);

  const latest = documents.filter((doc) => latestIds.includes(doc.id));
  return latest.length ? ids(latest) : ids(documents);
}
