import {
  getAllDocumentChunks,
  getDocumentChunksPaginated,
  getTableRows,
  keywordTokens,
  listTables,
} from './structuredStore.js';
import { subjectTokens } from './queryRouter.js';
import { retrieveDocumentContext } from './retrieve.js';
import { buildPageCitations, verifyInlineCitations } from './kotaemonReasoning.js';
import { enrichClientSources, evaluateRetrievalConfidence, ragOutlet } from './ragPipeline.js';
import { compareDocuments } from '../docintel/compare.js';

const POSITIVE_POLARITY_RE = /\b(?:must|shall|required|mandatory|allowed|permitted|eligible|granted|includes?|applies)\b/i;
const NEGATIVE_POLARITY_RE = /\b(?:prohibited|forbidden|not\s+allowed|never|exempt|excluded|denied|cannot|may\s+not|shall\s+not|not\s+eligible)\b/i;
const QUANTITY_UNIT_RE =
  /(?:inr|rs\.?|₹|\$|usd|eur)?\s*(\d+(?:,\d{2,3})*(?:\.\d+)?)\s*(%|percent|days?|weeks?|months?|years?|hours?|lakh|crore|million|billion|inr|rs\.?|usd)?\b/gi;
const ISO_DATE_RE = /\b(20\d{2}|19\d{2})[-/](0?[1-9]|1[0-2])[-/](0?[1-9]|[12]\d|3[01])\b/g;
const NAMED_DATE_RE =
  /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(20\d{2}|19\d{2}))?\b/gi;
const QUARTER_DATE_RE = /\b(Q[1-4])\s+(20\d{2}|19\d{2})\b/gi;

const MONTHS = new Map([
  ['jan', 1], ['january', 1], ['feb', 2], ['february', 2], ['mar', 3], ['march', 3],
  ['apr', 4], ['april', 4], ['may', 5], ['jun', 6], ['june', 6], ['jul', 7], ['july', 7],
  ['aug', 8], ['august', 8], ['sep', 9], ['sept', 9], ['september', 9], ['oct', 10],
  ['october', 10], ['nov', 11], ['november', 11], ['dec', 12], ['december', 12],
]);

function extractSentencesWithMeta(doc) {
  const chunks = Array.isArray(doc.chunks) ? doc.chunks : [];
  const results = [];
  for (let cIdx = 0; cIdx < chunks.length; cIdx++) {
    const ch = typeof chunks[cIdx] === 'string' ? { text: chunks[cIdx], chunkIndex: cIdx } : chunks[cIdx];
    const text = String(ch?.text || '');
    const pageMatch = text.match(/\[Page\s+(\d+)\]/i);
    const pageNumber = ch?.pageNumber ?? (pageMatch ? Number(pageMatch[1]) : null);
    const sentences = text
      .split(/(?<=[.!?])\s+|\n+/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 12);
    for (const sentence of sentences) {
      results.push({
        documentId: doc.documentId,
        filename: doc.filename || doc.name || doc.documentId,
        versionId: doc.versionId || null,
        pageNumber,
        chunkIndex: ch?.chunkIndex ?? cIdx,
        text: sentence,
      });
    }
  }
  return results;
}

function extractMetricsFromSentence(sentence) {
  const items = [];
  for (const m of String(sentence || '').matchAll(QUANTITY_UNIT_RE)) {
    const rawNum = m[1].replace(/,/g, '');
    const num = Number(rawNum);
    if (!Number.isFinite(num)) continue;
    // Skip bare small list indices unless attached to currency or explicit unit
    const full = m[0].trim();
    const hasCurrency = /^(?:inr|rs|₹|\$|usd|eur)/i.test(full);
    const unit = (m[2] || '').toLowerCase();
    if (!hasCurrency && !unit && num < 5) continue;
    items.push({
      raw: full,
      numeric: num,
      unit: unit || (hasCurrency ? 'currency' : 'count'),
    });
  }
  return items;
}

function claimTokens(sentence) {
  return [...new Set(subjectTokens(sentence).concat(keywordTokens(sentence)))].filter(
    (t) => t.length >= 3 && !/^\d+$/.test(t),
  );
}

