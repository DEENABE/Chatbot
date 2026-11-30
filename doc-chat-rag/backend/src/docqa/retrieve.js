// Hybrid retrieval for chat:
//   1. exact row lookup (FTS5/BM25) over every spreadsheet row   → "Ravi details"
//   2. computed answer via the query planner over ALL rows         → "how many in Chennai"
//   3. whole small tables when they fit in context
//   4. text chunks: vector (LanceDB) + keyword (FTS5) merged with RRF
// Returns sources in the same shape chat.js already used
// ({ filename, chunkIndex, text, _distance }) plus a human `label`.
import { config } from '../config.js';
import { searchChunks } from '../services/vectorService.js';
import {
  enrichHitsWithParents,
  getTableRows,
  keywordTokens,
  listTables,
  rowToText,
  searchRows,
  searchTextChunks,
  getDocumentChunks,
  searchKnowledgeGraph,
} from './structuredStore.js';
import { getPinnedDocumentIds, knowledgeDocumentIds } from '../services/documentsStore.js';
import { answerWithPlanner, isAnalyticalQuestion } from './queryPlanner.js';
import { coveredTokens, subjectTokens } from './queryRouter.js';
import { expandQueryTerms } from './ragflowProfiles.js';
import { decomposeMultiHopQuestion } from './kotaemonReasoning.js';
import { rerankPassages } from './surfsenseGraph.js';
import { estimateTokens } from '../lib/chunking/index.js';
import { getOptimizationConfig, isFeatureEnabled } from '../optimization/config.js';
import { compressRetrievedSources } from '../optimization/ContextCompressor.js';

const CONTEXT_BUDGET = Number(process.env.DOCQA_CONTEXT_CHARS || 7_000);
const SMALL_TABLE_CHARS = 5_000;
const MAX_ROWS_PER_TABLE_HIT = 15;

function mdTable(allColumns, rows) {
  const esc = (v) =>
    String(v ?? '')
      .replace(/\|/g, '/')
      .slice(0, 120);
  // Hide columns that are blank in every shown row.
  const keep = allColumns
    .map((_, i) => i)
    .filter((i) => rows.some(({ data }) => String(data[i] ?? '') !== ''));
  const columns = (keep.length ? keep : allColumns.map((_, i) => i)).map((i) => ({
    i,
    name: allColumns[i],
  }));
  return [
    `| ${columns.map((c) => esc(c.name)).join(' | ')} |`,
    `| ${columns.map(() => '---').join(' | ')} |`,
    ...rows.map(
      ({ data }) => `| ${columns.map((c) => esc(data[c.i])).join(' | ')} |`,
    ),
  ].join('\n');
}

function lastUserMessage(history) {
  if (!Array.isArray(history)) return '';
  for (let i = history.length - 1; i >= 0; i--) {
    const item = history[i];
    if (item?.role === 'user' && typeof item.content === 'string') return item.content;
  }
  return '';
}

function chunkLabel(hitOrText, chunkIndex = 0) {
  const hit = typeof hitOrText === 'object' && hitOrText !== null ? hitOrText : null;
  const text = hit ? String(hit.text || '') : String(hitOrText || '');
  const idx = hit?.chunkIndex ?? chunkIndex ?? 0;
  if (hit?.pageNumber != null && Number.isFinite(Number(hit.pageNumber))) {
    return `page ${hit.pageNumber}`;
  }
  const page = text.match(/^\[Page (\d+)\]/);
  if (page) return `page ${page[1]}`;
  const slide = text.match(/^\[Slide (\d+)\]/);
  if (slide) return `slide ${slide[1]}`;
  const qa = text.match(/^\[Q&A\]/);
  if (qa) return `Q&A ${idx + 1}`;
  const overview = text.match(/^\[Document Overview:/);
  if (overview) return 'document overview';
  const sectionTag = text.match(/^\[([^\]]{2,60})\]/);
  if (sectionTag) return sectionTag[1].toLowerCase();
  const rows = text.match(/\nRow (\d+) \|[\s\S]*\nRow (\d+) \|/);
  if (rows) return `rows ${rows[1]}–${rows[2]}`;
  const row = text.match(/\nRow (\d+) \|/);
  if (row) return `row ${row[1]}`;
  return `chunk ${idx + 1}`;
}

function tableBlock(table, rows, rowIndexes) {
  const lines = rowIndexes.map((i) => `Row ${i + 1} | ${rowToText(table.columns, rows[i])}`);
  return `File: ${table.filename} › Sheet: ${table.sheet} (${table.rowCount} rows total)\nColumns: ${table.columns.join(', ')}\n${lines.join('\n')}`;
}

