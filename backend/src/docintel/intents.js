import { asksForFormat, messagePath } from '../fileagent/intent.js';
import { findColumnMentions, requestedOutput, wantedFormat } from './router.js';
import { isSpreadsheetEditMessage } from './editParser.js';
import { normKey } from './values.js';

/**
 * File-intelligence intents, detected deterministically from natural language
 * (English, Tamil, Tanglish). `classifyFileIntent` names the intent for any
 * message; `routeIntelligence` turns the intents that are new to the Document
 * Intelligence agent (analyze, validate, merge, split, consolidated report,
 * project/folder analysis) into tasks. Everything else keeps its existing route.
 */

export const INTENTS = Object.freeze([
  'READ', 'SEARCH', 'SUMMARIZE', 'ANALYZE', 'FILTER', 'SORT', 'GROUP', 'COUNT', 'CALCULATE',
  'COMPARE', 'MERGE', 'SPLIT', 'CONVERT', 'EXPORT', 'GENERATE_REPORT', 'GENERATE_DOCUMENT',
  'GENERATE_SPREADSHEET', 'GENERATE_PRESENTATION', 'EXTRACT_DATA', 'TRANSFORM_DATA', 'VALIDATE', 'QA',
]);

const RX = {
  ANALYZE: /\b(?:analy[sz]e|analy[sz]is|analytics|insights?|profil(?:e|ing)|statistics|stats|eda|explore (?:the|this) data|data overview|aaraai|aaraaichi|aayvu)\b|பகுப்பாய்வு|ஆய்வு/i,
  VALIDATE: /\b(?:validat(?:e|ion)|data quality|quality check|check (?:the |this )?(?:data|file|sheet|errors?|quality)|missing values?|invalid (?:values?|rows?|data)|errors? in (?:the |this )?(?:data|file|sheet)|sari paaru)\b|சரிபார்/i,
  MERGE: /\b(?:merge|combine|consolidate|join|append|stack|union)\b|இணை|ஒன்றாக்கு/i,
  SPLIT: /\bsplit\b|\bseparate (?:sheets?|files?)\b|\b(?:one|separate) (?:sheet|file) (?:for|per) each\b|பிரி/i,
  COMPARE: /\b(?:compare|comparison|difference|differences|diff|vs\.?|versus|vithyasam)\b|ஒப்பிடு|வித்தியாச/i,
  SUMMARIZE: /\b(?:summar(?:y|ies|ise|ize)|tl;?dr|gist|key points|surukkam)\b|சுருக்க/i,
  CONVERT: /\b(?:convert|conversion|turn .* into|change .* to|maathu|mathu)\b|மாற்று/i,
  EXPORT: /\b(?:export|download|save as)\b/i,
  GENERATE: /\b(?:create|generate|make|prepare|build|produce|draft|write|give me|ready pannu|uruvaakku)\b|உருவாக்கு|தயார்/i,
  REPORT: /\b(?:report|summary sheet|dashboard|overview|statement)\b|அறிக்கை|ரிப்போர்ட்/i,
  PRESENTATION: /\b(?:ppt|pptx|powerpoint|power point|presentation|slides?|slide deck|deck)\b/i,
  SPREADSHEET: /\b(?:excel|xlsx|spreadsheet|workbook)\b|எக்செல்/i,
  SEARCH: /\b(?:search|find|look for|where is|occurrences? of)\b|தேடு/i,
  FILTER: /\b(?:filter|where|only|whose|rows? with|records? with)\b|வடிகட்டு/i,
  SORT: /\b(?:sort(?:ed)?|order(?:ed)? by|rank|top \d+|bottom \d+|highest|lowest|ascending|descending)\b/i,
  GROUP: /\b(?:group(?:ed)? by|by each|per|wise|breakdown|pivot)\b|வாரியாக/i,
  COUNT: /\b(?:count|how many|number of|ethana|evlo per)\b|எத்தனை/i,
  CALCULATE: /\b(?:sum|total|average|avg|mean|median|min(?:imum)?|max(?:imum)?|calculate|percent(?:age)?|ratio|mothama?)\b|கணக்கிடு|மொத்த/i,
  EXTRACT: /\b(?:extract|pull out|get all|list all|collect)\b|பிரித்தெடு/i,
  TRANSFORM: /\b(?:edit|modify|update|revise|rewrite|clean|rename|replace|transform|reshape|fill (?:empty|blank|missing)|(?:remove|delete|drop) (?:duplicates|blank|empty|columns?|cols?|rows?|records?|points?|bullets?|items?|sections?|paragraphs?)|(?:add|create|insert|append) (?:a |an |new |this |that )?(?:columns?|cols?|rows?|records?|points?|bullets?|items?|sections?|paragraphs?|notes?)|dedupe|trim)\b|திருத்து|நீக்கு|சேர்/i,
  READ: /\b(?:read|open|show|display|list|what(?:'s| is) in|columns|sheets|structure)\b|காட்டு/i,
  PROJECT: /\b(?:project|folder|directory|repo(?:sitory)?|codebase|source code)\b/i,
  PROJECT_ACTION: /\b(?:analy[sz]e|analy[sz]is|report|architecture|scan|summar(?:y|ise|ize)|overview|structure|document(?:ation)?|inventory|audit|explain|map)\b/i,
};

// "analyze which model is best", "analyse what drives the trend", "which model is best": analysis as
// reasoning about the content. That is a question to answer from the documents, not a profile of their
// tables (row counts, totals, data quality).
const OPEN_ANALYSIS =
  /\banaly[sz](?:e|is|ing)\b(?:\s+[\p{L}\p{N}'-]+){0,4}?\s+(?:which|what|who|whom|whose|why|how|whether|if|where|when)\b|\b(?:which|what|who)\b[^.?!\n]{0,60}\b(?:best|better|worst|leading|recommended|winner|strongest|fastest|cheapest)\b|\bshould (?:i|we) (?:use|choose|pick|buy)\b/iu;

/**
 * A request for the table profile ("Analyze this", "data insights", "statistics"). With no file asked for,
 * "analyze which … is best" is a question instead; with a file ("… as a PDF report") the report still runs.
 */
export function wantsDataAnalysis(message, output = null) {
  const t = String(message || '');
  return RX.ANALYZE.test(t) && !(OPEN_ANALYSIS.test(t) && !output);
}

/** Intent name for a message (used for routing logs, status lines and tests). */
export function classifyFileIntent(message, { documents = 0 } = {}) {
  const t = String(message || '');
  if (RX.COMPARE.test(t) && documents >= 2) return 'COMPARE';
  if (RX.MERGE.test(t) && documents >= 2) return 'MERGE';
  if (RX.SPLIT.test(t)) return 'SPLIT';
  if (RX.VALIDATE.test(t)) return 'VALIDATE';
  const out = requestedOutput(t) || (RX.PRESENTATION.test(t) ? 'pptx' : null);
  const analyze = wantsDataAnalysis(t, out);
  if (RX.GENERATE.test(t) || (out && (RX.REPORT.test(t) || analyze || RX.SUMMARIZE.test(t)))) {
    if (out === 'pptx' || RX.PRESENTATION.test(t)) return 'GENERATE_PRESENTATION';
    if (out === 'xlsx' && !RX.REPORT.test(t)) return 'GENERATE_SPREADSHEET';
    if (RX.REPORT.test(t) || analyze) return 'GENERATE_REPORT';
    if (out) return 'GENERATE_DOCUMENT';
  }
  if (analyze) return 'ANALYZE';
  if (RX.SUMMARIZE.test(t)) return 'SUMMARIZE';
  if (RX.CONVERT.test(t) && wantedFormat(t)) return 'CONVERT';
  if (RX.EXPORT.test(t) || (asksForFormat(t) && wantedFormat(t))) return 'EXPORT';
  if (RX.EXTRACT.test(t)) return 'EXTRACT_DATA';
  if (RX.TRANSFORM.test(t)) return 'TRANSFORM_DATA';
  if (RX.GROUP.test(t) && RX.CALCULATE.test(t)) return 'GROUP';
  if (RX.COUNT.test(t)) return 'COUNT';
  if (RX.CALCULATE.test(t)) return 'CALCULATE';
  if (RX.SORT.test(t)) return 'SORT';
  if (RX.GROUP.test(t)) return 'GROUP';
  if (RX.SEARCH.test(t)) return 'SEARCH';
  if (RX.FILTER.test(t)) return 'FILTER';
  if (RX.READ.test(t)) return 'READ';
  return 'QA';
}

const DETERMINISTIC = new Set([
  'COMPARE', 'MERGE', 'SPLIT', 'VALIDATE', 'CONVERT', 'EXPORT', 'ANALYZE', 'CALCULATE', 'COUNT',
  'GENERATE_REPORT', 'GENERATE_DOCUMENT', 'GENERATE_SPREADSHEET', 'GENERATE_PRESENTATION',
  'TRANSFORM_DATA',
]);
/**
 * An instruction with an exact, file-based answer ("compare these files", "calculate total
 * amount", "create a Word report"). The chat route lets the Document Intelligence agent try
 * these first even when the query router would mix in outside knowledge; the agent returns
 * null when it cannot answer and docqa + the model take over. Questions are not included.
 */
export function isDeterministicFileRequest(message, documents = 0) {
  const t = String(message || '').trim();
  if (!t || /\?\s*$/.test(t)) return false;
  if (/^\s*(?:who|what|why|how|when|where|which|whose|is|are|was|were|does|do|did|can|could|should|would|will)\b/i.test(t))
    return false;
  return DETERMINISTIC.has(classifyFileIntent(t, { documents }));
}

/** "Merge / combine / join these files" (not "remove duplicates" or other one-table cleanup). */
export function wantsDatasetMerge(message) {
  const t = String(message || '');
  return RX.MERGE.test(t) && !/\b(?:duplicates?|dedupe|blank|empty|trim|clean)\b/i.test(t);
}

/** Existing agent actions → intent names. */
export const ACTION_INTENT = Object.freeze({
  range: 'FILTER', row_range: 'FILTER', lookup: 'READ', filter: 'FILTER', aggregate: 'CALCULATE', group: 'GROUP',
  duplicates: 'VALIDATE', search: 'SEARCH', inspect: 'READ', pages: 'EXTRACT_DATA',
  summarize: 'SUMMARIZE', explain: 'QA', compare: 'COMPARE', convert: 'CONVERT',
  generate: 'GENERATE_REPORT', edit: 'TRANSFORM_DATA', export: 'EXPORT', analyze: 'ANALYZE',
  validate: 'VALIDATE', merge: 'MERGE', split: 'SPLIT', project: 'ANALYZE', clarify: 'QA', failed: 'READ',
});

/** "merge on EmpID", "join by Product ID", "match on code" → column. */
function joinColumn(text, docs) {
  const m = String(text).match(/\b(?:on|by|using|via|with key|matching|match(?:ed)? on)\s+(?:the\s+)?["']?([\p{L}\p{N} _-]{1,40}?)["']?(?:\s+column)?(?:\s|$|[,.;])/iu);
  if (!m) return null;
  const want = normKey(m[1]);
  const cols = docs.flatMap((d) => d.tables.flatMap((t) => t.columns));
  return cols.find((c) => normKey(c) === want) || null;
}

const LANGUAGE = (t) => (/\b(?:in tamil|tamil(?:-| )?(?:la|il))\b|தமிழில்/i.test(t) ? 'ta' : 'en');

/** Output format for a report request; PowerPoint words count, "summary" alone does not. */
function outputOf(text) {
  if (RX.PRESENTATION.test(text) && !/\b(?:from|of|in) (?:the |this )?(?:ppt|pptx|powerpoint|presentation|slides?)\b/i.test(text)) return 'pptx';
  return requestedOutput(text) || null;
}

/**
 * Tasks for the new intents, or null to let the existing router decide.
 * @param {string} message
 * @param {Array<{id, name, kind, tables: Array<{name, columns}>}>} docs parsed documents
 */
export function routeIntelligence(message, docs) {
  const text = String(message || '').trim();
  if (!text) return null;
  const language = LANGUAGE(text);
  // Folder / project analysis: a real path in the message, no attachments needed.
  const folder = messagePath(text);
  if (folder && RX.PROJECT_ACTION.test(text) && (RX.PROJECT.test(text) || /\\$/.test(folder) || !/\.[a-z0-9]{2,5}$/i.test(folder)))
    return { action: 'project', path: folder, output: outputOf(text), intent: 'ANALYZE', language, documents: [] };
  if (!docs.length) return null;
  const tabular = docs.filter((d) => d.tables?.length);
  const output = outputOf(text);
  const ids = (list) => list.map((d) => d.id);
  if (tabular.length >= 2 && RX.MERGE.test(text) && !RX.COMPARE.test(text)) {
    const key = joinColumn(text, tabular);
    const mode = /\bjoin\b|\bmatch(?:ing|ed)?\b|\blookup\b/i.test(text) || key ? 'join' : 'stack';
    return { action: 'merge', mode, key, output: output || 'xlsx', documents: ids(tabular), intent: 'MERGE', language };
  }
  if (tabular.length && RX.SPLIT.test(text)) {
    const cols = tabular[0].tables.flatMap((t) => t.columns);
    const by = text.match(/\b(?:by|per|on|for each)\s+(?:the\s+)?["']?([\p{L}\p{N} _-]{1,40}?)["']?(?:\s+column)?(?:\s|$|[,.;])/iu)?.[1];
    const column = by ? cols.find((c) => normKey(c) === normKey(by)) || findColumnMentions(by, cols)[0]?.column || null : null;
    return { action: 'split', column, output: output || 'xlsx', documents: [tabular[0].id], intent: 'SPLIT', language, columns: cols };
  }
  if (tabular.length && RX.VALIDATE.test(text) && !RX.COMPARE.test(text))
    return { action: 'validate', output, documents: ids(tabular), intent: 'VALIDATE', language };
  // Explicit spreadsheet or document edits stay with the edit router instead of analyze/report.
  if (isSpreadsheetEditMessage(text)) return null;
  const analyze =
    wantsDataAnalysis(text, output) || (RX.SUMMARIZE.test(text) && output && ['xlsx', 'pptx'].includes(output));
  const report = RX.GENERATE.test(text) && (RX.REPORT.test(text) || output) && !RX.COMPARE.test(text);
  // Analysis of data: "Analyze this", "data insights", "Excel summary", "analysis report as PPT".
  if (tabular.length && analyze && !RX.COMPARE.test(text))
    return { action: 'analyze', output, documents: ids(tabular), intent: output ? 'GENERATE_REPORT' : 'ANALYZE', language };
  // One report over several files (data and/or documents), or any report as slides.
  if (report && (tabular.length >= 2 || (docs.length >= 2 && tabular.length) || (output === 'pptx' && tabular.length)))
    return { action: 'analyze', output: output || 'docx', documents: ids(docs), intent: output === 'pptx' ? 'GENERATE_PRESENTATION' : 'GENERATE_REPORT', language, consolidated: docs.length > 1 };
  return null;
}
