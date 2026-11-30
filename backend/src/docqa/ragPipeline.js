// Reverse-engineered from open-webui/open-webui & open-webui/pipelines (MIT),
// Mintplex-Labs/anything-llm (MIT), Cinnamon/kotaemon (Apache-2.0), and infiniflow/ragflow (Apache-2.0):
//   - Inline `#` knowledge/document/folder/tag targeting (`#report.pdf`, `#Invoices`, `#knowledge`)
//   - Pre-retrieval `ragInlet` pipeline hook (tag resolution, query expansion, multi-hop decomposition)
//   - Post-generation `ragOutlet` pipeline hook (citation sanitization, grounding verification, rich source metadata)
import { expandQueryTerms } from './ragflowProfiles.js';
import { decomposeMultiHopQuestion, verifyInlineCitations } from './kotaemonReasoning.js';

// Matches Open-WebUI inline `#mention` tokens (e.g., `#leave-policy.pdf`, `#Invoices`, `#knowledge`)
// while ignoring Markdown headings (`# Heading` with a space), internal `#chanakya-*` anchors,
// and CSS hex colors (`#fff`, `#1a2b3c`).
const INLINE_HASH_MENTION_RE = /(?:^|(?<=\s))#([a-zA-Z][a-zA-Z0-9_./-]{1,79})(?=\s|[?.!,;:]|$)/g;
const HEX_COLOR_RE = /^[0-9a-f]{3}(?:[0-9a-f]{3})?$/i;

function normalizeToken(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/\.[^.]+$/, '')
    .replace(/[^a-z0-9]+/g, '');
}

/**
 * Parses Open-WebUI style inline `#` mentions from a chat message and resolves them
 * against conversation uploads, workspace documents, and knowledge-base documents/folders.
 *
 * @param {string} message
 * @param {{
 *   chatDocuments?: {id:string, name:string, folder?:string, relativePath?:string}[],
 *   knowledgeDocuments?: {id:string, name:string, folder?:string, relativePath?:string}[],
 *   workspaceDocuments?: {id:string, name:string, folder?:string, relativePath?:string}[],
 * }} [scopes]
 */
