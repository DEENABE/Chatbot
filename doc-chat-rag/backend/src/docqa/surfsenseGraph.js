// Reverse-engineered from MODSetter/SurfSense (Apache-2.0), Cinnamon/kotaemon, and open-webui/open-webui:
//   - Entity-Relation Knowledge Graph extraction (`extractDocumentGraph`) for GraphRAG multi-hop lookup
//   - Cross-Feature Hybrid Reranker (`rerankPassages`) over Reciprocal Rank Fusion (RRF) candidates
//   - NotebookLM / SurfSense Executive Briefing & Two-Host Podcast Dialogue Script synthesis
import { keywordTokens } from './structuredStore.js';
import { subjectTokens } from './queryRouter.js';
import { expandQueryTerms } from './ragflowProfiles.js';

const COMMON_HEADER_STOP = new Set([
  'The',
  'This',
  'That',
  'These',
  'Those',
  'Every',
  'Unused',
  'Only',
  'When',
  'Where',
  'What',
  'Which',
  'Page',
  'Slide',
  'Row',
  'Sheet',
  'Table',
  'File',
  'Columns',
  'Summary',
  'Introduction',
  'Section',
  'Article',
  'Clause',
  'Chapter',
  'Part',
  'Note',
  'Warning',
]);

const ID_CODE_RE = /\b[A-Z]{1,5}[-_]?\d{2,8}\b/g;
const METRIC_RE =
  /\b(?:\d+(?:,\d{2,3})*(?:\.\d+)?|twelve|twenty(?:\s+six)?|ten|fifteen|thirty)\s*(?:crore|lakh|million|billion|thousand|rupees|rs\.?|inr|usd|\$|₹|%|percent|days?|weeks?|months?|years?|hours?)\b/gi;
const PROPER_PHRASE_RE = /\b([A-Z][a-zA-Z0-9&.-]{2,25}(?:\s+[A-Z][a-zA-Z0-9&.-]{1,25}){0,3})\b/g;
const RELATION_VERB_RE =
  /\b(reported(?:\s+\w+){0,2}|installed(?:\s+\w+){0,2}|receives?|granted(?:\s+for)?|is\s+granted|equals?|works?\s+(?:at|in)|joined(?:\s+in)?|located\s+in|manages?|owns?|supplies?|contains?|requires?|prohibits?)\b/i;

/**
 * Extracts structured entities and subject-relation-object triples from a document's
 * chunks and tables (SurfSense / GraphRAG offline entity-relationship extractor).
 */
