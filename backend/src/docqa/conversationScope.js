// Which of a conversation's uploads a follow-up question (sent without new files) is about.
// Searching every file in the chat let an earlier PDF answer questions about the Excel
// uploaded after it, so a follow-up stays on the latest upload unless it names another file.

import { parseInlineKnowledgeMentions } from './ragPipeline.js';

const ALL_FILES =
  /\b(?:both|compare|comparison|all\s+(?:the\s+|my\s+|these\s+|of\s+the\s+)?(?:files|documents|docs|uploads|attachments)|every\s+(?:file|document|upload))\b|(?:^|\s)#(?:all|files|documents|docs)\b/i;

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
/** Uploads the message names by file name ("what does the leave policy say" → leave-policy.txt) or Open-WebUI `#filename` tag. */
export function namedDocuments(documents, message) {
  const question = words(message);
  const inline = parseInlineKnowledgeMentions(message, { chatDocuments: documents });
  const inlineSet = new Set(inline.matchedDocumentIds);
  return documents.filter((doc) => {
    if (inlineSet.has(doc.id)) return true;
    const stem = words(String(doc.name).replace(/\.[^.]+$/, '')).trim();
    return stem.length >= 3 && question.includes(` ${stem} `);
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
