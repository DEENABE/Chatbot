/**
 * Strips inline citation / reference markers and standalone Source/Reference
 * footers from both chat responses and generated documents, while preserving
 * all markdown links (e.g. `[file.pdf](#chanakya-output=...)`).
 */

// Inline bracketed reference tags NOT followed by `(` (so markdown links stay intact).
const INLINE_REF_RE =
  /[ \t]*\[(?:sources?\s*\d+(?:\s*[,;&–-]\s*(?:sources?\s*)?\d+)*(?:\s*:[^\]\n]{0,120})?|sources?\s*:[^\]\n]{0,120}|(?:p\.?|pp\.?|page|pages)\s*\d+(?:\s*[–-]\s*\d+)?|§\s*[^\]\n]{1,80}|para(?:graph)?s?\.?\s*\d+(?:\s*[–-]\s*\d+)?|slides?\s*\d+(?:\s*[–-]\s*\d+)?|sheet\s+[^\]\n;,]{1,60}|rows?\s*\d+(?:\s*[–-]\s*\d+)?|records?\s*\d+(?:\s*[–-]\s*\d+)?|chunks?\s*\d+|ref(?:erence)?s?\s*:?\s*[^\]\n]{1,60}|text)\](?!\()/gi;

// Inline parenthetical citation tags like "(Source 1)" or "(Sources 1, 2)" or "(p. 3)"
const PAREN_REF_RE =
  /[ \t]*\((?:sources?\s*\d+(?:\s*[,;&–-]\s*(?:sources?\s*)?\d+)*|(?:p\.?|pp\.?|page)\s*\d+(?:\s*[–-]\s*\d+)?)\)/gi;

// Standalone Source / Sources / Reference lines (markdown italic, bold, or plain)
const SOURCE_LINE_RE =
  /^\s*(?:[_*]{0,2})(?:sources?|references?)\s*:\s*.*(?:[_*]{0,2})\s*$/i;

// Heading that introduces a trailing Sources / References section
const SOURCE_HEADING_RE = /^\s*(?:#{1,6}\s+|\*{2})?(?:sources?|references?)(?:\*{2})?:?\s*$/i;

/**
 * Remove reference / citation values from markdown or plain text.
 * Preserves download links (`[name](#chanakya-output=...)`) and real prose.
 */
export function stripReferenceTags(text) {
  if (!text) return '';
  const raw = String(text).replace(/\r\n/g, '\n');
  const lines = raw.split('\n');
  const kept = [];
  let skipTrailingSources = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (SOURCE_LINE_RE.test(line)) continue;
    if (SOURCE_HEADING_RE.test(line)) {
      // Only skip the heading + following bullet list if it is at/near the end or lists file refs
      skipTrailingSources = true;
      continue;
    }
    if (skipTrailingSources) {
      if (!line.trim() || /^\s*(?:[-*•]|\d+[.)])\s+/.test(line)) continue;
      skipTrailingSources = false;
    }
    let cleaned = line.replace(INLINE_REF_RE, '').replace(PAREN_REF_RE, '');
    // Fix stray space left before punctuation after removing a citation tag
    cleaned = cleaned.replace(/[ \t]+([.,;:!?])/g, '$1').replace(/[ \t]{2,}/g, ' ');
    kept.push(cleaned);
  }

  return kept
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd();
}

/**
 * Strip inline references from a single short string (cell, bullet, title, heading).
 */
export function stripInlineRefs(text) {
  if (text === null || text === undefined) return '';
  return String(text)
    .replace(INLINE_REF_RE, '')
    .replace(PAREN_REF_RE, '')
    .replace(/[ \t]+([.,;:!?])/g, '$1')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

/**
 * True if a single block is purely a Source / Reference footer that should be hidden.
 */
export function isReferenceOnlyText(text) {
  const t = String(text || '').trim();
  if (!t) return false;
  return SOURCE_LINE_RE.test(t) || SOURCE_HEADING_RE.test(t);
}

/**
 * Clean all reference values from a structured document block array before rendering
 * any file format (DOCX, PDF, PPTX, HTML, MD, TXT, XLSX, CSV).
 */
export function stripReferenceFromBlocks(blocks) {
  const out = [];
  let skippingSourcesSection = false;
  for (const b of Array.isArray(blocks) ? blocks : []) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'heading') {
      if (SOURCE_HEADING_RE.test(b.text || '')) {
        skippingSourcesSection = true;
        continue;
      }
      skippingSourcesSection = false;
      const text = stripInlineRefs(b.text);
      if (text) out.push({ ...b, text });
      continue;
    }
    if (skippingSourcesSection) {
      if (b.type === 'bullets' || b.type === 'numbered' || b.type === 'paragraph') continue;
      skippingSourcesSection = false;
    }
    if (b.type === 'paragraph' || b.type === 'callout') {
      if (isReferenceOnlyText(b.text)) continue;
      const text = stripReferenceTags(b.text).trim();
      if (text) out.push({ ...b, text });
    } else if (b.type === 'bullets' || b.type === 'numbered') {
      const items = (b.items || [])
        .map((i) => stripInlineRefs(i))
        .filter((i) => i && !isReferenceOnlyText(i));
      if (items.length) out.push({ ...b, items });
    } else if (b.type === 'kv') {
      const pairs = (b.pairs || [])
        .filter((p) => !/^(?:sources?|references?)$/i.test(String(p.key || '').trim()))
        .map((p) => ({ key: stripInlineRefs(p.key), value: stripInlineRefs(p.value) }))
        .filter((p) => p.key && p.value);
      if (pairs.length) out.push({ ...b, pairs });
    } else if (b.type === 'table') {
      const columns = (b.columns || []).map((c) => stripInlineRefs(c));
      const rows = (b.rows || []).map((r) =>
        Array.isArray(r) ? r.map((v) => (typeof v === 'string' ? stripInlineRefs(v) : v)) : [],
      );
      if (columns.length) out.push({ ...b, columns, rows });
    } else {
      out.push(b);
    }
  }
  return out;
}