function jaccard(a, b) {
  const setA = new Set(a);
  const setB = new Set(b);
  if (!setA.size || !setB.size) return 0;
  let inter = 0;
  for (const item of setA) if (setB.has(item)) inter++;
  return inter / (setA.size + setB.size - inter);
}

function detectPolarity(sentence) {
  if (NEGATIVE_POLARITY_RE.test(sentence)) return 'negative';
  if (POSITIVE_POLARITY_RE.test(sentence)) return 'positive';
  return 'neutral';
}

function unitsCompatible(u1, u2) {
  if (u1 === u2) return true;
  const groups = [
    new Set(['day', 'days']),
    new Set(['week', 'weeks']),
    new Set(['month', 'months']),
    new Set(['year', 'years']),
    new Set(['hour', 'hours']),
    new Set(['%', 'percent']),
    new Set(['inr', 'rs', 'rs.', 'currency']),
  ];
  return groups.some((g) => g.has(u1) && g.has(u2));
}

/**
 * Load stored chunks and tables for a set of verified documentIds owned by `userId`.
 */
export function loadDocumentsForAnalysis(documentIds, userId, docsById = new Map()) {
  const loaded = [];
  for (const docId of documentIds) {
    const meta = docsById.get(docId) || {};
    const paginated = getDocumentChunksPaginated(docId, userId, { limit: 500, offset: 0 });
    const chunks = paginated.items.length
      ? paginated.items
      : getAllDocumentChunks(docId, userId, 500).map((text, idx) => ({ chunkIndex: idx, text }));
    const tables = listTables(userId, [docId]).map((t) => ({
      name: t.sheet,
      columns: t.columns,
      rows: getTableRows(t.id, userId),
    }));
    loaded.push({
      documentId: docId,
      filename: meta.name || meta.filename || paginated.items[0]?.filename || docId,
      versionId: meta.versionId || paginated.items[0]?.versionId || null,
      text: chunks.map((c) => c.text).join('\n\n'),
      chunks,
      tables,
    });
  }
  return loaded;
}

/**
 * Detects cross-document agreements and contradictions (numeric values, units, polarity)
 * with full provenance attribution to source documentId, filename, and pageNumber.
 */