export function extractDocumentGraph({
  documentId,
  filename = '',
  chunks = [],
  tables = [],
  maxEntities = 300,
  maxRelations = 400,
} = {}) {
  const entityMap = new Map();
  const relations = [];

  const addEntity = (name, type, chunkIndex = 0) => {
    const clean = String(name || '')
      .replace(/^[\s,.:;[\]()]+|[\s,.:;[\]()]+$/g, '')
      .trim();
    if (clean.length < 2 || clean.length > 80) return null;
    if (COMMON_HEADER_STOP.has(clean)) return null;
    const key = `${type}:${clean.toLowerCase()}`;
    const existing = entityMap.get(key);
    if (existing) {
      existing.mentions += 1;
      return existing;
    }
    if (entityMap.size >= maxEntities) return null;
    const entry = {
      name: clean,
      normalized: clean.toLowerCase(),
      type,
      chunkIndex,
      mentions: 1,
      documentId,
      filename,
    };
    entityMap.set(key, entry);
    return entry;
  };

  const addRelation = (source, relation, target, chunkIndex, evidence) => {
    if (!source || !target || relations.length >= maxRelations) return;
    const s = String(source).trim();
    const t = String(target).trim();
    if (!s || !t || s.toLowerCase() === t.toLowerCase()) return;
    relations.push({
      source: s,
      sourceNorm: s.toLowerCase(),
      relation: String(relation || 'related_to')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 60),
      target: t,
      targetNorm: t.toLowerCase(),
      chunkIndex: chunkIndex ?? 0,
      evidence: String(evidence || '').slice(0, 240),
      documentId,
      filename,
    });
  };

  // 1. Extract entities and row attributes from structured tables
  for (const table of tables || []) {
    const cols = Array.isArray(table.columns) ? table.columns : [];
    const rows = Array.isArray(table.rows) ? table.rows.slice(0, 200) : [];
    for (let rIdx = 0; rIdx < rows.length; rIdx++) {
      const row = rows[rIdx];
      const vals = Array.isArray(row?.values) ? row.values : Array.isArray(row) ? row : [];
      if (!vals.length) continue;
      const primary = String(vals[0] ?? '').trim();
      const second = vals.length > 1 ? String(vals[1] ?? '').trim() : '';
      const subject =
        primary && !/^\d+$/.test(primary) ? primary : second || primary;
      if (!subject) continue;

      addEntity(
        subject,
        /^[A-Z]{1,5}[-_]?\d+$/i.test(subject) ? 'ID_CODE' : 'RECORD_KEY',
        rIdx,
      );
      for (let cIdx = 0; cIdx < Math.min(cols.length, vals.length, 8); cIdx++) {
        const colName = String(cols[cIdx] || '').trim();
        const cellVal = String(vals[cIdx] ?? '').trim();
        if (!colName || !cellVal || cellVal === subject) continue;
        addRelation(
          subject,
          colName,
          cellVal,
          rIdx,
          `${table.name || 'Sheet'} Row ${rIdx + 1}: ${subject} — ${colName}: ${cellVal}`,
        );
      }
    }
  }

  // 2. Extract entities and relational triples from text chunks
  const sampleChunks = (chunks || []).slice(0, 150);
  sampleChunks.forEach((rawChunk, chunkIndex) => {
    const chunk = String(rawChunk || '').replace(/^\[[^\]]+\]\s*/g, '');
    const sentences = chunk
      .split(/(?<=[.!?])\s+|\n+/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 10 && s.length <= 400);

    for (const sentence of sentences) {
      const sentenceEntities = [];

      for (const m of sentence.matchAll(ID_CODE_RE)) {
        const ent = addEntity(m[0], 'ID_CODE', chunkIndex);
        if (ent) sentenceEntities.push(ent);
      }

      for (const m of sentence.matchAll(METRIC_RE)) {
        const ent = addEntity(m[0], 'METRIC', chunkIndex);
        if (ent) sentenceEntities.push(ent);
      }

      for (const m of sentence.matchAll(PROPER_PHRASE_RE)) {
        const phrase = m[1].trim();
        const words = phrase.split(/\s+/);
        while (words.length && COMMON_HEADER_STOP.has(words[0])) words.shift();
        const cleaned = words.join(' ');
        if (cleaned.length >= 3 && ! COMMON_HEADER_STOP.has(cleaned)) {
          const ent = addEntity(cleaned, 'ENTITY', chunkIndex);
          if (ent) sentenceEntities.push(ent);
        }
      }

      // Extract relational triple when a sentence connects two entities via a verb or key-value
      if (sentenceEntities.length >= 2) {
        const verbMatch = sentence.match(RELATION_VERB_RE);
        const relLabel = verbMatch ? verbMatch[1].toLowerCase() : 'associated_with';
        const first = sentenceEntities[0];
        for (let k = 1; k < Math.min(sentenceEntities.length, 4); k++) {
          const target = sentenceEntities[k];
          if (first.normalized !== target.normalized) {
            addRelation(first.name, relLabel, target.name, chunkIndex, sentence);
          }
        }
      }
    }
  });

  return {
    entities: [...entityMap.values()],
    relations,
  };
}

/**
 * Computes query term proximity / density score within a passage (`0.0` to `1.0`).
 */
export function computeTermProximity(tokens, text) {
  if (!tokens || tokens.length < 2) return 0;
  const lower = String(text || '').toLowerCase();
  const positions = [];
  for (const token of tokens) {
    const idx = lower.indexOf(token);
    if (idx >= 0) positions.push(idx);
  }
  if (positions.length < 2) return 0;
  positions.sort((a, b) => a - b);
  const span = positions.at(-1) - positions[0] + 1;
  const idealSpan = tokens.join(' ').length;
  return Math.min(1, Math.max(0, (idealSpan * 2) / Math.max(span, idealSpan)));
}

