// Reverse-engineered from Cinnamon/kotaemon (Apache-2.0):
//   - `libs/ktem/ktem/reasoning/{rewoo,react,simple}.py`:
//     Multi-hop sub-question decomposition & ReWOO (`Plan -> Retrieve #E1..#En -> Solve`)
//   - `libs/kotaemon/kotaemon/indices/rankings/` & citation verification:
//     Fine-grained inline citation verification, span alignment, and numeric grounding score
import { keywordTokens } from './structuredStore.js';
import { subjectTokens } from './queryRouter.js';

const QUESTION_STARTERS =
  /^(?:what|who|whom|whose|where|when|which|why|how|can|could|does|do|did|is|are|was|were|find|list|show|tell|explain|summarize|compare|calculate)\b/i;

const COMPARISON_PATTERN =
  /\b(?:compare|contrast|difference\s+between|versus|vs\.?)\s+([^?.!]{2,60}?)\s+(?:and|with|vs\.?|versus|to)\s+([^?.!]{2,60})/i;

const NUMBERED_SUBQUESTIONS_RE = /(?:^|\s)(?:\d+[.)]|\([a-z\d]\))\s+([^?\n]+\??)/gi;

/**
 * Decomposes a complex or multi-hop user question into atomic retrieval sub-queries
 * (inspired by Kotaemon's `ReWOOPipeline` / question decomposition).
 */
export function decomposeMultiHopQuestion(question, { maxSubQueries = 4 } = {}) {
  const clean = String(question || '').trim();
  if (!clean) {
    return { isMultiHop: false, strategy: 'single', subQueries: [], plan: [] };
  }

  // 1. Numbered list of questions: "1) What is X? 2) What is Y?"
  const numberedMatches = [...clean.matchAll(NUMBERED_SUBQUESTIONS_RE)]
    .map((m) => m[1].trim())
    .filter((q) => q.length >= 5);
  if (numberedMatches.length >= 2) {
    const subQueries = numberedMatches.slice(0, maxSubQueries);
    return {
      isMultiHop: true,
      strategy: 'numbered',
      subQueries,
      plan: buildRewooSteps(subQueries),
    };
  }

  // 2. Multiple question-mark sentences: "What is the casual leave policy? And how many maternity weeks are given?"
  const questionSentences = clean
    .split(/(?<=\?)\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 6);
  if (questionSentences.length >= 2) {
    const subQueries = questionSentences.slice(0, maxSubQueries);
    return {
      isMultiHop: true,
      strategy: 'multi-sentence',
      subQueries,
      plan: buildRewooSteps(subQueries),
    };
  }

  // 3. Explicit comparison between two entities/topics: "Compare X and Y" / "difference between X and Y"
  const cmp = clean.match(COMPARISON_PATTERN);
  if (cmp) {
    const left = cmp[1].trim().replace(/[,.?;:]+$/, '');
    const right = cmp[2].trim().replace(/[,.?;:]+$/, '');
    if (
      left.length >= 2 &&
      right.length >= 2 &&
      left.toLowerCase() !== right.toLowerCase() &&
      !/^(?:both|all|these|those|the)\s+(?:files|documents|uploads|pdfs|sheets)$/i.test(left)
    ) {
      const subQueries = [left, right, clean].slice(0, maxSubQueries);
      return {
        isMultiHop: true,
        strategy: 'comparison',
        subQueries,
        plan: buildRewooSteps(subQueries),
      };
    }
  }

  // 4. Conjoined clauses where the second clause introduces a second interrogative:
  //    "What is the casual leave policy and what is the maternity leave duration?"
  //    "Tell me the revenue in 2024 and also explain the main operational risk"
  const conjunctionParts = clean
    .split(/\s+(?:and\s+also|as\s+well\s+as|and\s+(?=(?:what|who|where|when|which|why|how|tell|list|show|explain)\b)|;\s*)\s*/i)
    .map((p) => p.trim())
    .filter((p) => p.length >= 6);

  if (
    conjunctionParts.length >= 2 &&
    conjunctionParts.every(
      (part, idx) => idx === 0 || QUESTION_STARTERS.test(part) || keywordTokens(part).length >= 2,
    )
  ) {
    const subQueries = conjunctionParts.slice(0, maxSubQueries);
    return {
      isMultiHop: true,
      strategy: 'conjunction',
      subQueries,
      plan: buildRewooSteps(subQueries),
    };
  }

  return {
    isMultiHop: false,
    strategy: 'single',
    subQueries: [clean],
    plan: buildRewooSteps([clean]),
  };
}