/**
 * @param {{message:string, history?:any[], userId:string, model:string, signal?:AbortSignal, onStatus?:(s:string)=>void}} args
 */
export async function retrieveDocumentContext({
  message,
  history,
  userId,
  model,
  signal,
  onStatus,
  skipPlanner = false,
  documentIds,
  numCtx,
  keepAlive,
  // Passages whose cosine similarity to the question is below this are not context, they are
  // noise; null keeps every vector hit (the knowledge base and older callers).
  minSimilarity = null,
  // The question is about the documents as a whole ("summarize this"): an even sample of
  // passages stands in when nothing matches its words.
  broad = false,
  // Text used for passage search when the question itself is elliptical ("what about the
  // second point?" searches together with the question it follows).
  searchText,
  // Dynamic Hybrid RAG budget overrides (optional; defaults preserve existing behavior)
  topK = null,
  vectorTopK = null,
  lexicalTopK = null,
  contextBudgetChars = null,
  maxContextTokens = null,
  compress = isFeatureEnabled('contextCompressor'),
}) {
  const question = String(message || '').trim();
  if (!question) return [];
  const optCfg = getOptimizationConfig();
  const useHybridOpt = isFeatureEnabled('hybridRag');
  const effectiveBudgetChars =
    Number.isFinite(Number(contextBudgetChars)) && Number(contextBudgetChars) > 0
      ? Math.max(1200, Math.round(Number(contextBudgetChars)))
      : CONTEXT_BUDGET;
  let budget = compress ? Math.max(effectiveBudgetChars * 2, 12_000) : effectiveBudgetChars;
  const sources = [];
  const push = (source) => {
    if (budget <= 0) return false;
    const text = source.text.length > budget ? source.text.slice(0, budget) + '\n…' : source.text;
    budget -= text.length;
    sources.push({ ...source, text });
    return true;
  };

  const scopedIds = documentIds ?? knowledgeDocumentIds(userId);
  if (!scopedIds.length) return [];
  const tables = listTables(userId, scopedIds);
  const coveredDocs = new Set();

  // Follow-ups like "avaru epa join panaru?" carry no name — fall back to the
  // previous user turn's keywords when the current turn finds nothing.
  let rowHits = tables.length ? searchRows(question, userId, 40, scopedIds) : [];
  if (!rowHits.length && tables.length && keywordTokens(question).length < 3) {
    const previous = lastUserMessage(history);
    if (previous && previous !== question)
      rowHits = searchRows(`${previous} ${question}`, userId, 40, scopedIds);
  }

  // Precision: keep only the rows that cover the most question keywords.
  // "Kavya Selvam details" → both Kavya Selvam rows (2 keywords) win over
  // every other "Kavya ..." row (1 keyword). "Ravi and Priya" → both kept.
  const tokens = keywordTokens(question);
  if (rowHits.length && tokens.length > 1) {
    const scored = rowHits.map((hit) => {
      const haystack = `${hit.sheet} ${hit.data.join(' ')}`.toLowerCase();
      return { hit, coverage: tokens.filter((t) => haystack.includes(t)).length };
    });
    const best = Math.max(...scored.map((s) => s.coverage));
    if (best > 0) rowHits = scored.filter((s) => s.coverage === best).map((s) => s.hit);
  }

  // 1) Planner for analytical questions (count / list / filter / sum ...). The rules in
  //    questionCompiler.js answer most of them instantly; the model is only asked when
  //    the rules cannot explain every word of the question.
  if (!skipPlanner && tables.length) {
    if (isAnalyticalQuestion(question)) onStatus?.('Analysing spreadsheet rows…');
    try {
      // Tables with keyword hits first, then most recent.
      const hitTableIds = [...new Set(rowHits.map((h) => h.tableId))];
      const ordered = [
        ...hitTableIds.map((id) => tables.find((t) => t.id === id)).filter(Boolean),
        ...tables.filter((t) => !hitTableIds.includes(t.id)),
      ];
      const plannerStart = Date.now();
      const planned = await answerWithPlanner({
        question,
        tables: ordered,
        loadRows: (id) => getTableRows(id, userId),
        model,
        signal,
        numCtx,
        keepAlive,
      });
      console.log(
        `[docqa] planner ${Date.now() - plannerStart}ms → ${planned ? `computed by ${planned.source}` : 'no plan'}` +
          (planned?.changes?.length ? ` · repaired: ${planned.changes.join('; ')}` : ''),
      );
      if (planned) console.log(`[docqa] plan ${JSON.stringify(planned.plan)}`);
      if (planned) {
        push({
          filename: planned.table.filename,
          chunkIndex: 0,
          label: `computed · ${planned.table.sheet}`,
          text: planned.text,
          computed: true,
          answer: planned.answer,
          _distance: 0,
          documentId: planned.table.documentId,
        });
        coveredDocs.add(planned.table.documentId);
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      console.error('[docqa] planner failed, falling back to retrieval:', error.message);
    }
  }

  // 2) Exact row hits, grouped per table
  const byTable = new Map();
  for (const hit of rowHits) {
    if (!byTable.has(hit.tableId)) byTable.set(hit.tableId, []);
    const list = byTable.get(hit.tableId);
    if (list.length < MAX_ROWS_PER_TABLE_HIT) list.push(hit);
  }
  for (const [tableId, hits] of [...byTable.entries()].slice(0, 3)) {
    const first = hits[0];
    const table = {
      id: tableId,
      filename: first.filename,
      sheet: first.sheet,
      columns: first.columns,
      rowCount: first.rowCount,
    };
    const rowsByIndex = new Map(hits.map((h) => [h.rowIndex, h.data]));
    const indexes = hits.map((h) => h.rowIndex).sort((a, b) => a - b);
    const lines = indexes.map(
      (i) => `Row ${i + 1} | ${rowToText(table.columns, rowsByIndex.get(i))}`,
    );
    push({
      filename: table.filename,
      chunkIndex: indexes[0],
      label: `${table.sheet} · ${indexes.length} matching row${indexes.length > 1 ? 's' : ''}`,
      text: `File: ${table.filename} › Sheet: ${table.sheet} (${table.rowCount} rows total)\nColumns: ${table.columns.join(', ')}\nRows matching the question keywords:\n${lines.join('\n')}`,
      _distance: 0.05,
      documentId: first.documentId,
      // Shown to the user immediately by chat.js, before the LLM answers.
      lookup: !sources.some((x) => x.lookup),
      rowsAnswer: `**${table.filename} › ${table.sheet}**\n\n**${indexes.length} matching row${indexes.length > 1 ? 's' : ''}**\n\n${mdTable(
        table.columns.slice(0, 12),
        indexes.slice(0, 8).map((i) => ({ index: i, data: rowsByIndex.get(i) })),
      )}${indexes.length > 8 ? `\n\n(${indexes.length - 8} more matching rows not shown)` : ''}`,
    });
    coveredDocs.add(first.documentId);
  }

  // 3) Text chunks: vector + keyword (with RAGFlow query expansion + Kotaemon multi-hop decomposition),
  //    fused with Reciprocal Rank Fusion and refined by SurfSense Cross-Feature Reranker.
  const passageQuery = String(searchText || '').trim() || question;
  const expanded = expandQueryTerms(passageQuery);
  const decomposition = decomposeMultiHopQuestion(passageQuery);

  const effectiveVectorK =
    useHybridOpt && Number.isFinite(Number(vectorTopK)) && Number(vectorTopK) > 0
      ? Math.max(4, Math.min(20, Math.round(Number(vectorTopK))))
      : Math.max(config.ragTopK, 6) + 2;
  const effectiveLexicalK =
    useHybridOpt && Number.isFinite(Number(lexicalTopK)) && Number(lexicalTopK) > 0
      ? Math.max(4, Math.min(20, Math.round(Number(lexicalTopK))))
      : 8;

  let [vectorHits, keywordHits] = await Promise.all([
    searchChunks(passageQuery, effectiveVectorK, userId, {
      documentIds: scopedIds,
      signal,
    }).catch((error) => {
      if (signal?.aborted) throw error;
      console.error('[docqa] vector search failed:', error.message);
      return [];
    }),
    Promise.resolve(searchTextChunks(passageQuery, userId, effectiveLexicalK, scopedIds)),
  ]);

  // RAGFlow synonym expansion fallback when direct lexical search finds few hits
  if (keywordHits.length < 2 && expanded.synonyms.length) {
    const synHits = searchTextChunks(expanded.synonyms.join(' '), userId, 4, scopedIds);
    const seenKeys = new Set(keywordHits.map((h) => `${h.documentId}:${h.chunkIndex}`));
    for (const h of synHits) {
      const k = `${h.documentId}:${h.chunkIndex}`;
      if (!seenKeys.has(k)) {
        seenKeys.add(k);
        keywordHits.push(h);
      }
    }
  }

  // Kotaemon multi-hop sub-question retrieval: gather evidence per sub-question
  if (decomposition.isMultiHop && decomposition.subQueries.length > 1) {
    const seenKeys = new Set(keywordHits.map((h) => `${h.documentId}:${h.chunkIndex}`));
    for (const subQ of decomposition.subQueries) {
      const subHits = searchTextChunks(subQ, userId, 4, scopedIds);
      for (const h of subHits) {
        const k = `${h.documentId}:${h.chunkIndex}`;
        if (!seenKeys.has(k)) {
          seenKeys.add(k);
          keywordHits.push(h);
        }
      }
    }
  }

  // The nearest vectors always exist, relevant or not. Without a cut-off an unrelated
  // question pulls in arbitrary passages; a passage the keyword index also found stays.
  if (minSimilarity != null && !broad) {
    // The keyword index ORs every word, so "does this report mention the CEO's salary?"
    // finds any passage containing "report". A passage counts only when it holds the
    // question's subject words (one of up to two, two of more) or their RAGFlow synonyms.
    const subject = subjectTokens(passageQuery);
    if (subject.length) {
      const subjectWithSynonyms = [...new Set([...subject, ...expanded.synonyms])];
      const needed = subject.length <= 2 ? 1 : decomposition.isMultiHop ? 1 : 2;
      keywordHits = keywordHits.filter((hit) => {
        const inText = coveredTokens(subjectWithSynonyms, hit.text);
        if (!inText.length) return false;
        if (inText.length >= needed) return true;
        // If the query names the document (e.g. "Deenathayalan skills and projects"),
        // count the filename token alongside at least one real match in the passage text.
        return coveredTokens(subjectWithSynonyms, `${hit.filename || ''} ${hit.text}`).length >= needed;
      });
    }
    const keywordKeys = new Set(keywordHits.map((hit) => `${hit.documentId}:${hit.chunkIndex}`));
    const before = vectorHits.length;
    vectorHits = vectorHits.filter(
      (hit) =>
        typeof hit.similarity !== 'number' ||
        hit.similarity >= minSimilarity ||
        keywordKeys.has(`${hit.documentId}:${hit.chunkIndex}`),
    );
    if (before !== vectorHits.length)
      console.log(
        `[docqa] relevance cut-off ${minSimilarity}: kept ${vectorHits.length}/${before} passage(s)`,
      );
  }

  let pinnedIds = [];
  try {
    pinnedIds = getPinnedDocumentIds(userId, scopedIds);
  } catch {}
  const pinnedSet = new Set(pinnedIds);

  const fused = new Map();
  const add = (list, weight) =>
    list.forEach((hit, rank) => {
      const key = `${hit.documentId}:${hit.chunkIndex}`;
      const entry = fused.get(key) || { hit, score: 0 };
      entry.score += weight / (60 + rank);
      if (typeof hit.similarity === 'number' && entry.hit.similarity == null) {
        entry.hit = { ...entry.hit, similarity: hit.similarity };
      }
      fused.set(key, entry);
    });
  add(vectorHits, 1);
  add(keywordHits, 1);

  // SurfSense Knowledge Graph boost: if an entity-relation triple in `doc_relations` matches
  // the query's subject tokens, boost the corresponding chunk in RRF.
  if (fused.size > 0) {
    const graphHits = searchKnowledgeGraph(passageQuery, userId, 6, scopedIds);
    for (const rel of graphHits.relations) {
      const key = `${rel.documentId}:${rel.chunkIndex}`;
      const existing = fused.get(key);
      if (existing) existing.score += 0.008;
    }
  }

  // AnythingLLM pinned documents: always include lead chunks for explicitly pinned documents in scope
  if (pinnedIds.length) {
    add(getDocumentChunks(pinnedIds, userId, Math.min(4, pinnedIds.length * 2)), 0.8);
  }

  if (documentIds && broad && scopedIds.length)
    add(getDocumentChunks(scopedIds, userId, 6), fused.size ? 0.25 : 0.5);
  else if (!fused.size && documentIds && minSimilarity == null)
    add(getDocumentChunks(scopedIds, userId, 6), 0.5);

  const reranked = rerankPassages(passageQuery, [...fused.values()], {
    pinnedDocumentIds: pinnedSet,
  });
  const eligible = reranked
    // A table doc already answered by exact rows / computed result needs no fuzzy row chunks.
    .filter(({ hit }) => !coveredDocs.has(hit.documentId));

  // Enrich ranked child/standard hits with Parent-Child parent context & page metadata
  let enrichedHits = eligible.map(({ hit }) => hit);
  try {
    enrichedHits = enrichHitsWithParents(enrichedHits, userId);
  } catch {
    // Non-fatal fallback if DB lacks parent rows in mocked unit tests
  }
  const ranked = eligible.map((entry, idx) => ({
    ...entry,
    hit: enrichedHits[idx] || entry.hit,
  }));

  // 4) Small tables in full (when the question touches them and they fit)
  const touchedDocs = new Set(ranked.slice(0, 3).map(({ hit }) => hit.documentId));
  for (const table of tables) {
    if (coveredDocs.has(table.documentId) || !touchedDocs.has(table.documentId)) continue;
    const rows = getTableRows(table.id, userId);
    const block = tableBlock(
      table,
      rows,
      rows.map((_, i) => i),
    );
    if (block.length > SMALL_TABLE_CHARS) continue;
    push({
      filename: table.filename,
      chunkIndex: 0,
      label: `${table.sheet} · full table`,
      text: block,
      _distance: 0.1,
      documentId: table.documentId,
    });
    coveredDocs.add(table.documentId);
  }

  const effectiveTopK =
    useHybridOpt && Number.isFinite(Number(topK)) && Number(topK) > 0
      ? Math.max(1, Math.min(10, Math.round(Number(topK))))
      : Math.max(config.ragTopK, 5);
  const maxParentTokens = optCfg.rag.maxParentExpandTokens;

  let added = 0;
  const seenParentIds = new Set();
  for (const { hit } of ranked) {
    if (added >= effectiveTopK) break;
    if (coveredDocs.has(hit.documentId)) continue;
    if (hit.parentChunkId && hit.parentText) {
      if (seenParentIds.has(hit.parentChunkId)) continue;
      seenParentIds.add(hit.parentChunkId);
    }
    const parentFits =
      hit.parentText &&
      (useHybridOpt
        ? (broad || estimateTokens(hit.parentText) <= maxParentTokens) &&
          hit.parentText.length <= effectiveBudgetChars * 0.65
        : hit.parentText.length <= CONTEXT_BUDGET * 0.65);
    const displayText = parentFits ? hit.parentText : hit.text;
    const sectionHierarchy =
      Array.isArray(hit.parentSectionHierarchy) && hit.parentSectionHierarchy.length
        ? hit.parentSectionHierarchy
        : hit.sectionHierarchy;
    if (
      !push({
        filename: hit.filename,
        chunkIndex: hit.chunkIndex,
        label: chunkLabel(hit, hit.chunkIndex),
        text: displayText,
        _distance: hit._distance ?? 0.5,
        documentId: hit.documentId,
        ...(hit.versionId ? { versionId: hit.versionId } : {}),
        ...(hit.pageNumber != null ? { pageNumber: hit.pageNumber } : {}),
        ...(Array.isArray(sectionHierarchy) && sectionHierarchy.length ? { sectionHierarchy } : {}),
        ...(hit.parentChunkId ? { parentChunkId: hit.parentChunkId } : {}),
        ...(hit.chunkType ? { chunkType: hit.chunkType } : {}),
        ...(hit.chunkStrategy ? { chunkStrategy: hit.chunkStrategy } : {}),
        ...(hit.elementId ? { elementId: hit.elementId } : {}),
        ...(hit.pinned ? { pinned: true } : {}),
        ...(typeof hit.rerankScore === 'number' ? { rerankScore: hit.rerankScore } : {}),
        ...(typeof hit.similarity === 'number' ? { similarity: hit.similarity } : {}),
      })
    )
      break;
    added++;
  }

  let finalSources = sources;
  if (compress && finalSources.length > 0) {
    const targetTokens =
      Number.isFinite(Number(maxContextTokens)) && Number(maxContextTokens) > 0
        ? Math.round(Number(maxContextTokens))
        : Math.round(effectiveBudgetChars / 3.8);
    const compressed = compressRetrievedSources(finalSources, passageQuery, {
      maxTotalTokens: targetTokens,
      broad,
    });
    finalSources = compressed.sources;
  }

  Object.defineProperty(finalSources, 'retrievedCandidateCount', {
    value: fused.size,
    enumerable: false,
  });
  return finalSources;
}
