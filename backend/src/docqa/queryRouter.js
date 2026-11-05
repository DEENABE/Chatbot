// Query routing for chats that carry uploaded documents.
//
// Uploading a file used to scope EVERY later message in that chat to the file: a general
// question ("who invented Python?") was searched in the PDF, the prompt forbade general
// knowledge, and the model answered that the document did not contain it. This module
// decides, per message, whether the documents are needed at all:
//
//   DOCUMENT_QUERY   the question is about the uploads        → retrieve, answer from them
//   GENERAL_QUERY    the uploads are irrelevant to it          → no retrieval, plain chat
//   HYBRID_QUERY     needs the uploads AND outside knowledge   → retrieve, label both parts
//   FOLLOW_UP_QUERY  continues the previous turn               → inherits that turn's mode
//
// The decision uses evidence, not example questions: explicit references to the uploads,
// how much of the question's vocabulary actually occurs in them (keyword index), how close
// it is to their passages (embeddings), and how the previous answer used them. Only when
// that evidence is inconclusive is the local model asked; any failure there leaves HYBRID,
// which uses the documents where they help but never refuses a general question.
import { keywordTokens, searchRows, searchTextChunks } from './structuredStore.js';
import { mentionsAllFiles, mentionsUploadKind, namedDocuments } from './conversationScope.js';
import { detectFileTask } from '../fileagent/intent.js';

export const QUERY_TYPES = Object.freeze({
  DOCUMENT: 'DOCUMENT_QUERY',
  GENERAL: 'GENERAL_QUERY',
  HYBRID: 'HYBRID_QUERY',
  FOLLOW_UP: 'FOLLOW_UP_QUERY',
});

/** How the answer uses the documents; a FOLLOW_UP resolves to one of these. */
export const ANSWER_MODES = Object.freeze({
  DOCUMENT: 'document',
  GENERAL: 'general',
  HYBRID: 'hybrid',
});

const num = (name, fallback) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};
export const thresholds = () => ({
  // Share of the question's subject keywords that one document's best passages/rows contain.
  strongCoverage: num('DOCQA_ROUTER_STRONG_COVERAGE', 0.6),
  weakCoverage: num('DOCQA_ROUTER_WEAK_COVERAGE', 0.34),
  // Cosine similarity between the question and its closest passage. Measured with
  // nomic-embed-text: questions about a PDF 0.69–0.82, topic-adjacent 0.57–0.61 (left to
  // the model tie-break), unrelated general questions 0.32–0.47.
  strongSimilarity: num('DOCQA_ROUTER_STRONG_SIMILARITY', 0.68),
  weakSimilarity: num('DOCQA_ROUTER_WEAK_SIMILARITY', 0.52),
});

// Words that can only mean an upload in this chat.
const FILE_WORDS =
  'documents?|docs?|files?|pdfs?|attachments?|uploads?|spread\\s*sheets?|work\\s*books?|excel|csv|slide\\s*deck|images?|photos?|pictures?|screenshots?|scans?';