export function analyzeCrossDocumentConflicts(docs = [], { topicFilter = null } = {}) {
  const perDocSentences = docs.map((d) =>
    extractSentencesWithMeta(d).map((s) => ({
      ...s,
      tokens: claimTokens(s.text),
      metrics: extractMetricsFromSentence(s.text),
      polarity: detectPolarity(s.text),
    })),
  );

  const filterTokens = topicFilter ? claimTokens(topicFilter) : null;
  const conflicts = [];
  const agreements = [];
  const seenPairs = new Set();

  for (let i = 0; i < perDocSentences.length; i++) {
    for (let j = i + 1; j < perDocSentences.length; j++) {
      for (const sA of perDocSentences[i]) {
        if (filterTokens?.length && !filterTokens.some((t) => sA.tokens.includes(t))) continue;
        if (sA.tokens.length < 2) continue;

        for (const sB of perDocSentences[j]) {
          if (sB.tokens.length < 2) continue;
          const shared = sA.tokens.filter((t) => sB.tokens.includes(t));
          const overlap = jaccard(sA.tokens, sB.tokens);
          if (shared.length < 2 && overlap < 0.3) continue;
          if (shared.length < 1 || overlap < 0.22) continue;

          const pairKey = `${sA.documentId}:${sA.chunkIndex}:${sA.text.slice(0, 40)}|${sB.documentId}:${sB.chunkIndex}:${sB.text.slice(0, 40)}`;
          if (seenPairs.has(pairKey)) continue;
          seenPairs.add(pairKey);

          const topic = shared.slice(0, 4).join(', ');

          // 1. Numeric / Quantitative conflict or agreement
          let matchedMetric = false;
          for (const mA of sA.metrics) {
            for (const mB of sB.metrics) {
              if (!unitsCompatible(mA.unit, mB.unit)) continue;
              matchedMetric = true;
              if (Math.abs(mA.numeric - mB.numeric) > 1e-6) {
                conflicts.push({
                  id: `conflict_${conflicts.length + 1}`,
                  conflictType: 'numeric',
                  severity: 'high',
                  topic,
                  description: `Conflicting numeric value for "${topic}": ${sA.filename} states ${mA.raw} while ${sB.filename} states ${mB.raw}.`,
                  claims: [
                    {
                      documentId: sA.documentId,
                      filename: sA.filename,
                      versionId: sA.versionId,
                      pageNumber: sA.pageNumber,
                      extractedValue: mA.raw,
                      snippet: sA.text,
                    },
                    {
                      documentId: sB.documentId,
                      filename: sB.filename,
                      versionId: sB.versionId,
                      pageNumber: sB.pageNumber,
                      extractedValue: mB.raw,
                      snippet: sB.text,
                    },
                  ],
                });
              } else if (sA.polarity === sB.polarity) {
                agreements.push({
                  topic,
                  agreementType: 'numeric',
                  value: mA.raw,
                  summary: `Both ${sA.filename} and ${sB.filename} agree on ${mA.raw} regarding "${topic}".`,
                  sources: [
                    { documentId: sA.documentId, filename: sA.filename, pageNumber: sA.pageNumber, snippet: sA.text },
                    { documentId: sB.documentId, filename: sB.filename, pageNumber: sB.pageNumber, snippet: sB.text },
                  ],
                });
              }
            }
          }

          // 2. Policy / Obligation polarity contradiction (must/allowed vs prohibited/cannot)
          if (
            sA.polarity !== 'neutral' &&
            sB.polarity !== 'neutral' &&
            sA.polarity !== sB.polarity &&
            overlap >= 0.25
          ) {
            conflicts.push({
              id: `conflict_${conflicts.length + 1}`,
              conflictType: 'polarity',
              severity: 'high',
              topic,
              description: `Contradictory policy stance on "${topic}": ${sA.filename} (${sA.polarity}) vs ${sB.filename} (${sB.polarity}).`,
              claims: [
                {
                  documentId: sA.documentId,
                  filename: sA.filename,
                  versionId: sA.versionId,
                  pageNumber: sA.pageNumber,
                  polarity: sA.polarity,
                  snippet: sA.text,
                },
                {
                  documentId: sB.documentId,
                  filename: sB.filename,
                  versionId: sB.versionId,
                  pageNumber: sB.pageNumber,
                  polarity: sB.polarity,
                  snippet: sB.text,
                },
              ],
            });
          } else if (!matchedMetric && overlap >= 0.45 && sA.polarity === sB.polarity) {
            agreements.push({
              topic,
              agreementType: 'semantic',
              summary: `${sA.filename} and ${sB.filename} align on "${topic}".`,
              sources: [
                { documentId: sA.documentId, filename: sA.filename, pageNumber: sA.pageNumber, snippet: sA.text },
                { documentId: sB.documentId, filename: sB.filename, pageNumber: sB.pageNumber, snippet: sB.text },
              ],
            });
          }
        }
      }
    }
  }

  return {
    conflicts: conflicts.slice(0, 50),
    agreements: agreements.slice(0, 50),
  };
}

/**
 * Clusters recurring key concepts across multiple documents while preserving strict
 * per-document source attribution.
 */
export function clusterDocumentThemes(docs = [], { maxThemes = 12 } = {}) {
  const tokenDocs = new Map();
  for (const doc of docs) {
    const sentences = extractSentencesWithMeta(doc);
    for (const s of sentences) {
      const toks = claimTokens(s.text).filter((t) => t.length >= 4);
      for (const tok of toks) {
        if (!tokenDocs.has(tok)) tokenDocs.set(tok, new Map());
        const byDoc = tokenDocs.get(tok);
        const cur = byDoc.get(doc.documentId) || {
          documentId: doc.documentId,
          filename: doc.filename || doc.name || doc.documentId,
          mentions: 0,
          sampleSnippets: [],
        };
        cur.mentions += 1;
        if (cur.sampleSnippets.length < 2 && !cur.sampleSnippets.includes(s.text)) {
          cur.sampleSnippets.push(s.text.slice(0, 180));
        }
        byDoc.set(doc.documentId, cur);
      }
    }
  }

  // Prefer terms shared across >=2 docs when multiple docs exist
  const scored = [...tokenDocs.entries()]
    .map(([keyword, byDoc]) => {
      const docList = [...byDoc.values()];
      const totalMentions = docList.reduce((acc, d) => acc + d.mentions, 0);
      return {
        theme: keyword,
        documentCount: docList.length,
        totalMentions,
        score: docList.length * 10 + totalMentions,
        documents: docList,
      };
    })
    .filter((entry) => (docs.length > 1 ? entry.documentCount >= 2 || entry.totalMentions >= 2 : entry.totalMentions >= 1))
    .sort((a, b) => b.score - a.score);

  return scored.slice(0, maxThemes);
}

