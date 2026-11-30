import { createHash } from 'node:crypto';
import { extractStructuredBlocks } from '../../docintel/doclingDocument.js';

export const DEFAULT_CHUNK_TOKENS = 600;
export const DEFAULT_OVERLAP_TOKENS = 100;
export const DEFAULT_PARENT_TOKENS = 1500;
export const DEFAULT_CHILD_TOKENS = 300;
export const DEFAULT_CHILD_OVERLAP = 50;

export const CHUNKING_STRATEGIES = Object.freeze({
  FIXED: 'fixed',
  RECURSIVE: 'recursive',
  SEMANTIC: 'semantic',
  STRUCTURAL: 'structural',
  HEADING: 'heading',
  TABLE_AWARE: 'table-aware',
  PARENT_CHILD: 'parent-child',
  SLIDING_WINDOW: 'sliding-window',
});

const VALID_STRATEGY_SET = new Set(Object.values(CHUNKING_STRATEGIES));

const RECURSIVE_SEPARATORS = ['\n\n\n', '\n\n', '\n', '. ', '! ', '? ', '; ', ', ', ' '];
const HEADING_LINE_RE =
  /^(?:#{1,6}\s+.+|(?:Chapter|Section|Article|Part|Appendix)\s+[IVXLCDM\d]+(?:\.\d+)*[:.\s-]*.*|\d+(?:\.\d+){0,3}\s+[A-Z][^\n]{2,100})$/;

export function normalizeStrategy(strategy = CHUNKING_STRATEGIES.RECURSIVE) {
  const clean = String(strategy || '').trim().toLowerCase();
  if (VALID_STRATEGY_SET.has(clean)) return clean;
  if (clean === 'table' || clean === 'table_aware') return CHUNKING_STRATEGIES.TABLE_AWARE;
  if (clean === 'parent_child' || clean === 'parentchild') return CHUNKING_STRATEGIES.PARENT_CHILD;
  if (clean === 'sliding' || clean === 'sliding_window') return CHUNKING_STRATEGIES.SLIDING_WINDOW;
  if (clean === 'auto' || !clean) return CHUNKING_STRATEGIES.RECURSIVE;
  throw new Error(`Unsupported chunking strategy "${strategy}".`);
}

/**
 * Deterministic offline token estimator (~1.3x words or ceil(chars/4)).
 */
export function estimateTokens(text) {
  const clean = String(text || '').trim();
  if (!clean) return 0;
  const words = clean.split(/\s+/).length;
  return Math.max(Math.ceil(clean.length / 4), Math.ceil(words * 1.3));
}

function makeChunkId(docId, versionId, strategy, index, kind = 'c') {
  const seed = `${docId || 'doc'}:${versionId || 'v1'}:${strategy}:${kind}:${index}`;
  return `chk_${createHash('sha1').update(seed).digest('hex').slice(0, 16)}`;
}

function splitIntoWords(text) {
  return String(text || '').trim().split(/\s+/).filter(Boolean);
}

function wordsToTokenBudget(tokensBudget) {
  // Inverse of estimateTokens (~1.3 tokens per word); keep floor >= 1
  return Math.max(1, Math.floor(Number(tokensBudget) / 1.3));
}

function splitSentences(text) {
  return String(text || '')
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function makeRecord(base, overrides = {}) {
  const text = String(overrides.text ?? base.text ?? '').trim();
  const chunkStrategy = overrides.chunkStrategy || base.chunkStrategy;
  const chunkIndex = overrides.chunkIndex ?? base.chunkIndex ?? 0;
  const chunkType = overrides.chunkType || base.chunkType || 'text';
  const documentId = overrides.documentId ?? base.documentId ?? null;
  const versionId = overrides.versionId ?? base.versionId ?? null;
  const chunkId =
    overrides.chunkId ||
    makeChunkId(documentId, versionId, chunkStrategy, chunkIndex, chunkType === 'parent' ? 'p' : 'c');

  return {
    chunkId,
    documentId,
    versionId,
    chunkIndex,
    pageNumber: overrides.pageNumber ?? base.pageNumber ?? null,
    sectionHierarchy: Array.isArray(overrides.sectionHierarchy)
      ? overrides.sectionHierarchy
      : base.sectionHierarchy || [],
    elementId: overrides.elementId ?? base.elementId ?? null,
    chunkType,
    chunkStrategy,
    parentChunkId: overrides.parentChunkId ?? null,
    tokenCount: estimateTokens(text),
    contentLength: text.length,
    text,
    sourceMetadata: overrides.sourceMetadata || base.sourceMetadata || {},
  };
}

// ---------------------------------------------------------------------------
// 1. FIXED & 8. SLIDING WINDOW
// ---------------------------------------------------------------------------

function chunkFixedOrSliding(text, { strategy, chunkSize, chunkOverlap, meta }) {
  const words = splitIntoWords(text);
  if (!words.length) return [];

  const maxWords = wordsToTokenBudget(chunkSize);
  const overlapWords = Math.min(Math.max(0, wordsToTokenBudget(chunkOverlap)), Math.max(0, maxWords - 1));
  const step = Math.max(1, maxWords - overlapWords);
  const out = [];

  for (let start = 0; start < words.length; start += step) {
    const end = Math.min(words.length, start + maxWords);
    const sliceText = words.slice(start, end).join(' ');
    if (sliceText) {
      out.push(
        makeRecord(meta, {
          text: sliceText,
          chunkIndex: out.length,
          chunkStrategy: strategy,
          chunkType: strategy === CHUNKING_STRATEGIES.SLIDING_WINDOW ? 'sliding' : 'text',
        }),
      );
    }
    if (end >= words.length) break;
  }
  return out;
}

// ---------------------------------------------------------------------------
// 2. RECURSIVE CHARACTER / SEPARATOR CHUNKER
// ---------------------------------------------------------------------------

function recursiveSplitRaw(text, maxTokens, sepIndex = 0) {
  const clean = String(text || '').trim();
  if (!clean) return [];
  if (estimateTokens(clean) <= maxTokens) return [clean];

  if (sepIndex >= RECURSIVE_SEPARATORS.length) {
    // Hard word-level fallback when even single words exceed budget
    const words = splitIntoWords(clean);
    const budget = wordsToTokenBudget(maxTokens);
    const slices = [];
    for (let i = 0; i < words.length; i += budget) {
      slices.push(words.slice(i, i + budget).join(' '));
    }
    return slices;
  }

  const sep = RECURSIVE_SEPARATORS[sepIndex];
  const parts = clean.split(sep).map((p) => p.trim()).filter(Boolean);
  if (parts.length <= 1) return recursiveSplitRaw(clean, maxTokens, sepIndex + 1);

  const chunks = [];
  let buffer = '';
  for (const part of parts) {
    const joiner = sep === '\n' || sep.includes('\n') ? '\n\n' : ' ';
    const candidate = buffer ? `${buffer}${joiner}${part}` : part;
    if (estimateTokens(candidate) <= maxTokens) {
      buffer = candidate;
      continue;
    }
    if (buffer) {
      chunks.push(buffer);
      buffer = '';
    }
    if (estimateTokens(part) > maxTokens) {
      chunks.push(...recursiveSplitRaw(part, maxTokens, sepIndex + 1));
    } else {
      buffer = part;
    }
  }
  if (buffer) chunks.push(buffer);
  return chunks;
}

function applyTokenOverlap(segments, chunkOverlap, maxTokens) {
  if (!chunkOverlap || segments.length <= 1) return segments;
  const overlapWords = wordsToTokenBudget(chunkOverlap);
  const result = [segments[0]];
  for (let i = 1; i < segments.length; i++) {
    const prevWords = splitIntoWords(segments[i - 1]);
    const tail = prevWords.slice(-overlapWords).join(' ');
    const combined = tail ? `${tail} ${segments[i]}` : segments[i];
    result.push(estimateTokens(combined) <= maxTokens * 1.15 ? combined : segments[i]);
  }
  return result;
}

function chunkRecursive(text, { chunkSize, chunkOverlap, meta }) {
  const raw = recursiveSplitRaw(text, chunkSize);
  const overlapped = applyTokenOverlap(raw, chunkOverlap, chunkSize);
  return overlapped.map((seg, idx) =>
    makeRecord(meta, {
      text: seg,
      chunkIndex: idx,
      chunkStrategy: CHUNKING_STRATEGIES.RECURSIVE,
      chunkType: 'text',
    }),
  );
}

// ---------------------------------------------------------------------------
// 3. SEMANTIC CHUNKER (Offline Local Lexical-Cosine Cohesion Clustering)
// ---------------------------------------------------------------------------

function tokenFreqMap(text) {
  const freq = new Map();
  const tokens = String(text || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 2);
  for (const t of tokens) freq.set(t, (freq.get(t) || 0) + 1);
  return freq;
}

function lexicalCosine(a, b) {
  if (!a.size || !b.size) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (const [k, v] of a) {
    normA += v * v;
    if (b.has(k)) dot += v * b.get(k);
  }
  for (const v of b.values()) normB += v * v;
  return normA && normB ? dot / (Math.sqrt(normA) * Math.sqrt(normB)) : 0;
}

function chunkSemantic(text, { chunkSize, chunkOverlap, similarityThreshold = 0.08, meta }) {
  const paragraphs = String(text || '')
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
  const units = paragraphs.flatMap((p) => (estimateTokens(p) > chunkSize * 0.7 ? splitSentences(p) : [p]));
  if (!units.length) return [];

  const minMergeTokens = Math.max(40, Math.floor(chunkSize * 0.25));
  const groups = [];
  let current = [units[0]];
  let prevFreq = tokenFreqMap(units[0]);

  for (let i = 1; i < units.length; i++) {
    const unit = units[i];
    const curFreq = tokenFreqMap(unit);
    const sim = lexicalCosine(prevFreq, curFreq);
    const curText = current.join('\n');
    const curTokens = estimateTokens(curText);
    const nextTokens = estimateTokens(`${curText}\n${unit}`);
    const isHeadingBreak = HEADING_LINE_RE.test(unit);

    const shouldBreak =
      nextTokens > chunkSize ||
      (curTokens >= minMergeTokens && (isHeadingBreak || sim < similarityThreshold));

    if (shouldBreak) {
      groups.push(curText);
      current = [unit];
    } else {
      current.push(unit);
    }
    prevFreq = curFreq;
  }
  if (current.length) groups.push(current.join('\n'));

  const splitOversized = groups.flatMap((g) => recursiveSplitRaw(g, chunkSize));
  const finalTexts = applyTokenOverlap(splitOversized, chunkOverlap, chunkSize);
  return finalTexts.map((seg, idx) =>
    makeRecord(meta, {
      text: seg,
      chunkIndex: idx,
      chunkStrategy: CHUNKING_STRATEGIES.SEMANTIC,
      chunkType: 'semantic',
    }),
  );
}

// ---------------------------------------------------------------------------
// 4. STRUCTURAL & 5. HEADING CHUNKERS
// ---------------------------------------------------------------------------

function chunkHeading(text, { chunkSize, chunkOverlap, meta }) {
  const lines = String(text || '').replace(/\r/g, '').split('\n');
  const sections = [];
  let stack = [];
  let currentTitle = meta.sourceMetadata?.filename || 'Document';
  let currentLines = [];

  for (const line of lines) {
    const trimmed = line.trim();
    const mdMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (mdMatch || (HEADING_LINE_RE.test(trimmed) && !trimmed.endsWith('.'))) {
      if (currentLines.some((l) => l.trim())) {
        sections.push({
          title: currentTitle,
          hierarchy: stack.length ? [...stack] : [currentTitle],
          body: currentLines.join('\n').trim(),
        });
      }
      const level = mdMatch ? mdMatch[1].length : 1;
      const heading = (mdMatch ? mdMatch[2] : trimmed).trim();
      stack = [...stack.slice(0, level - 1), heading];
      currentTitle = heading;
      currentLines = [];
    } else {
      currentLines.push(line);
    }
  }
  if (currentLines.some((l) => l.trim()) || !sections.length) {
    sections.push({
      title: currentTitle,
      hierarchy: stack.length ? [...stack] : [currentTitle],
      body: currentLines.join('\n').trim(),
    });
  }

  const out = [];
  for (const sec of sections) {
    if (!sec.body && !sec.title) continue;
    const prefix = sec.hierarchy.length ? `[${sec.hierarchy.join(' > ')}]` : '';
    const rawParts = sec.body ? recursiveSplitRaw(sec.body, Math.max(60, chunkSize - estimateTokens(prefix))) : [''];
    const parts = applyTokenOverlap(rawParts, chunkOverlap, chunkSize);
    for (const part of parts) {
      const full = prefix ? (part ? `${prefix}\n${part}` : prefix) : part;
      if (!full.trim()) continue;
      out.push(
        makeRecord(meta, {
          text: full,
          chunkIndex: out.length,
          sectionHierarchy: sec.hierarchy,
          chunkStrategy: CHUNKING_STRATEGIES.HEADING,
          chunkType: 'heading_section',
        }),
      );
    }
  }
  return out;
}

function tableToChunks(table, { maxTokens, meta }) {
  const name = table.name || 'Table';
  const headers = Array.isArray(table.headers)
    ? table.headers.map(String)
    : Array.isArray(table.columns)
      ? table.columns.map(String)
      : [];
  const rawRows = Array.isArray(table.rows) ? table.rows : [];
  const headerLine = headers.length ? `| ${headers.join(' | ')} |` : '';
  const sepLine = headers.length ? `| ${headers.map(() => '---').join(' | ')} |` : '';
  const preamble = [
    `[Table: ${name}${table.pageNumber ? ` (Page ${table.pageNumber})` : ''}]`,
    headerLine,
    sepLine,
  ]
    .filter(Boolean)
    .join('\n');

  const out = [];
  let buf = [];
  const flush = () => {
    if (!buf.length && out.length > 0) return;
    const body = buf.length ? `${preamble}\n${buf.join('\n')}` : preamble;
    out.push(
      makeRecord(meta, {
        text: body,
        chunkIndex: out.length,
        pageNumber: table.pageNumber ?? table.source?.page ?? meta.pageNumber,
        elementId: table.id || table.elementId || null,
        chunkStrategy: CHUNKING_STRATEGIES.TABLE_AWARE,
        chunkType: 'table',
        sourceMetadata: { ...meta.sourceMetadata, tableName: name, headers },
      }),
    );
    buf = [];
  };

  for (const r of rawRows) {
    const cells = Array.isArray(r?.values) ? r.values : Array.isArray(r) ? r : [];
    const line = `| ${cells.map((c) => String(c ?? '').replace(/\s+/g, ' ').trim()).join(' | ')} |`;
    const candidate = buf.length ? `${preamble}\n${buf.join('\n')}\n${line}` : `${preamble}\n${line}`;
    if (buf.length > 0 && estimateTokens(candidate) > maxTokens) {
      flush();
    }
    buf.push(line);
  }
  if (buf.length || !rawRows.length) flush();
  return out;
}

function chunkStructural({ unified, text, tables, chunkSize, chunkOverlap, strategy, meta }) {
  const elements = Array.isArray(unified?.elements) && unified.elements.length
    ? unified.elements
    : extractStructuredBlocks(text || '').map((b, idx) => ({
        elementId: `blk-${idx + 1}`,
        type: b.type,
        level: b.level,
        pageNumber: b.pageNo ?? b.pageNumber ?? 1,
        sectionHierarchy: [],
        text: b.type === 'code' ? `\`\`\`${b.code_language || ''}\n${b.text}\n\`\`\`` : b.text,
      }));

  const out = [];
  let activeHierarchy = [];

  for (const el of elements) {
    if (el.type === 'heading' && el.text) {
      const level = Number(el.level) || 1;
      activeHierarchy = [...activeHierarchy.slice(0, level - 1), el.text];
      continue;
    }
    const hierarchy = el.sectionHierarchy?.length ? el.sectionHierarchy : activeHierarchy;
    const prefix = hierarchy.length ? `[${hierarchy.join(' > ')}]\n` : '';
    const elType = el.type || 'paragraph';
    const rawText = String(el.text || '').trim();
    if (!rawText) continue;

    // Atomic preservation for code, formula, key_value, list, and table elements within reason
    if (['code', 'formula', 'key_value'].includes(elType) && estimateTokens(rawText) <= chunkSize * 1.4) {
      out.push(
        makeRecord(meta, {
          text: `${prefix}${rawText}`.trim(),
          chunkIndex: out.length,
          pageNumber: el.pageNumber ?? meta.pageNumber,
          sectionHierarchy: [...hierarchy],
          elementId: el.elementId || null,
          chunkType: elType,
          chunkStrategy: strategy,
        }),
      );
      continue;
    }

    const parts = applyTokenOverlap(
      recursiveSplitRaw(rawText, Math.max(80, chunkSize - estimateTokens(prefix))),
      chunkOverlap,
      chunkSize,
    );
    for (const part of parts) {
      out.push(
        makeRecord(meta, {
          text: `${prefix}${part}`.trim(),
          chunkIndex: out.length,
          pageNumber: el.pageNumber ?? meta.pageNumber,
          sectionHierarchy: [...hierarchy],
          elementId: el.elementId || null,
          chunkType: elType === 'table' ? 'table' : elType,
          chunkStrategy: strategy,
        }),
      );
    }
  }

  // Append structured tables if table elements were not already included
  const hasTableElements = out.some((c) => c.chunkType === 'table');
  if (!hasTableElements && Array.isArray(tables) && tables.length) {
    for (const table of tables) {
      for (const tc of tableToChunks(table, { maxTokens: chunkSize, meta })) {
        tc.chunkIndex = out.length;
        tc.chunkStrategy = strategy;
        out.push(tc);
      }
    }
  }

  return out;
}

// ---------------------------------------------------------------------------
// 6. TABLE-AWARE CHUNKER & 7. PARENT-CHILD TWO-TIER CHUNKER
// ---------------------------------------------------------------------------

function chunkTableAware({ text, tables, unified, chunkSize, chunkOverlap, meta }) {
  const out = [];
  if (Array.isArray(tables) && tables.length) {
    for (const table of tables) {
      for (const tc of tableToChunks(table, { maxTokens: chunkSize, meta })) {
        tc.chunkIndex = out.length;
        out.push(tc);
      }
    }
  }

  if (text && String(text).trim()) {
    const prose = unified?.elements?.length
      ? chunkStructural({
          unified: {
            ...unified,
            elements: unified.elements.filter((e) => e.type !== 'table'),
          },
          text: '',
          tables: [],
          chunkSize,
          chunkOverlap,
          strategy: CHUNKING_STRATEGIES.TABLE_AWARE,
          meta,
        })
      : chunkRecursive(text, { chunkSize, chunkOverlap, meta });

    for (const p of prose) {
      p.chunkIndex = out.length;
      p.chunkStrategy = CHUNKING_STRATEGIES.TABLE_AWARE;
      out.push(p);
    }
  }
  return out;
}

function chunkParentChild({
  unified,
  text,
  tables,
  parentTokens = DEFAULT_PARENT_TOKENS,
  childTokens = DEFAULT_CHILD_TOKENS,
  childOverlap = DEFAULT_CHILD_OVERLAP,
  meta,
}) {
  // Tier 1: Coherent Parent Sections (heading / structural segments up to parentTokens)
  const rawParents = unified?.elements?.length
    ? chunkStructural({
        unified,
        text,
        tables,
        chunkSize: parentTokens,
        chunkOverlap: 0,
        strategy: CHUNKING_STRATEGIES.PARENT_CHILD,
        meta,
      })
    : chunkHeading(text, { chunkSize: parentTokens, chunkOverlap: 0, meta });

  // Merge small adjacent siblings within the same hierarchy up to parentTokens
  const parentChunks = [];
  for (const seg of rawParents) {
    const prev = parentChunks[parentChunks.length - 1];
    const sameHier =
      prev &&
      JSON.stringify(prev.sectionHierarchy) === JSON.stringify(seg.sectionHierarchy) &&
      seg.chunkType !== 'table' &&
      prev.chunkType !== 'table';
    if (sameHier && estimateTokens(`${prev.text}\n\n${seg.text}`) <= parentTokens) {
      prev.text = `${prev.text}\n\n${seg.text}`;
      prev.tokenCount = estimateTokens(prev.text);
      prev.contentLength = prev.text.length;
    } else {
      parentChunks.push(
        makeRecord(meta, {
          ...seg,
          chunkId: makeChunkId(meta.documentId, meta.versionId, CHUNKING_STRATEGIES.PARENT_CHILD, parentChunks.length, 'p'),
          chunkIndex: parentChunks.length,
          chunkType: 'parent',
          chunkStrategy: CHUNKING_STRATEGIES.PARENT_CHILD,
          parentChunkId: null,
        }),
      );
    }
  }

  // Tier 2: Precision Child Chunks linked back to Parent
  const chunks = [];
  for (const parent of parentChunks) {
    const childSlices =
      estimateTokens(parent.text) <= childTokens
        ? [parent.text]
        : applyTokenOverlap(recursiveSplitRaw(parent.text, childTokens), childOverlap, childTokens);

    for (const slice of childSlices) {
      chunks.push(
        makeRecord(meta, {
          text: slice,
          chunkIndex: chunks.length,
          pageNumber: parent.pageNumber,
          sectionHierarchy: parent.sectionHierarchy,
          elementId: parent.elementId,
          chunkType: 'child',
          chunkStrategy: CHUNKING_STRATEGIES.PARENT_CHILD,
          parentChunkId: parent.chunkId,
        }),
      );
    }
  }

  return { parentChunks, chunks };
}

// ---------------------------------------------------------------------------
// PUBLIC ENTRYPOINT
// ---------------------------------------------------------------------------

/**
 * Execute one of the 8 configurable chunking strategies over text, tables, and/or UnifiedDocument.
 */
export function chunkDocument(input = {}, options = {}) {
  const strategy = normalizeStrategy(options.strategy || CHUNKING_STRATEGIES.RECURSIVE);
  const chunkSize = Math.max(50, Number(options.chunkSize) || DEFAULT_CHUNK_TOKENS);
  const chunkOverlap = Math.max(0, Number(options.chunkOverlap ?? DEFAULT_OVERLAP_TOKENS));

  const doc = typeof input === 'string' ? { text: input } : input;
  const text = doc.text || '';
  const tables = Array.isArray(doc.tables) ? doc.tables : [];
  const unified = doc.unified || (Array.isArray(doc.elements) ? doc : null);

  const meta = {
    documentId: options.documentId || doc.documentId || null,
    versionId: options.versionId || doc.versionId || null,
    pageNumber: options.pageNumber ?? null,
    chunkStrategy: strategy,
    sourceMetadata: {
      filename: options.filename || doc.name || doc.originalFilename || null,
    },
  };

  let chunks = [];
  let parentChunks = [];

  if (strategy === CHUNKING_STRATEGIES.FIXED || strategy === CHUNKING_STRATEGIES.SLIDING_WINDOW) {
    chunks = chunkFixedOrSliding(text, { strategy, chunkSize, chunkOverlap, meta });
  } else if (strategy === CHUNKING_STRATEGIES.RECURSIVE) {
    chunks = chunkRecursive(text, { chunkSize, chunkOverlap, meta });
  } else if (strategy === CHUNKING_STRATEGIES.SEMANTIC) {
    chunks = chunkSemantic(text, {
      chunkSize,
      chunkOverlap,
      similarityThreshold: options.similarityThreshold,
      meta,
    });
  } else if (strategy === CHUNKING_STRATEGIES.STRUCTURAL) {
    chunks = chunkStructural({ unified, text, tables, chunkSize, chunkOverlap, strategy, meta });
  } else if (strategy === CHUNKING_STRATEGIES.HEADING) {
    chunks = chunkHeading(text, { chunkSize, chunkOverlap, meta });
  } else if (strategy === CHUNKING_STRATEGIES.TABLE_AWARE) {
    chunks = chunkTableAware({ text, tables, unified, chunkSize, chunkOverlap, meta });
  } else if (strategy === CHUNKING_STRATEGIES.PARENT_CHILD) {
    const res = chunkParentChild({
      unified,
      text,
      tables,
      parentTokens: Number(options.parentChunkSize) || Math.max(DEFAULT_PARENT_TOKENS, chunkSize * 2),
      childTokens: Number(options.childChunkSize) || Math.min(DEFAULT_CHILD_TOKENS, chunkSize),
      childOverlap: Number(options.childOverlap ?? Math.min(DEFAULT_CHILD_OVERLAP, chunkOverlap)),
      meta,
    });
    parentChunks = res.parentChunks;
    chunks = res.chunks;
  }

  // Fallback page inference for strategies over multi-page documents
  if (Array.isArray(unified?.pages) && unified.pages.length > 1) {
    for (const chunk of chunks) {
      if (chunk.pageNumber != null) continue;
      const pageMarker = chunk.text.match(/\[Page\s+(\d+)\]/i);
      if (pageMarker) {
        chunk.pageNumber = Number(pageMarker[1]);
      }
    }
  }

  const tokenCounts = chunks.map((c) => c.tokenCount);
  const totalTokens = tokenCounts.reduce((a, b) => a + b, 0);

  return {
    strategy,
    chunks,
    parentChunks,
    plainChunks: chunks.map((c) => c.text),
    stats: {
      strategy,
      totalChunks: chunks.length,
      parentCount: parentChunks.length,
      totalTokens,
      avgTokens: chunks.length ? Math.round(totalTokens / chunks.length) : 0,
      minTokens: chunks.length ? Math.min(...tokenCounts) : 0,
      maxTokens: chunks.length ? Math.max(...tokenCounts) : 0,
    },
  };
}

export function toPlainChunks(chunks = []) {
  return chunks.map((c) => (typeof c === 'string' ? c : String(c?.text || '')));
}
