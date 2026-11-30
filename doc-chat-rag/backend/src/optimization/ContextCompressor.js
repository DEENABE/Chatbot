/**
 * @module optimization/ContextCompressor
 * @description Extractive, fact-preserving relevance compressor for RAG passages.
 *
 * Reduces large retrieved context (e.g., 4,000–8,000+ tokens) down to the target
 * TokenBudgetManager allowance (~500–1,500 tokens) WITHOUT an extra LLM call and
 * WITHOUT hallucinating information.
 *
 * Preserves:
 *   - exact facts, numbers, currencies, percentages, dates, and units
 *   - entity names, ID codes (e.g. P110, EMP102, ISO 14001), and relationships
 *   - markdown / spreadsheet table headers and matching rows
 *   - section headings, page labels, and [Source N] attribution metadata
 *   - exact computed / lookup spreadsheet sources verbatim
 */
import { estimateTokens } from '../lib/chunking/index.js';
import { expandQueryTerms } from '../docqa/ragflowProfiles.js';
import { subjectTokens } from '../docqa/queryRouter.js';
import { getOptimizationConfig } from './config.js';

const NUMBER_FACT_RE =
  /\b\d+(?:[.,]\d+)*\s*(?:%|percent|crore|lakh|million|billion|thousand|inr|rs\.?|usd|\$|₹|mw|kw|gw|gb|mb|kb|tb|ms|sec|seconds?|minutes?|hours?|days?|weeks?|months?|years?|points?)?\b/gi;
const DATE_RE =
  /\b(?:q[1-4]\s*20\d{2}|20\d{2}|19\d{2}|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{1,2}(?:,?\s+\d{4})?|\d{1,2}[/-]\d{1,2}[/-]\d{2,4})\b/gi;
const ID_CODE_RE = /\b[A-Z]{1,6}[-_]?\d{2,8}\b/g;
const ENTITY_RE = /\b[A-Z][a-zA-Z0-9&.-]{2,}(?:\s+[A-Z][a-zA-Z0-9&.-]{1,}){0,2}\b/g;
const HEADING_PREFIX_RE = /^(?:\[[^\]]{1,120}\]\s*)+/;
const MD_TABLE_LINE_RE = /^[ \t]*\|.*\|[ \t]*$/;
const MD_TABLE_SEP_RE = /^[ \t]*\|(?:\s*:?-{2,}:?\s*\|)+\s*$/;

const SUMMARY_QUERY_RE =
  /\b(?:summari[sz]e|summary|overview|key\s+(?:points|takeaways|findings|risks|highlights)|main\s+points|outline|briefing|all\s+sections)\b/i;