/**
 * Extracts and chronologically sorts dated events across multiple documents.
 */
export function synthesizeDocumentTimeline(docs = [], { maxEvents = 100 } = {}) {
  const events = [];
  const seen = new Set();

  for (const doc of docs) {
    for (const s of extractSentencesWithMeta(doc)) {
      const dates = [];
      for (const m of s.text.matchAll(ISO_DATE_RE)) {
        const y = Number(m[1]);
        const mo = Number(m[2]);
        const d = Number(m[3]);
        dates.push({ raw: m[0], sortKey: `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}` });
      }
      for (const m of s.text.matchAll(NAMED_DATE_RE)) {
        const mo = MONTHS.get(m[1].toLowerCase()) || 1;
        const d = Number(m[2]);
        const y = Number(m[3] || 2000);
        dates.push({ raw: m[0], sortKey: `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}` });
      }
      for (const m of s.text.matchAll(QUARTER_DATE_RE)) {
        const q = Number(m[1][1]);
        const y = Number(m[2]);
        dates.push({ raw: m[0], sortKey: `${y}-${String((q - 1) * 3 + 1).padStart(2, '0')}-01` });
      }

      for (const dt of dates) {
        const dedupKey = `${doc.documentId}:${dt.sortKey}:${s.text.slice(0, 60)}`;
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);
        events.push({
          date: dt.raw,
          sortKey: dt.sortKey,
          event: s.text,
          documentId: doc.documentId,
          filename: doc.filename || doc.name || doc.documentId,
          pageNumber: s.pageNumber,
        });
      }
    }
  }

  events.sort((a, b) => a.sortKey.localeCompare(b.sortKey));
  return events.slice(0, maxEvents);
}

/**
 * Multi-document comparison orchestrating structural pairwise diffs + cross-doc conflicts,
 * agreements, shared themes, and chronological timeline.
 */
export function compareMultipleDocuments({ docs = [], topicFilter = null } = {}) {
  if (!Array.isArray(docs) || docs.length < 2) {
    throw new Error('At least two documents are required for comparison.');
  }

  const pairwise = [];
  if (docs.length === 2) {
    pairwise.push({
      left: { documentId: docs[0].documentId, filename: docs[0].filename },
      right: { documentId: docs[1].documentId, filename: docs[1].filename },
      diff: compareDocuments(docs[0], docs[1]),
    });
  } else {
    for (let i = 0; i < Math.min(docs.length - 1, 5); i++) {
      pairwise.push({
        left: { documentId: docs[i].documentId, filename: docs[i].filename },
        right: { documentId: docs[i + 1].documentId, filename: docs[i + 1].filename },
        diff: compareDocuments(docs[i], docs[i + 1]),
      });
    }
  }

  const { conflicts, agreements } = analyzeCrossDocumentConflicts(docs, { topicFilter });
  const themes = clusterDocumentThemes(docs);
  const timeline = synthesizeDocumentTimeline(docs);

  return {
    documentCount: docs.length,
    documents: docs.map((d) => ({
      documentId: d.documentId,
      filename: d.filename,
      versionId: d.versionId || null,
    })),
    conflicts,
    agreements,
    themes,
    timeline,
    pairwise,
    summary: `Compared ${docs.length} documents: found ${conflicts.length} conflict(s), ${agreements.length} agreement(s), ${themes.length} theme(s), and ${timeline.length} timeline event(s).`,
  };
}