// Words that mean an upload when pointed at ("this report", "the attached contract").
const PASSAGE_WORDS = `${FILE_WORDS}|reports?|papers?|sheets?|slides?|deck|presentation|text|passage|chapters?|sections?|pages?|paragraphs?|tables?|appendix|clauses?|contract|agreement|policy|manual|handbook|resume|cv|invoice|statement|article|notes|content|contents`;
const W = '[\\p{L}\\d-]+\\s+';
// Unambiguous: "this document", "the uploaded report", "page 3", "in the pdf".
const STRONG_REFERENCE = [
  new RegExp(
    `\\b(?:this|that|these|those|uploaded|attached|above|given|provided|shared)\\s+(?:${W}){0,2}?(?:${PASSAGE_WORDS})\\b`,
    'iu',
  ),
  new RegExp(`\\b(?:the|my|our|your)\\s+(?:uploaded|attached|shared|given)\\b`, 'iu'),
  new RegExp(
    `\\b(?:both|all|each|every|two|these)\\s+(?:of\\s+)?(?:the\\s+|my\\s+|these\\s+)?(?:${FILE_WORDS})\\b`,
    'iu',
  ),
  /\b(?:page|section|chapter|slide|clause|appendix|para(?:graph)?)\s+(?:no\.?\s*)?\d+\b/i,
];
// Usually an upload, but also ordinary speech ("read the file line by line in Python").
const WEAK_REFERENCE = [
  new RegExp(`\\b(?:the|my|our|your)\\s+(?:${FILE_WORDS})\\b`, 'iu'),
  new RegExp(
    `\\b(?:in|from|according\\s+to|as\\s+per|based\\s+on|inside|within|throughout)\\s+(?:the|my|our|your)\\s+(?:${W}){0,1}?(?:${PASSAGE_WORDS})\\b`,
    'iu',
  ),
  /\b(?:uploaded|attached)\b/i,
];
// Asks for knowledge from outside the uploads, alongside them.
const EXTERNAL =
  /\b(?:current|currently|latest|modern|today'?s?|nowadays|recent|up[- ]to[- ]date|outdated|state[- ]of[- ]the[- ]art|industry|real[- ]world|in general|generally|general knowledge|your (?:own )?knowledge|outside|beyond|best practices?|standards?|elsewhere|other sources|market|is (?:it|this|that) (?:true|correct|accurate|right|valid)|fact[- ]?check)\b/i;
const COMPARISON =
  /\b(?:compare[sd]?|comparing|comparison|contrast|versus|vs\.?|relate[sd]?|relation)\b/i;
// Continues the previous turn instead of stating a new subject.
const CONTINUATION =
  /^\s*(?:and|also|what about|how about|what else|tell me more|more (?:on|about)|elaborate|go on|continue|expand(?: on)?|say more|explain (?:more|further)|can you (?:elaborate|expand|explain (?:more|further)))\b/i;
const ORDINAL_REFERENCE =
  /\b(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|last|previous|next|final|1st|2nd|3rd|\d+(?:st|nd|rd|th))\s+(?:point|item|one|step|bullet|reason|option|example|part|answer|line|row|entry|idea|benefit|advantage|disadvantage|risk|issue)s?\b|\b(?:point|item|step|bullet|option|reason)\s+(?:no\.?\s*|number\s*)?\d+\b/i;
const ANAPHORA =
  /\b(?:it|its|this|that|these|those|they|them|their|theirs|he|she|him|her|his|above|same|such|former|latter)\b/i;
// Words that only frame a request or name a file; they say nothing about its subject.
const REQUEST_WORDS = new Set(
  `explain explanation summarize summarise summary summaries describe description overview
  gist outline main key points point topic topics brief briefly short simple simply mean
  means meaning say says said talk talks cover covers covered contain contains written
  mention mentioned mentions discuss discussed discusses kindly read give provide use using
  based according note understand more page pages section sections chapter chapters
  paragraph paragraphs content contents text uploaded attached upload uploads attachment
  attachments pdf pdfs doc docs report reports spreadsheet spreadsheets workbook workbooks
  slide slides deck presentation paper papers image images photo photos picture pictures
  screenshot screenshots scan scans`
    .split(/\s+/)
    .filter(Boolean),
);
// Operation words: "convert to excel", "export as pdf" name an action, not a subject.
const OPERATION_WORDS = new Set(
  `convert conversion export save turn transform translate extract generate create make
  prepare download format edit rewrite into as to word docx xlsx csv json markdown md txt
  html table tables list tamil english version copy`
    .split(/\s+/)
    .filter(Boolean),
);

/** Keywords that carry the subject of the question (request framing and file words removed). */
export function subjectTokens(message) {
  return keywordTokens(message).filter((token) => !REQUEST_WORDS.has(token));
}

/**
 * How the message points at the uploads.
 * @returns {'strong'|'weak'|null}
 */
export function documentReference(message, documents = []) {
  const text = String(message || '');
  if (!text.trim()) return null;
  if (documents.length && namedDocuments(documents, text).length) return 'strong';
  if (mentionsUploadKind(text) || STRONG_REFERENCE.some((pattern) => pattern.test(text)))
    return 'strong';
  return WEAK_REFERENCE.some((pattern) => pattern.test(text)) ? 'weak' : null;
}

/**
 * The message only makes sense as a continuation of the previous turn.
 * @returns {'ordinal'|'reference'|'continuation'|null} ordinal = points into the previous
 *   answer ("the second point"); reference = a pronoun for its subject ("when was it
 *   released?"); continuation = moves on with a new subject ("what about Kotlin?").
 */
export function followUpKind(message) {
  const text = String(message || '').trim();
  if (!text) return null;
  const subject = subjectTokens(text).length;
  if (ORDINAL_REFERENCE.test(text)) return 'ordinal';
  if (CONTINUATION.test(text)) return subject ? 'continuation' : 'reference';
  // "why is that?", "when was it released?": a pronoun stands in for a subject named earlier.
  if (ANAPHORA.test(text) && subject <= 2 && text.split(/\s+/).length <= 8) return 'reference';
  return null;
}

/** Subject keywords (from subjectTokens) that occur in a passage, matching word prefixes. */
export function coveredTokens(tokens, text) {
  const words =
    String(text || '')
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) || [];
  return tokens.filter((token) => tokenCovered(token, words));
}