export function parseInlineKnowledgeMentions(message, scopes = {}) {
  const text = String(message || '');
  if (!text.includes('#')) {
    return {
      mentions: [],
      matchedDocumentIds: [],
      matchedDocuments: [],
      wantsKnowledge: false,
      wantsAll: false,
      cleanMessage: text,
    };
  }

  const mentions = [];
  for (const match of text.matchAll(INLINE_HASH_MENTION_RE)) {
    const raw = match[1];
    if (/^chanakya-/i.test(raw)) continue;
    if (HEX_COLOR_RE.test(raw)) continue;
    if (!mentions.includes(raw)) mentions.push(raw);
  }

  if (!mentions.length) {
    return {
      mentions: [],
      matchedDocumentIds: [],
      matchedDocuments: [],
      wantsKnowledge: false,
      wantsAll: false,
      cleanMessage: text,
    };
  }

  const allDocs = [
    ...(scopes.chatDocuments || []),
    ...(scopes.workspaceDocuments || []),
    ...(scopes.knowledgeDocuments || []),
  ];
  const matchedMap = new Map();
  let wantsKnowledge = false;
  let wantsAll = false;

  for (const mention of mentions) {
    const lower = mention.toLowerCase();
    const normMention = normalizeToken(mention);

    if (lower === 'knowledge' || lower === 'kb' || lower === 'knowledgebase' || lower === 'library') {
      wantsKnowledge = true;
      for (const doc of scopes.knowledgeDocuments || []) matchedMap.set(doc.id, doc);
      continue;
    }
    if (lower === 'workspace' || lower === 'ws') {
      wantsKnowledge = true;
      for (const doc of scopes.workspaceDocuments || []) matchedMap.set(doc.id, doc);
      continue;
    }
    if (lower === 'all' || lower === 'files' || lower === 'documents' || lower === 'docs') {
      wantsAll = true;
      for (const doc of allDocs) matchedMap.set(doc.id, doc);
      continue;
    }

    for (const doc of allDocs) {
      const docNameLower = String(doc.name || '').toLowerCase();
      const docNorm = normalizeToken(doc.name);
      const folderLower = String(doc.folder || doc.relativePath || '').toLowerCase();
      const folderParts = folderLower.split('/').filter(Boolean);

      const exactNameMatch = docNameLower === lower || docNorm === normMention;
      const prefixNameMatch =
        normMention.length >= 3 && (docNorm.includes(normMention) || normMention.includes(docNorm));
      const folderMatch =
        folderParts.some((p) => p === lower || normalizeToken(p) === normMention) ||
        (lower.includes('/') && folderLower.includes(lower));

      if (exactNameMatch || prefixNameMatch || folderMatch) {
        matchedMap.set(doc.id, doc);
        if (
          (scopes.knowledgeDocuments || []).some((k) => k.id === doc.id) ||
          (scopes.workspaceDocuments || []).some((w) => w.id === doc.id)
        ) {
          wantsKnowledge = true;
        }
      }
    }
  }

  // Strip resolved `#mention` tags from the query text when additional query words exist,
  // or replace `#filename` with `filename` so natural grammar stays intact.
  const stripped = text
    .replace(INLINE_HASH_MENTION_RE, (full, tag) => {
      if (/^chanakya-/i.test(tag) || HEX_COLOR_RE.test(tag)) return full;
      const leading = full.startsWith('#') ? '' : full[0];
      if (/^(?:knowledge|kb|knowledgebase|library|workspace|ws|all)$/i.test(tag)) return leading;
      return `${leading}${tag.replace(/[-_]+/g, ' ')}`;
    })
    .replace(/\s{2,}/g, ' ')
    .trim();

  return {
    mentions,
    matchedDocumentIds: [...matchedMap.keys()],
    matchedDocuments: [...matchedMap.values()],
    wantsKnowledge,
    wantsAll,
    cleanMessage: stripped || text,
  };
}

/**
 * Open-WebUI `inlet` pipeline stage:
 * Enriches an incoming query with inline `#` document/folder resolution,
 * RAGFlow synonym/identifier expansion, and Kotaemon multi-hop decomposition.
 */
export function ragInlet({ message = '', scopes = {} } = {}) {
  const inline = parseInlineKnowledgeMentions(message, scopes);
  const effectiveQuery = inline.cleanMessage || String(message || '').trim();
  const queryExpansion = expandQueryTerms(effectiveQuery);
  const decomposition = decomposeMultiHopQuestion(effectiveQuery);
  const wantsPodcast =
    /\b(?:podcast\s+(?:script|dialogue|overview|episode)|two[- ]host\s+podcast)\b/i.test(
      effectiveQuery,
    );
  const wantsBriefing =
    /\b(?:executive\s+briefing|briefing\s+doc(?:ument)?)\b/i.test(effectiveQuery);

  return {
    originalMessage: message,
    cleanMessage: effectiveQuery,
    inlineMentions: inline.mentions,
    matchedDocumentIds: inline.matchedDocumentIds,
    matchedDocuments: inline.matchedDocuments,
    wantsKnowledge: inline.wantsKnowledge,
    wantsAll: inline.wantsAll,
    queryExpansion,
    decomposition,
    synthesisMode: wantsPodcast ? 'podcast' : wantsBriefing ? 'briefing' : null,
  };
}

/**
 * Enriches retrieved sources with AnythingLLM & Kotaemon metadata (`wordCount`, `chunkSource`, `pinned`, `score`).
 */