/**
 * Cross-Feature Hybrid Reranker (SurfSense + Kotaemon + Open-WebUI):
 * Re-scores RRF candidates using semantic similarity, lexical coverage,
 * exact phrase/bigram matches, section heading matches, term proximity,
 * identifier match, and AnythingLLM document pinning priority.
 *
 * @param {string} query
 * @param {{hit: any, score: number}[]} candidates
 * @param {{pinnedDocumentIds?: Set<string>|string[]}} [options]
 */
export function rerankPassages(query, candidates = [], options = {}) {
  if (!Array.isArray(candidates) || !candidates.length) return [];
  const pinnedSet =
    options.pinnedDocumentIds instanceof Set
      ? options.pinnedDocumentIds
      : new Set(options.pinnedDocumentIds || []);

  const expanded = expandQueryTerms(query);
  const subject = subjectTokens(query);
  const queryTokens = subject.length ? subject : expanded.tokens;
  const lowerQuery = String(query || '').toLowerCase();

  // Build bigrams from subject tokens for exact phrase matching
  const bigrams = [];
  for (let i = 0; i + 1 < queryTokens.length; i++) {
    bigrams.push(`${queryTokens[i]} ${queryTokens[i + 1]}`);
  }

  return candidates
    .map((entry) => {
      const hit = entry.hit || entry;
      const baseRrf = Number(entry.score ?? 0);
      const text = String(hit.text || '');
      const lowerText = text.toLowerCase();

      // 1. Direct token coverage
      let matchedTokens = 0;
      for (const t of queryTokens) {
        if (lowerText.includes(t)) matchedTokens++;
      }
      const coverage = queryTokens.length ? matchedTokens / queryTokens.length : 0;

      // 2. Synonym coverage (from RAGFlow query expansion)
      let synonymHits = 0;
      for (const syn of expanded.synonyms) {
        if (lowerText.includes(syn)) synonymHits++;
      }
      const synonymBoost = Math.min(0.015, synonymHits * 0.005);

      // 3. Exact phrase / bigram boost
      let bigramHits = 0;
      for (const bg of bigrams) {
        if (lowerText.includes(bg)) bigramHits++;
      }
      const phraseBoost = bigrams.length ? (bigramHits / bigrams.length) * 0.02 : 0;

      // 4. Heading / structural prefix match boost (`[Section › Subsection]` or `[Resume: ...]`)
      const headerMatch = text.match(/^(?:\[[^\]]+\]\s*)+/);
      const headerText = headerMatch ? headerMatch[0].toLowerCase() : '';
      let headingHits = 0;
      if (headerText) {
        for (const t of queryTokens) {
          if (headerText.includes(t)) headingHits++;
        }
      }
      const headingBoost = queryTokens.length ? (headingHits / queryTokens.length) * 0.018 : 0;

      // 5. Term proximity boost
      const proximity = computeTermProximity(queryTokens, lowerText);
      const proximityBoost = proximity * 0.012;

      // 6. Exact identifier / code boost (e.g. P110, EMP102, 2024)
      let idHits = 0;
      for (const idToken of expanded.identifiers) {
        if (lowerText.includes(idToken)) idHits++;
      }
      const identifierBoost = idHits * 0.025;

      // 7. Cosine similarity contribution when present
      const similarityBoost =
        typeof hit.similarity === 'number' && Number.isFinite(hit.similarity)
          ? Math.max(0, hit.similarity) * 0.02
          : 0;

      // 8. AnythingLLM pinned document boost
      const isPinned = pinnedSet.has(hit.documentId) || hit.pinned === true;
      const pinnedBoost = isPinned ? 0.03 : 0;

      // 9. Overview chunk boost for broad queries ("summarize", "overview", "outline")
      const isOverviewChunk = text.startsWith('[Document Overview:');
      const wantsOverview =
        /\b(?:summarize|summary|overview|outline|main\s+points|what\s+is\s+this\s+document\s+about)\b/i.test(
          lowerQuery,
        );
      const overviewBoost = isOverviewChunk && wantsOverview ? 0.025 : 0;

      const rerankScore =
        baseRrf +
        coverage * 0.025 +
        synonymBoost +
        phraseBoost +
        headingBoost +
        proximityBoost +
        identifierBoost +
        similarityBoost +
        pinnedBoost +
        overviewBoost;

      return {
        ...entry,
        hit: {
          ...hit,
          pinned: isPinned,
          rerankScore: Number(rerankScore.toFixed(5)),
        },
        score: rerankScore,
        rerankFeatures: {
          baseRrf: Number(baseRrf.toFixed(5)),
          coverage: Number(coverage.toFixed(2)),
          phraseBoost: Number(phraseBoost.toFixed(4)),
          headingBoost: Number(headingBoost.toFixed(4)),
          proximityBoost: Number(proximityBoost.toFixed(4)),
          identifierBoost: Number(identifierBoost.toFixed(4)),
          similarityBoost: Number(similarityBoost.toFixed(4)),
          pinnedBoost,
        },
      };
    })
    .sort((a, b) => b.score - a.score);
}