/** "Compare this document with current technology": the uploads plus outside knowledge. */
export function wantsOutsideKnowledge(message, documentCount = 1) {
  const text = String(message || '');
  if (EXTERNAL.test(text)) return true;
  // "compare both files" compares uploads with each other: the documents answer it alone.
  if (!COMPARISON.test(text)) return false;
  return !(documentCount > 1 && mentionsAllFiles(text.replace(COMPARISON, ' ')));
}

/** A file operation whose only possible object is the upload ("summarize", "convert to excel"). */
export function isBareFileOperation(message) {
  const text = String(message || '');
  if (subjectTokens(text).some((token) => !OPERATION_WORDS.has(token))) return false;
  return !!detectFileTask(text, { hasTextAttachments: true }) && !detectFileTask(text, {});
}

const tokenCovered = (token, words) =>
  words.some(
    (word) =>
      word.startsWith(token) || (token.length >= 5 && word.length >= 4 && token.startsWith(word)),
  );

/**
 * Keyword evidence: the largest share of the question's subject keywords that one of the given
 * documents (all owned by userId) contains in its best-matching passages and rows.
 */
export function lexicalEvidence(message, userId, documentIds, deps = {}) {
  const tokens = subjectTokens(message);
  if (!tokens.length || !documentIds.length)
    return { tokens: tokens.length, coverage: 0, matched: 0, documentIds: [] };
  const chunks = deps.searchTextChunks || searchTextChunks;
  const rows = deps.searchRows || searchRows;
  const query = tokens.join(' ');
  const hits = [
    ...chunks(query, userId, 8, documentIds).map((hit) => ({
      documentId: hit.documentId,
      text: hit.text,
    })),
    ...rows(query, userId, 8, documentIds).map((hit) => ({
      documentId: hit.documentId,
      text: `${hit.sheet} ${(hit.columns || []).join(' ')} ${(hit.data || []).join(' ')}`,
    })),
  ];
  // Per document, the subject keywords found across its matching passages and rows:
  // "list P110 to P115" or "Ravi and Priya" name things that sit in different rows.
  const perDocument = new Map();
  for (const hit of hits) {
    const key = hit.documentId || '';
    const found = perDocument.get(key) || new Set();
    for (const token of coveredTokens(tokens, hit.text)) found.add(token);
    perDocument.set(key, found);
  }
  let matched = 0;
  let best = [];
  for (const [documentId, found] of perDocument) {
    if (!found.size || found.size < matched) continue;
    if (found.size > matched) best = [];
    matched = found.size;
    if (documentId) best.push(documentId);
  }
  // documentIds: the uploads that match the question best — which file it is about.
  return { tokens: tokens.length, coverage: matched / tokens.length, matched, documentIds: best };
}

const level = (value, strong, weak) =>
  value == null ? null : value >= strong ? 'strong' : value < weak ? 'weak' : 'medium';