function buildRewooSteps(subQueries) {
  return subQueries.map((q, i) => ({
    id: `#E${i + 1}`,
    plan: `Retrieve evidence for sub-question ${i + 1}: "${q}"`,
    tool: 'Retrieve',
    input: q,
  }));
}

/**
 * Extracts significant numbers (excluding `[Source N]` indices) from text for grounding verification.
 */
function extractNumbers(text) {
  const withoutCitations = String(text || '').replace(/\[Source\s+\d+(?:\s*,\s*\d+)*\]/gi, ' ');
  const matches = withoutCitations.match(/\b\d+(?:,\d{2,3})*(?:\.\d+)?%?\b/g) || [];
  return [...new Set(matches.map((m) => m.replace(/,/g, '')))];
}

/**
 * Locates the character span `[start, end]` in `sourceText` that best matches `claimSentence`.
 */
export function findSupportingSpan(claimSentence, sourceText) {
  const src = String(sourceText || '');
  if (!src.trim()) return null;
  const tokens = subjectTokens(claimSentence);
  if (!tokens.length) return { start: 0, end: Math.min(src.length, 160), score: 0.2 };

  // Split source into sentences/lines and score token overlap
  const segments = [];
  const regex = /[^.!?\n]+[.!?\n]*/g;
  let m;
  while ((m = regex.exec(src))) {
    const seg = m[0];
    if (!seg.trim()) continue;
    const lower = seg.toLowerCase();
    const matched = tokens.filter((t) => lower.includes(t)).length;
    segments.push({
      start: m.index,
      end: m.index + seg.trimEnd().length,
      text: seg.trim(),
      score: matched / tokens.length,
    });
  }

  if (!segments.length) return null;
  segments.sort((a, b) => b.score - a.score);
  return segments[0];
}

/**
 * Verifies inline `[Source N]` citations, maps cited claims to source spans,
 * and computes a numeric & lexical grounding score (inspired by `Cinnamon/kotaemon`).
 */