/**
 * Generates a SurfSense / NotebookLM-style Executive Briefing or Two-Host Podcast Script
 * grounded strictly in the retrieved document sources and knowledge graph relations.
 */
export function synthesizeDocumentBriefing({
  title = 'Document Knowledge Briefing',
  sources = [],
  relations = [],
  style = 'briefing',
} = {}) {
  if (!sources.length && !relations.length) {
    return 'No document sources were found to generate a briefing.';
  }

  const facts = sources.slice(0, 6).map((s, idx) => {
    const clean = String(s.text || '')
      .replace(/^\[[^\]]+\]\s*/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 260);
    return {
      cite: `[Source ${idx + 1}]`,
      file: s.filename || 'Document',
      label: s.label || `chunk ${(s.chunkIndex ?? 0) + 1}`,
      snippet: clean,
    };
  });

  if (style === 'podcast') {
    const lines = [
      `# Podcast Deep-Dive: ${title}`,
      '',
      `**Host A (Alex):** Welcome back! Today we're diving into ${facts[0]?.file || 'the uploaded documents'} to unpack the core findings and data points.`,
      `**Host B (Sam):** Glad to be here. We've analyzed ${sources.length} source passage(s)${relations.length ? ` and ${relations.length} knowledge-graph relation(s)` : ''}. Let's start with the headline takeaway.`,
    ];
    facts.forEach((f, idx) => {
      if (idx % 2 === 0) {
        lines.push(
          `**Host A (Alex):** Looking at ${f.file} (${f.label}), a key point stands out: "${f.snippet}" ${f.cite}.`,
        );
      } else {
        lines.push(
          `**Host B (Sam):** Building on that, ${f.file} (${f.label}) also highlights: "${f.snippet}" ${f.cite}.`,
        );
      }
    });
    if (relations.length) {
      const topRel = relations
        .slice(0, 3)
        .map((r) => `${r.source} → ${r.relation} → ${r.target}`)
        .join('; ');
      lines.push(
        `**Host A (Alex):** Connecting the entities across the knowledge graph, we also see: ${topRel}.`,
      );
    }
    lines.push(
      `**Host B (Sam):** That wraps up our cited breakdown of ${title}. Every point is linked directly to the source passages above.`,
    );
    return lines.join('\n\n');
  }

  const sections = [
    `# ${title}`,
    '',
    '## Key Cited Findings',
    ...facts.map((f) => `- **${f.file} (${f.label})**: ${f.snippet} ${f.cite}`),
  ];

  if (relations.length) {
    sections.push(
      '',
      '## Knowledge Graph Connections',
      ...relations
        .slice(0, 8)
        .map((r) => `- **${r.source}** — *${r.relation}* → **${r.target}** (${r.filename})`),
    );
  }

  return sections.join('\n');
}