/** strong / medium / weak relevance of the question to the uploads' content. */
export function evidenceLevel(lexical, similarity) {
  const limits = thresholds();
  const lexicalLevel = lexical?.tokens
    ? level(lexical.coverage, limits.strongCoverage, limits.weakCoverage)
    : null;
  const semanticLevel = level(similarity, limits.strongSimilarity, limits.weakSimilarity);
  if (lexicalLevel === 'strong' || semanticLevel === 'strong') return 'strong';
  if (lexicalLevel === 'medium' || semanticLevel === 'medium') return 'medium';
  return 'weak';
}

const decide = (type, mode, basis, confidence, extra = {}) => ({
  type,
  mode,
  useDocuments: mode !== ANSWER_MODES.GENERAL,
  // strict: answer only from the documents; otherwise a gap may be filled from general
  // knowledge, clearly labelled as such.
  strict: false,
  // broad: about the document as a whole ("summarize this"), so no relevance cut-off.
  broad: false,
  followUp: false,
  ambiguous: false,
  basis,
  confidence,
  ...extra,
});

/**
 * Pure classification over gathered signals.
 * @param {object} s
 * @param {string} s.message
 * @param {{id:string,name:string}[]} s.documents the conversation's uploads
 * @param {boolean} [s.newAttachments] files were attached to this very message
 * @param {{question?:string, mode?:string}|null} [s.previous] the previous turn
 * @param {{tokens:number, coverage:number}|null} [s.lexical] keyword evidence (null = not gathered)
 * @param {number|null} [s.similarity] best cosine similarity to a passage (null = unknown)
 */