export function verifyInlineCitations(answer, sources = []) {
  const text = String(answer || '');
  const maxSource = Array.isArray(sources) ? sources.length : 0;
  const validCitations = new Set();
  const invalidCitations = new Set();

  // Match [Source 1], [Source 1, 2], [Source 1, Source 2]
  const citationGroupRe = /\[Source\s+(\d+(?:\s*,\s*(?:Source\s+)?\d+)*)\]/gi;
  for (const match of text.matchAll(citationGroupRe)) {
    const nums = (match[1].match(/\d+/g) || []).map(Number);
    for (const n of nums) {
      if (n >= 1 && n <= maxSource) validCitations.add(n);
      else invalidCitations.add(n);
    }
  }

  // Strip out-of-range hallucinated [Source N] markers while preserving valid ones
  const sanitizedAnswer = invalidCitations.size
    ? text
        .replace(citationGroupRe, (full, inner) => {
          const validNums = (inner.match(/\d+/g) || [])
            .map(Number)
            .filter((n) => n >= 1 && n <= maxSource);
          return validNums.length ? `[Source ${validNums.join(', ')}]` : '';
        })
        .replace(/  +/g, ' ')
        .trim()
    : text;

  // Check numeric grounding against combined source text
  const allSourceText = sources.map((s) => String(s?.text || '')).join('\n');
  const sourceNumbers = new Set(extractNumbers(allSourceText));
  const answerNumbers = extractNumbers(sanitizedAnswer);
  const groundedNumbers = [];
  const ungroundedNumbers = [];
  for (const num of answerNumbers) {
    // Small ordinals (1, 2, 3) can appear in prose list numbering
    if (sourceNumbers.has(num) || Number(num) <= 3) groundedNumbers.push(num);
    else ungroundedNumbers.push(num);
  }

  // Build sentence-level evidence alignment for cited sentences
  const sentenceEvidence = [];
  const sentences = sanitizedAnswer
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);

  for (const sentence of sentences) {
    const cited = [...sentence.matchAll(/\[Source\s+(\d+(?:\s*,\s*(?:Source\s+)?\d+)*)\]/gi)]
      .flatMap((m) => (m[1].match(/\d+/g) || []).map(Number))
      .filter((n) => n >= 1 && n <= maxSource);
    if (!cited.length) continue;

    for (const sourceIdx of cited) {
      const src = sources[sourceIdx - 1];
      if (!src) continue;
      const span = findSupportingSpan(sentence, src.text);
      const pageFromLabel = Number(String(src.label || '').match(/^page (\d+)/i)?.[1]);
      const pageNumber = src.pageNumber ?? src.page ?? (Number.isFinite(pageFromLabel) ? pageFromLabel : null);
      sentenceEvidence.push({
        sentence,
        sourceIndex: sourceIdx,
        filename: src.filename,
        documentId: src.documentId,
        versionId: src.versionId || null,
        pageNumber,
        sectionHierarchy: Array.isArray(src.sectionHierarchy) ? src.sectionHierarchy : [],
        label: src.label || (pageNumber ? `page ${pageNumber}` : `chunk ${(src.chunkIndex ?? 0) + 1}`),
        span,
      });
    }
  }

  const numberRatio = answerNumbers.length
    ? groundedNumbers.length / answerNumbers.length
    : 1.0;
  const citationPenalty = invalidCitations.size ? 0.25 : 0;
  const groundingScore = Number(
    Math.max(0, Math.min(1, numberRatio - citationPenalty)).toFixed(2),
  );

  return {
    validCitations: [...validCitations].sort((a, b) => a - b),
    invalidCitations: [...invalidCitations].sort((a, b) => a - b),
    groundedNumbers,
    ungroundedNumbers,
    groundingScore,
    sentenceEvidence,
    pageCitations: buildPageCitations(sanitizedAnswer, sources),
    sanitizedAnswer,
  };
}

/**
 * Maps every cited `[Source N]` reference in an answer to structured page-level PDF/document citations.
 */
export function buildPageCitations(answer, sources = []) {
  const verificationRe = /\[Source\s+(\d+(?:\s*,\s*(?:Source\s+)?\d+)*)\]/gi;
  const seen = new Set();
  const citations = [];
  for (const match of String(answer || '').matchAll(verificationRe)) {
    const nums = (match[1].match(/\d+/g) || []).map(Number);
    for (const idx of nums) {
      if (idx < 1 || idx > sources.length || seen.has(idx)) continue;
      seen.add(idx);
      const src = sources[idx - 1];
      const pageFromLabel = Number(String(src?.label || '').match(/^page (\d+)/i)?.[1]);
      const pageNumber =
        src?.pageNumber ?? src?.page ?? (Number.isFinite(pageFromLabel) ? pageFromLabel : null);
      citations.push({
        sourceIndex: idx,
        documentId: src?.documentId || null,
        versionId: src?.versionId || null,
        filename: src?.filename || null,
        pageNumber,
        sectionHierarchy: Array.isArray(src?.sectionHierarchy) ? src.sectionHierarchy : [],
        label: src?.label || (pageNumber ? `page ${pageNumber}` : `chunk ${(src?.chunkIndex ?? 0) + 1}`),
        snippet: String(src?.text || '').slice(0, 220),
      });
    }
  }
  return citations;
}