/**
 * Grounded Multi-Document Q&A with explicit source attribution, page citations,
 * cross-document conflict detection, and safe abstention on weak evidence.
 */
export async function askMultipleDocuments({
  query,
  userId,
  documentIds = [],
  docs = null,
  minSimilarity = 0.25,
  broad = false,
  model = 'offline',
  llmSynthesize = null,
  signal,
} = {}) {
  const cleanQuery = String(query || '').trim();
  if (!cleanQuery) throw new Error('A non-empty question is required.');

  let sources = [];
  if (Array.isArray(docs) && docs.length) {
    // Direct in-memory multi-doc search/ranking when caller supplies parsed docs
    const tokens = subjectTokens(cleanQuery);
    const ranked = [];
    for (const d of docs) {
      for (const s of extractSentencesWithMeta(d)) {
        const lower = s.text.toLowerCase();
        const hits = tokens.filter((t) => lower.includes(t)).length;
        const score = tokens.length ? hits / tokens.length : 0.5;
        if (broad || hits > 0) {
          ranked.push({
            filename: s.filename,
            documentId: s.documentId,
            versionId: s.versionId,
            chunkIndex: s.chunkIndex,
            pageNumber: s.pageNumber,
            label: s.pageNumber ? `page ${s.pageNumber}` : `chunk ${s.chunkIndex + 1}`,
            text: s.text,
            similarity: Number(Math.min(0.95, 0.35 + score * 0.6).toFixed(3)),
            rerankScore: Number(score.toFixed(3)),
          });
        }
      }
    }
    ranked.sort((a, b) => b.rerankScore - a.rerankScore);
    sources = ranked.slice(0, 8);
  } else {
    sources = await retrieveDocumentContext({
      message: cleanQuery,
      userId,
      model,
      signal,
      skipPlanner: false,
      documentIds: documentIds.length ? documentIds : undefined,
      minSimilarity: broad ? null : minSimilarity,
      broad,
    });
  }

  const confidence = evaluateRetrievalConfidence({
    query: cleanQuery,
    sources,
    minSimilarity,
    broad,
  });

  if (confidence.shouldAbstain || !sources.length) {
    return {
      answer:
        'I could not find sufficiently grounded evidence across the selected documents to answer that question reliably.',
      abstained: true,
      confidence,
      conflicts: [],
      agreements: [],
      sources: [],
      citations: [],
      verification: verifyInlineCitations('', []),
    };
  }

  // Group retrieved snippets by document to run conflict detection over retrieved evidence
  const byDoc = new Map();
  for (const s of sources) {
    const entry = byDoc.get(s.documentId) || {
      documentId: s.documentId,
      filename: s.filename,
      chunks: [],
    };
    entry.chunks.push(s);
    byDoc.set(s.documentId, entry);
  }
  const { conflicts, agreements } =
    byDoc.size >= 2
      ? analyzeCrossDocumentConflicts([...byDoc.values()], { topicFilter: cleanQuery })
      : { conflicts: [], agreements: [] };

  let rawAnswer;
  if (typeof llmSynthesize === 'function') {
    rawAnswer = await llmSynthesize({ query: cleanQuery, sources, conflicts, agreements });
  } else {
    const lines = sources.slice(0, 6).map((s, idx) => {
      const loc = s.pageNumber ? `page ${s.pageNumber}` : s.label || `chunk ${(s.chunkIndex ?? 0) + 1}`;
      return `- **${s.filename}** (${loc}): ${s.text} [Source ${idx + 1}]`;
    });
    if (conflicts.length) {
      lines.push(
        `\n**Cross-Document Conflicts Detected (${conflicts.length}):**\n` +
          conflicts.map((c) => `- ${c.description}`).join('\n'),
      );
    }
    rawAnswer = lines.join('\n');
  }

  const outlet = ragOutlet({ answer: rawAnswer, sources, confidenceReport: confidence });
  const citations = buildPageCitations(outlet.answer, sources);

  return {
    answer: outlet.answer,
    abstained: false,
    confidence,
    conflicts,
    agreements,
    sources: enrichClientSources(sources),
    citations,
    verification: outlet.verification,
  };
}