function splitUnits(text) {
  const lines = String(text || '').replace(/\r/g, '').split('\n');
  const units = [];
  let tableHeader = null;
  let tableSep = null;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i].trim();
    if (!rawLine) {
      tableHeader = null;
      tableSep = null;
      continue;
    }

    // Preserve markdown table structure cleanly
    if (MD_TABLE_LINE_RE.test(rawLine)) {
      const nextLine = (lines[i + 1] || '').trim();
      if (MD_TABLE_SEP_RE.test(nextLine)) {
        tableHeader = rawLine;
        tableSep = nextLine;
        i += 1; // skip separator
        continue;
      }
      units.push({
        kind: 'table_row',
        text: rawLine,
        tableHeader,
        tableSep,
        index: units.length,
      });
      continue;
    }
    tableHeader = null;
    tableSep = null;

    // Spreadsheet row lines ("Row 4 | ...")
    if (/^Row\s+\d+\s*\|/i.test(rawLine) || /^(?:File:|Columns:|Sheet:)/i.test(rawLine)) {
      units.push({
        kind: /^Row\s+\d+\s*\|/i.test(rawLine) ? 'sheet_row' : 'header',
        text: rawLine,
        index: units.length,
      });
      continue;
    }

    // Heading / structural bracket tag line
    if (/^#{1,6}\s+/.test(rawLine) || (/^\[[^\]]{2,100}\]$/.test(rawLine) && rawLine.length <= 120)) {
      units.push({ kind: 'header', text: rawLine, index: units.length });
      continue;
    }

    // Split long prose line into sentences while preserving abbreviations/decimals
    const sentences = rawLine
      .split(/(?<=[.!?])\s+(?=[A-Z0-9\[\("'])/)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const s of sentences) {
      units.push({ kind: 'sentence', text: s, index: units.length });
    }
  }
  return units;
}

function scoreUnit(unit, { queryTokens, synonyms, identifiers, isSummary }) {
  const text = unit.text;
  const lower = text.toLowerCase();

  if (unit.kind === 'header') {
    let hHits = 0;
    for (const t of queryTokens) if (lower.includes(t)) hHits++;
    return 1.2 + hHits * 1.8;
  }

  let score = 0;
  let directHits = 0;
  for (const t of queryTokens) {
    if (lower.includes(t)) {
      directHits++;
      score += 3.2;
    }
  }
  if (queryTokens.length > 0 && directHits > 0) {
    score += (directHits / queryTokens.length) * 3.0;
  }

  for (const syn of synonyms) {
    if (lower.includes(syn)) score += 1.4;
  }

  for (const id of identifiers) {
    if (lower.includes(id)) score += 4.5;
  }

  // Fact-density signals (preserve numbers, dates, percentages, ID codes, entities)
  const numbers = (text.match(NUMBER_FACT_RE) || []).length;
  const dates = (text.match(DATE_RE) || []).length;
  const codes = (text.match(ID_CODE_RE) || []).length;
  const entities = (text.match(ENTITY_RE) || []).length;

  const factBonus =
    Math.min(3.6, numbers * 0.9) +
    Math.min(2.0, dates * 1.0) +
    Math.min(2.5, codes * 1.25) +
    Math.min(1.8, entities * 0.45);

  if (isSummary) {
    // Summaries value dense facts/metrics/risks/decisions even when exact query words differ
    score += factBonus * 1.35;
    if (
      /\b(?:revenue|margin|profit|loss|growth|risk|delay|impact|total|commissioned|target|finding|conclusion|recommendation|policy|limit|deadline|million|billion|crore|lakh|percent|%)\b/i.test(
        text,
      )
    ) {
      score += 2.6;
    }
  } else {
    // Focused QA: fact density boosts matching sentences strongly, mild tie-breaker otherwise
    score += directHits > 0 ? factBonus : factBonus * 0.25;
  }

  if (unit.kind === 'table_row' || unit.kind === 'sheet_row') {
    score += directHits > 0 ? 2.5 : 0.4;
  }

  // Penalize repetitive administrative boilerplate with zero query match and low fact density
  if (directHits === 0 && numbers === 0 && codes === 0 && text.length > 120) {
    score -= 1.2;
  }

  return score;
}

/**
 * Compress one passage extractively to fit within `maxTokens` while preserving exact facts and structure.
 */
export function compressPassage(text, query, { maxTokens = 300, isSummary = false } = {}) {
  const raw = String(text || '').trim();
  const origTokens = estimateTokens(raw);
  if (!raw || origTokens <= maxTokens) {
    return { text: raw, originalTokens: origTokens, compressedTokens: origTokens, compressed: false };
  }

  // Preserve leading bracketed label/section header if present
  const prefixMatch = raw.match(HEADING_PREFIX_RE);
  const leadingPrefix = prefixMatch ? prefixMatch[0].trim() : '';
  const body = leadingPrefix ? raw.slice(prefixMatch[0].length).trim() : raw;

  const expanded = expandQueryTerms(query);
  const subject = subjectTokens(query);
  const queryTokens = subject.length ? subject : expanded.tokens;
  const units = splitUnits(body);

  if (units.length <= 1) {
    const maxChars = Math.max(120, Math.floor(maxTokens * 3.6));
    const clipped = raw.length > maxChars ? `${raw.slice(0, maxChars - 1)}…` : raw;
    return {
      text: clipped,
      originalTokens: origTokens,
      compressedTokens: estimateTokens(clipped),
      compressed: clipped.length < raw.length,
    };
  }

  // Deduplicate exact repeated boilerplate sentences inside the same passage
  const seenText = new Set();
  const deduped = [];
  for (const unit of units) {
    const key = unit.text.toLowerCase().replace(/\s+/g, ' ').trim();
    if (unit.kind === 'sentence' && seenText.has(key)) continue;
    seenText.add(key);
    deduped.push(unit);
  }

  const scored = deduped.map((unit) => ({
    unit,
    score: scoreUnit(unit, {
      queryTokens,
      synonyms: expanded.synonyms,
      identifiers: expanded.identifiers,
      isSummary,
    }),
    tokens: estimateTokens(unit.text),
  }));

  // Reserve space for leading prefix
  let usedTokens = leadingPrefix ? estimateTokens(leadingPrefix) : 0;
  const selectedIndexes = new Set();

  // Always consider highest-scoring units first, keeping structural headers that precede selected items
  const ranked = [...scored].sort((a, b) => b.score - a.score || a.unit.index - b.unit.index);
  for (const item of ranked) {
    if (item.unit.kind === 'header') continue;
    if (usedTokens + item.tokens > maxTokens && selectedIndexes.size > 0) continue;
    selectedIndexes.add(item.unit.index);
    usedTokens += item.tokens;
    if (usedTokens >= maxTokens * 0.92) break;
  }

  // Include any immediately preceding structural header for selected units if budget permits
  for (const item of scored) {
    if (item.unit.kind !== 'header') continue;
    const hasSelectedChild = deduped.some(
      (u) => u.index > item.unit.index && u.index <= item.unit.index + 3 && selectedIndexes.has(u.index),
    );
    if (hasSelectedChild && usedTokens + item.tokens <= maxTokens * 1.05) {
      selectedIndexes.add(item.unit.index);
      usedTokens += item.tokens;
    }
  }

  // Reassemble in original document order
  const outLines = [];
  if (leadingPrefix) outLines.push(leadingPrefix);
  let emittedTableHeader = null;
  for (const unit of deduped) {
    if (!selectedIndexes.has(unit.index)) continue;
    if (unit.kind === 'table_row' && unit.tableHeader && emittedTableHeader !== unit.tableHeader) {
      outLines.push(unit.tableHeader);
      if (unit.tableSep) outLines.push(unit.tableSep);
      emittedTableHeader = unit.tableHeader;
    }
    outLines.push(unit.text);
  }

  const compressedText = outLines.join('\n').trim();
  const compressedTokens = estimateTokens(compressedText);
  return {
    text: compressedText || raw.slice(0, Math.floor(maxTokens * 3.6)),
    originalTokens: origTokens,
    compressedTokens,
    compressed: compressedTokens < origTokens,
  };
}

/**
 * Compress an array of retrieved RAG sources to fit within `maxTotalTokens`.
 * Allocates per-source budgets weighted by rerank score so multi-section documents
 * retain facts across all top-K passages rather than letting chunk 1 consume the entire budget.
 *
 * @param {Array<object>} sources
 * @param {string} query
 * @param {object} [options]
 * @param {number} [options.maxTotalTokens=1100]
 * @param {boolean} [options.broad=false]
 * @returns {{
 *   sources: Array<object>,
 *   stats: {
 *     originalTokens: number,
 *     compressedTokens: number,
 *     compressionRatio: number,
 *     compressedCount: number,
 *   }
 * }}
 */
export function compressRetrievedSources(sources = [], query = '', { maxTotalTokens = 1100, broad = false } = {}) {
  if (!Array.isArray(sources) || !sources.length) {
    return {
      sources: [],
      stats: { originalTokens: 0, compressedTokens: 0, compressionRatio: 1, compressedCount: 0 },
    };
  }

  const cfg = getOptimizationConfig();
  const totalOrig = sources.reduce((sum, s) => sum + estimateTokens(s.text), 0);
  const isSummary = broad || SUMMARY_QUERY_RE.test(String(query || ''));

  // Fast pass-through if already compact and under threshold
  if (totalOrig <= Math.min(maxTotalTokens, cfg.rag.minCompressTokens)) {
    return {
      sources,
      stats: {
        originalTokens: totalOrig,
        compressedTokens: totalOrig,
        compressionRatio: 1,
        compressedCount: 0,
      },
    };
  }

  // Separate verbatim computed/lookup spreadsheet answers from compressible text passages
  let reservedTokens = 0;
  const compressibleIndexes = [];
  sources.forEach((s, idx) => {
    if (s.computed || s.lookup) {
      reservedTokens += estimateTokens(s.text);
    } else {
      compressibleIndexes.push(idx);
    }
  });

  const remainingBudget = Math.max(200, maxTotalTokens - reservedTokens);
  const n = compressibleIndexes.length;

  // Weight per-source budget by rerank position (top sources get slightly more room, every kept source gets >= 110 tokens)
  const weights = compressibleIndexes.map((idx, pos) => {
    const s = sources[idx];
    const base = typeof s.rerankScore === 'number' && s.rerankScore > 0 ? s.rerankScore + 0.05 : 1 / (1 + pos * 0.25);
    return isSummary ? 1 : base;
  });
  const totalWeight = weights.reduce((a, b) => a + b, 0) || 1;

  let compressedCount = 0;
  const out = sources.map((source, idx) => {
    if (source.computed || source.lookup) return source;
    const pos = compressibleIndexes.indexOf(idx);
    const share = Math.max(
      110,
      Math.floor((weights[pos] / totalWeight) * remainingBudget),
    );
    const res = compressPassage(source.text, query, { maxTokens: share, isSummary });
    if (res.compressed) compressedCount++;
    return {
      ...source,
      text: res.text,
      ...(res.compressed ? { compressed: true, originalTokens: res.originalTokens } : {}),
    };
  });

  const totalAfter = out.reduce((sum, s) => sum + estimateTokens(s.text), 0);
  return {
    sources: out,
    stats: {
      originalTokens: totalOrig,
      compressedTokens: totalAfter,
      compressionRatio: totalOrig > 0 ? Number((totalAfter / totalOrig).toFixed(3)) : 1,
      compressedCount,
    },
  };
}