/**
 * Streaming token filter: buffers potential `[Source N]` / `[p.3]` / `[§ ...]` /
 * `_Source: ..._` sequences while tokens arrive from Ollama, stripping references
 * in real time before emitting to the client. Markdown links `[label](url)` pass
 * through untouched.
 */
function isPartialSourceLine(tail) {
  const s = tail.replace(/^\s*[_*]{0,2}/, '').toLowerCase();
  if (!s) return false;
  if (s.includes(':')) return /^(?:sources?|references?)\s*:/.test(s);
  return 'sources'.startsWith(s) || 'references'.startsWith(s);
}

export function createReferenceStripStream(emit) {
  let pending = '';

  const flushSafe = (force = false) => {
    while (pending.length) {
      // Check for a bracket `[` that might open a reference tag
      const openIdx = pending.indexOf('[');
      if (openIdx === -1) {
        // Also hold a partial trailing "_Source:" / "Source:" line if not forced
        const lastNl = pending.lastIndexOf('\n');
        const tail = lastNl >= 0 ? pending.slice(lastNl + 1) : pending;
        if (!force && isPartialSourceLine(tail) && tail.length < 180) {
          if (lastNl >= 0) {
            emit(pending.slice(0, lastNl + 1));
            pending = tail;
          }
          return;
        }
        if (!force) {
          // Hold trailing spaces/tabs in case the next chunk starts with `[Source N]`
          let emitEnd = pending.length;
          while (emitEnd > 0 && (pending[emitEnd - 1] === ' ' || pending[emitEnd - 1] === '\t')) {
            emitEnd--;
          }
          if (emitEnd > 0) {
            emit(pending.slice(0, emitEnd));
            pending = pending.slice(emitEnd);
          }
          return;
        }
        const cleaned = stripReferenceTags(pending);
        if (cleaned) emit(cleaned);
        pending = '';
        return;
      }

      if (openIdx > 0) {
        // Hold any horizontal whitespace immediately preceding `[` so stripping a bracketed
        // reference tag does not leave a double space or a stray space before punctuation.
        let emitEnd = openIdx;
        while (emitEnd > 0 && (pending[emitEnd - 1] === ' ' || pending[emitEnd - 1] === '\t')) {
          emitEnd--;
        }
        if (emitEnd > 0) {
          emit(pending.slice(0, emitEnd));
          pending = pending.slice(emitEnd);
        }
      }

      const bracketStart = pending.indexOf('[');
      const closeIdx = pending.indexOf(']', bracketStart);
      if (closeIdx === -1) {
        // Still waiting for closing `]`; if it gets too long or hits newline, it's not a ref tag
        if (force || pending.length > 96 || pending.includes('\n')) {
          emit(pending);
          pending = '';
        }
        return;
      }

      // Need 1 char after `]` to know if it's a markdown link `[label](url)`
      if (!force && closeIdx === pending.length - 1) return;

      const nextChar = pending[closeIdx + 1] || '';
      const candidate = pending.slice(0, closeIdx + 1);
      if (nextChar !== '(' && INLINE_REF_RE.test(candidate)) {
        INLINE_REF_RE.lastIndex = 0;
        pending = pending.slice(closeIdx + 1);
        continue;
      }
      INLINE_REF_RE.lastIndex = 0;
      emit(candidate);
      pending = pending.slice(closeIdx + 1);
    }
  };

  return {
    push(chunk) {
      if (!chunk) return;
      pending += String(chunk);
      flushSafe(false);
    },
    flush() {
      flushSafe(true);
    },
  };
}