export function enrichClientSources(sources = [], { hasAttachments = false } = {}) {
  return sources.map((item, index) => {
    const text = String(item.text || '');
    const words = text.trim() ? text.trim().split(/\s+/).length : 0;
    const pageFromLabel = Number(String(item.label || '').match(/^page (\d+)/i)?.[1]);
    const resolvedPage =
      item.pageNumber ?? (Number.isFinite(pageFromLabel) ? pageFromLabel : undefined);
    return {
      index: index + 1,
      filename: item.filename,
      chunk: item.label || (item.chunkIndex ?? 0) + 1,
      documentId: item.documentId,
      ...(item.versionId ? { versionId: item.versionId } : {}),
      scope: hasAttachments ? 'attachment' : 'knowledge',
      page: resolvedPage,
      ...(resolvedPage != null ? { pageNumber: resolvedPage } : {}),
      ...(Array.isArray(item.sectionHierarchy) && item.sectionHierarchy.length
        ? { sectionHierarchy: item.sectionHierarchy }
        : {}),
      ...(item.parentChunkId ? { parentChunkId: item.parentChunkId } : {}),
      ...(item.chunkStrategy ? { chunkStrategy: item.chunkStrategy } : {}),
      ...(item.pinned ? { pinned: true } : {}),
      ...(typeof item.rerankScore === 'number' ? { score: item.rerankScore } : {}),
      ...(typeof item.similarity === 'number'
        ? { similarity: Number(item.similarity.toFixed(3)) }
        : {}),
      wordCount: words,
      chunkSource: `doc://${item.documentId || 'local'}/${encodeURIComponent(item.filename || 'document')}#${item.chunkIndex ?? 0}`,
    };
  });
}

/**
 * Evaluates whether retrieved sources clear the grounding/confidence threshold
 * so weak or zero-evidence queries abstain safely rather than hallucinating.
 */
export function evaluateRetrievalConfidence({
  query = '',
  sources = [],
  minSimilarity = 0.25,
  broad = false,
} = {}) {
  if (!Array.isArray(sources) || !sources.length) {
    return {
      grounded: false,
      shouldAbstain: !broad,
      confidence: 0,
      reason: 'No verified passages met the minimum relevance threshold in the selected documents.',
    };
  }

  if (sources.some((s) => s.computed || s.lookup)) {
    return { grounded: true, shouldAbstain: false, confidence: 1.0, reason: null };
  }

  const similarities = sources
    .map((s) => (typeof s.similarity === 'number' ? s.similarity : null))
    .filter((v) => v != null);
  const rerankScores = sources
    .map((s) => (typeof s.rerankScore === 'number' ? s.rerankScore : null))
    .filter((v) => v != null);

  const hasPinned = sources.some((s) => s.pinned);
  const maxSim = similarities.length ? Math.max(...similarities) : null;
  const maxRerank = rerankScores.length ? Math.max(...rerankScores) : 0;

  if (!broad && !hasPinned && maxSim != null && maxSim < minSimilarity && maxRerank < 0.08) {
    return {
      grounded: false,
      shouldAbstain: true,
      confidence: Number(maxSim.toFixed(3)),
      reason: `Highest passage similarity (${maxSim.toFixed(2)}) is below minimum threshold (${minSimilarity}).`,
    };
  }

  const confidence = Number(
    Math.min(1, Math.max(maxSim ?? 0, maxRerank, hasPinned ? 0.75 : 0.45)).toFixed(3),
  );
  return { grounded: true, shouldAbstain: false, confidence, reason: null };
}

/**
 * Open-WebUI `outlet` + Kotaemon citation verification stage:
 * Verifies `[Source N]` citations against retrieved sources, removes out-of-range
 * hallucinated source tags, and computes grounding & page-citation metadata.
 */
export function ragOutlet({ answer = '', sources = [], confidenceReport = null } = {}) {
  const verification = verifyInlineCitations(answer, sources);
  return {
    answer: verification.sanitizedAnswer,
    verification: {
      ...verification,
      ...(confidenceReport ? { retrievalConfidence: confidenceReport } : {}),
    },
  };
}