export function classifyQuery({
  message,
  documents = [],
  newAttachments = false,
  previous = null,
  lexical = null,
  similarity = null,
}) {
  const text = String(message || '').trim();
  const outside = wantsOutsideKnowledge(text, documents.length);
  const broad = subjectTokens(text).length === 0;
  const reference = documentReference(text, documents);
  const evidence = evidenceLevel(lexical, similarity);

  if (newAttachments) {
    // Files sent with the question are what it is about. Whether a gap may be filled from
    // general knowledge depends on how well the question matches them.
    if (outside)
      return decide(QUERY_TYPES.HYBRID, ANSWER_MODES.HYBRID, 'attachment+outside-knowledge', 0.85, {
        broad,
      });
    const matches = broad || reference || evidence !== 'weak' || !lexical;
    return matches
      ? decide(QUERY_TYPES.DOCUMENT, ANSWER_MODES.DOCUMENT, 'attachment', 0.95, {
          broad,
          strict: true,
        })
      : decide(QUERY_TYPES.HYBRID, ANSWER_MODES.HYBRID, 'attachment+no-content-match', 0.6);
  }
  if (!documents.length)
    return decide(QUERY_TYPES.GENERAL, ANSWER_MODES.GENERAL, 'no-documents', 1);
  if (!text) return decide(QUERY_TYPES.GENERAL, ANSWER_MODES.GENERAL, 'empty', 0.9);

  if (reference) {
    if (outside)
      // "Compare this document with …" sets the whole document against outside knowledge.
      return decide(
        QUERY_TYPES.HYBRID,
        ANSWER_MODES.HYBRID,
        `${reference}-reference+outside-knowledge`,
        0.85,
        {
          broad: broad || reference === 'strong',
        },
      );
    // "read the file line by line in Python" mentions a file without meaning the upload:
    // a weak reference with no matching content answers without refusing.
    if (reference === 'weak' && lexical && !broad && evidence === 'weak')
      return decide(
        QUERY_TYPES.HYBRID,
        ANSWER_MODES.HYBRID,
        'weak-reference+no-content-match',
        0.5,
        {
          ambiguous: true,
        },
      );
    return decide(QUERY_TYPES.DOCUMENT, ANSWER_MODES.DOCUMENT, `${reference}-reference`, 0.9, {
      broad,
      strict: reference === 'strong',
    });
  }

  const followUp = previous?.question ? followUpKind(text) : null;
  if (followUp) {
    const before = previous.mode || ANSWER_MODES.GENERAL;
    const extra = { followUp: true, inheritedFrom: before };
    if (before === ANSWER_MODES.GENERAL)
      // A follow-up to a general answer stays general unless its own words match the uploads.
      return evidence === 'strong'
        ? decide(
            QUERY_TYPES.FOLLOW_UP,
            ANSWER_MODES.DOCUMENT,
            'follow-up:general+content-match',
            0.7,
            extra,
          )
        : decide(QUERY_TYPES.FOLLOW_UP, ANSWER_MODES.GENERAL, 'follow-up:general', 0.8, extra);
    // After a document answer, "the second point" or "why is that?" points back into it;
    // "what about Kotlin?" or "is it raining in Delhi?" with nothing in the uploads about
    // those words may have left them.
    const ownSubject = followUp !== 'ordinal' && subjectTokens(text).length > 0;
    if (ownSubject && lexical && evidence === 'weak')
      return decide(
        QUERY_TYPES.FOLLOW_UP,
        ANSWER_MODES.HYBRID,
        `follow-up:${before}+new-subject`,
        0.5,
        {
          ...extra,
          ambiguous: true,
        },
      );
    return decide(QUERY_TYPES.FOLLOW_UP, before, `follow-up:${before}`, 0.8, extra);
  }

  if (isBareFileOperation(text))
    return decide(QUERY_TYPES.DOCUMENT, ANSWER_MODES.DOCUMENT, 'file-operation', 0.8, {
      broad: true,
      strict: true,
    });
  if (broad) return decide(QUERY_TYPES.GENERAL, ANSWER_MODES.GENERAL, 'no-subject-keywords', 0.8);
  if (!lexical) return decide(QUERY_TYPES.GENERAL, ANSWER_MODES.GENERAL, 'no-evidence', 0.5);
  if (evidence === 'strong')
    return outside
      ? decide(QUERY_TYPES.HYBRID, ANSWER_MODES.HYBRID, 'content-match+outside-knowledge', 0.8)
      : decide(QUERY_TYPES.DOCUMENT, ANSWER_MODES.DOCUMENT, 'content-match', 0.8);
  if (evidence === 'weak')
    return decide(QUERY_TYPES.GENERAL, ANSWER_MODES.GENERAL, 'no-content-match', 0.8);
  // Inconclusive: some vocabulary is shared. HYBRID uses the documents where they help and
  // general knowledge for the rest, so a wrong guess never refuses the question.
  return decide(QUERY_TYPES.HYBRID, ANSWER_MODES.HYBRID, 'partial-content-match', 0.5, {
    ambiguous: true,
  });
}

/**
 * Gathers the evidence and classifies.
 * @param {object} args
 * @param {Function} [args.deps.searchChunks] vector search (services/vectorService.searchChunks);
 *   probed only when keywords alone leave the question undecided.
 */
export async function routeQuery({
  message,
  userId,
  documents = [],
  newAttachments = false,
  previous = null,
  signal,
  deps = {},
}) {
  const base = { message, documents, newAttachments, previous };
  if (!documents.length) return classifyQuery(base);
  const ids = documents.map((doc) => doc.id);
  const lexical = lexicalEvidence(message, userId, ids, deps);
  let decision = classifyQuery({ ...base, lexical });
  let similarity = null;
  let excerpt = null;
  // Embeddings settle what keywords could not: a paraphrase of the document's content scores
  // high, an unrelated question low.
  const undecided =
    lexical.tokens > 0 &&
    evidenceLevel(lexical, null) !== 'strong' &&
    (decision.ambiguous ||
      decision.mode === ANSWER_MODES.GENERAL ||
      (newAttachments && decision.mode === ANSWER_MODES.HYBRID));
  if (undecided && deps.searchChunks) {
    try {
      const hits = await deps.searchChunks(String(message), 3, userId, {
        documentIds: ids,
        signal,
      });
      for (const hit of hits)
        if (
          typeof hit.similarity === 'number' &&
          (similarity == null || hit.similarity > similarity)
        ) {
          similarity = hit.similarity;
          excerpt = hit.text;
        }
    } catch (error) {
      if (signal?.aborted) throw error;
      // Embeddings unavailable (model not pulled / Ollama offline): keyword evidence decides.
    }
    if (similarity != null) decision = classifyQuery({ ...base, lexical, similarity });
  }
  return {
    ...decision,
    excerpt,
    // Files whose content the question matched; they decide which upload answers it.
    matchedDocumentIds: lexical.coverage >= thresholds().weakCoverage ? lexical.documentIds : [],
    signals: {
      keywords: lexical.tokens,
      coverage: Number(lexical.coverage.toFixed(2)),
      similarity: similarity == null ? null : Number(similarity.toFixed(3)),
    },
  };
}

const ROUTER_SYSTEM = `You route one chat message. The user has uploaded documents in this chat.
Decide what answering the CURRENT message needs:
- "document": it asks about the content of the uploaded documents.
- "general": it can be answered without them (general knowledge, chit-chat, coding, another topic).
- "hybrid": it needs the documents AND outside knowledge (relating document content to the wider world).
Reply only with JSON: {"route":"document"|"general"|"hybrid"}`;

/**
 * Tie-break for inconclusive evidence, asked of the local model that serves this chat.
 * Returns the refined decision, or the original one when the model gives no usable answer.
 */
export async function refineWithModel(
  decision,
  { message, documents = [], previous, completeJSON, signal, timeoutMs },
) {
  if (!decision.ambiguous || !completeJSON || process.env.DOCQA_ROUTER_MODEL === '0')
    return decision;
  const timeout = AbortSignal.timeout(timeoutMs ?? num('DOCQA_ROUTER_TIMEOUT_MS', 20_000));
  const prompt = [
    `Uploaded documents: ${documents
      .slice(0, 10)
      .map((doc) => doc.name)
      .join(', ')}`,
    decision.excerpt
      ? `Closest document passage: """${String(decision.excerpt).slice(0, 500)}"""`
      : '',
    previous?.question
      ? `Previous message: """${String(previous.question).slice(0, 300)}""" (answered ${previous.mode === ANSWER_MODES.GENERAL ? 'without' : 'from'} the documents)`
      : '',
    `CURRENT message: """${String(message).slice(0, 1000)}"""`,
  ]
    .filter(Boolean)
    .join('\n');
  try {
    const result = await completeJSON({
      system: ROUTER_SYSTEM,
      prompt,
      temperature: 0,
      think: false,
      numPredict: 24,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const mode = Object.values(ANSWER_MODES).find(
      (m) => m === String(result?.route || '').toLowerCase(),
    );
    if (!mode) return decision;
    const type = decision.followUp
      ? QUERY_TYPES.FOLLOW_UP
      : mode === ANSWER_MODES.DOCUMENT
        ? QUERY_TYPES.DOCUMENT
        : mode === ANSWER_MODES.GENERAL
          ? QUERY_TYPES.GENERAL
          : QUERY_TYPES.HYBRID;
    return {
      ...decision,
      type,
      mode,
      useDocuments: mode !== ANSWER_MODES.GENERAL,
      strict: false,
      ambiguous: false,
      basis: `${decision.basis}+model:${mode}`,
      confidence: 0.7,
    };
  } catch (error) {
    if (signal?.aborted) throw error;
    console.warn(
      '[router] model tie-break unavailable:',
      String(error?.message || error).slice(0, 120),
    );
    return decision;
  }
}

/** One log line per routing decision: what was decided and why, never the message text. */
export function logRoute(decision, { documents = 0, focus = 0 } = {}) {
  const s = decision.signals || {};
  console.log(
    `[router] ${decision.type} → ${decision.mode} · basis=${decision.basis} · confidence=${decision.confidence}` +
      ` · documents=${documents}${decision.useDocuments ? ` focus=${focus}` : ''}` +
      (decision.strict ? ' · strict' : '') +
      (decision.broad ? ' · broad' : '') +
      (s.keywords != null ? ` · keywords=${s.keywords} coverage=${s.coverage}` : '') +
      (s.similarity != null ? ` similarity=${s.similarity}` : ''),
  );
}
