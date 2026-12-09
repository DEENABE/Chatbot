import { stripReferenceFromBlocks, stripInlineRefs } from './cleanReferences.js';
import {
  CHART_FENCE_TAGS,
  JSON_FENCE_TAGS,
  coerceChartSpec,
  looksLikeChart,
  parseChartJson,
} from './chartSpec.js';
import {
  normalizeDiagramBlock,
  parseDiagramJson,
  parseMermaidToDiagram,
} from './diagramRenderer.js';

/**
 * Rich Markdown / prose → structured document blocks parser.
 *
 * Ensures every generated file (DOCX, PDF, PPTX, HTML, MD, TXT) has real
 * document hierarchy — headings, subheadings, concise paragraphs, bulleted &
 * numbered lists, structured tables, key-value summary grids, callouts, code
 * blocks, and dividers — instead of flattening content into one paragraph.
 *
 * Block shapes:
 *   { type: 'heading', level: 1|2|3, text }
 *   { type: 'paragraph', text, italic? }
 *   { type: 'bullets', items: string[] }
 *   { type: 'numbered', items: string[] }
 *   { type: 'callout', text }
 *   { type: 'kv', pairs: [{ key, value }] }
 *   { type: 'table', columns: string[], rows: string[][], name? }
 *   { type: 'code', text }
 *   { type: 'divider' }
 *   { type: 'chart', ... }
 *   { type: 'pagebreak' }
 */

const CHAT_UI_NOISE_RE =
  /^\s*(?:\[[^\]]*\]\(#chanakya-output=[^)]*\)|_[✓ℹ⚠]|_Showing \d.*_|_You can also ask:.*_|_Every figure is calculated.*_|_Ask for ".*_|\d+\s+rows?\s*[·•]\s*\d+\s+columns?|Copy|CSV)\s*$/iu;

// Assistant meta-lines about how to export/save/download from chat never belong inside the exported file.
const CHAT_EXPORT_HINT_RE =
  /\b(?:you can|just|simply|feel free to)?\s*(?:say|type|ask(?:\s+me)?\s+to)\s+["'“‘]?(?:save|export|download|convert|generate|create|make)\s+(?:this|it|the\s+above)(?:\s+as|\s+to|\s+into)?\s+(?:an?\s+)?(?:pdf|word(?:\s+doc(?:ument)?)?|docx|excel|xlsx|powerpoint|pptx|document|file)\b|\bwhen\s+you(?:'re| are)\s+ready\s+to\s+download\s+(?:this|the)\b|\bif\s+you(?:'d| would)\s+like\s+(?:me\s+to\s+)?(?:save|export|download|generate|create)\s+(?:this|it)\s+as\s+(?:an?\s+)?(?:pdf|word|docx|excel|xlsx|pptx)\b/i;

// Trailing conversational chat sign-offs ("Would you like me to...", "Let me know if...", "Hope this helps!").
const CHAT_CLOSING_RE =
  /^\s*(?:let me know if|feel free to (?:ask|reach out|let me know)|would you like(?:\s+me)?\s+to|do you (?:want|need)(?:\s+me)?\s+to|want me to|shall i|should i|can i help you|need (?:any )?(?:more |further )?help|hope this helps|happy to help|glad to help|if you (?:need|want|have|'d like|would like) any\b|if you have any (?:more |further |other )?questions|please let me know|just (?:say|ask|tell me)|ask away)\b/i;

// Leading conversational chat preambles before the real document starts ("Sure! Here's a complete guide...").
const CHAT_OPENING_RE =
  /^\s*(?:sure|certainly|of course|absolutely|gladly|here(?:'s| is| are)|below (?:is|are)|let me (?:clarify|explain|break down|walk you through|summarize|share|compare))\b[^.\n]{0,180}(?:guide|document|report|summary|overview|breakdown|draft|outline|chart|diagram|table|response|plan|comparison|below|differ|works?|following|details)\b[^.\n]{0,50}[:!.]?\s*$/i;

// Personal greetings at the start of a chat reply ("Hi mariya!", "Hello John,", "Hey there!", "Good morning,").
// Formal letter salutations like "Dear Sir/Madam," are preserved unless they explicitly address the signed-in user.
const LEADING_GREETING_RE =
  /^\s*(?:hi|hello|hey|greetings|good\s+(?:morning|afternoon|evening|day)|welcome(?:\s+back)?|namaste|vanakkam)\b(?:\s+(?:there|everyone|team|friend|folks|all))?(?:[\s,]+(?!(?:there|this|that|it|here|we|i|you)\b)[A-Za-z][A-Za-z0-9._'-]{0,24}(?:\s+(?!(?:there|this|that|it|here|we|i|you|is|are|was|were|have|has|can|will|would|should)\b)[A-Za-z][A-Za-z0-9._'-]{0,24})?)?\s*[!,.:—–-]+\s*/i;

// Conversational acknowledgments & confusion banter right at the start of an opening paragraph.
const LEADING_CHAT_FILLER_RE =
  /^\s*(?:(?:great|good|excellent|wonderful|nice|interesting)\s+question|thanks?(?:\s+you)?\s+for\s+(?:asking|sharing|reaching\s+out)|you(?:'re|\s+are)\s+welcome|no\s+(?:problem|worries)|glad\s+(?:you\s+asked|to\s+help)|happy\s+to\s+help|i(?:'d|\s+would)\s+be\s+(?:happy|glad|delighted)\s+to\s+(?:help|assist|explain|clarify)[^.!?\n]{0,80}|sure(?:\s+thing)?|certainly|of\s+course|absolutely|gladly|there\s+(?:seems?|appears?|might|may)\s+(?:to\s+be\s+)?(?:some|a\s+(?:bit\s+of|little))?\s*confusion\s+here)\s*[!,.:—–-]+\s*/i;

// Trailing conversational lead-in sentence at the end of an intro paragraph ("Let me clarify how ...:").
const TRAILING_INTRO_TRANSITION_RE =
  /(?:^|\s+)(?:let\s+me\s+(?:clarify|explain|break\s+down|walk\s+you\s+through|share|summarize|outline|show\s+you|compare|help\s+(?:you\s+)?understand)|let(?:'s|\s+us)\s+(?:explore|look\s+at|take\s+a\s+look\s+at|break\s+down|dive\s+into|compare)|here(?:'s|\s+is|\s+are)\s+(?:a\s+|an\s+|the\s+)?(?:clear\s+|quick\s+|brief\s+|detailed\s+|complete\s+)?(?:overview|summary|breakdown|comparison|guide|explanation|look|how\b)|below\s+(?:is|are)\s+)[^.!?\n]{0,160}[:!.]?\s*$/i;

// Trailing conversational offer/question sentence inside a closing paragraph.
const TRAILING_CHAT_OFFER_RE =
  /(?:^|\s+)(?:would you like(?:\s+me)?\s+to|do you (?:want|need)(?:\s+me)?\s+to|want me to|shall i|should i|can i help you|let me know if|please let me know|feel free to|hope this helps|happy to help|glad to help|if you (?:need|want|have|'d like|would like)\b)[^.!?\n]*[.!?]?\s*$/i;

const escapeRx = (s) => String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function capitalizeStart(text) {
  const s = String(text || '').trim();
  if (!s) return '';
  return /^[a-z]/.test(s) ? s[0].toUpperCase() + s.slice(1) : s;
}

/**
 * Intelligently removes personal greetings, signed-in user names, conversational
 * filler, and chat-only offers from prose destined for a generated document
 * (Word, PDF, PPTX, HTML, etc.) — never applied to chat replies themselves.
 */
export function cleanChatProseForDocument(
  text,
  { userNames = [], isOpening = false, isClosing = false } = {},
) {
  let out = stripDecorativeEmojis(text);
  if (!out) return '';

  const names = (Array.isArray(userNames) ? userNames : [userNames])
    .map((n) => String(n || '').trim())
    .filter((n) => n.length >= 2 && n.length <= 40);

  // Strip explicit greetings addressing known user names (e.g. "Hi mariya!", "mariya,").
  if (names.length) {
    const nameGroup = names.map(escapeRx).join('|');
    const namedGreetingRe = new RegExp(
      `^\\s*(?:(?:hi|hello|hey|dear|greetings|welcome(?:\\s+back)?|good\\s+(?:morning|afternoon|evening|day)|namaste|vanakkam|thanks?(?:\\s+you)?)\\s*,?\\s*)?(?:${nameGroup})\\s*[!,.:—–-]+\\s*`,
      'i',
    );
    const trailingNameRe = new RegExp(`,?\\s+(?:${nameGroup})\\s*([!?.])?\\s*$`, 'i');
    let prev;
    do {
      prev = out;
      out = out.replace(namedGreetingRe, '').trim();
    } while (out && out !== prev);
    if (isClosing && CHAT_CLOSING_RE.test(out)) {
      out = out.replace(trailingNameRe, '$1').trim();
    }
  }

  // Strip generic personal greetings and conversational filler at the beginning.
  let prev;
  do {
    prev = out;
    out = out.replace(LEADING_GREETING_RE, '').trim();
    if (isOpening || prev !== out) {
      out = out.replace(LEADING_CHAT_FILLER_RE, '').trim();
    }
  } while (out && out !== prev);

  // Strip inline export hints ("Just say 'save this as a Word document'...").
  out = out.replace(INLINE_EXPORT_SENTENCE_RE, '').trim();

  // Strip trailing intro transitions ("Let me clarify how popular LLMs differ from each other:").
  if (isOpening) {
    out = out.replace(TRAILING_INTRO_TRANSITION_RE, '').trim();
  }

  // Strip trailing chat offers/questions from closing paragraphs (may be stacked sentences).
  if (isClosing) {
    let before;
    do {
      before = out;
      out = out.replace(INLINE_EXPORT_SENTENCE_RE, '').trim();
      out = out.replace(TRAILING_CHAT_OFFER_RE, '').trim();
    } while (out && out !== before);
  }

  if (!out) return '';
  if (CHAT_EXPORT_HINT_RE.test(out)) return '';
  if (isClosing && CHAT_CLOSING_RE.test(out)) return '';
  if (isOpening && CHAT_OPENING_RE.test(out)) return '';

  return capitalizeStart(out);
}

/** Removes decorative chat emojis & broken variation selectors while preserving all scripts, punctuation, arrows, and currency symbols. */
export function stripDecorativeEmojis(text) {
  return String(text ?? '')
    .replace(/[\u200D\uFE0E\uFE0F\u20E3]/g, '')
    .replace(/\p{Extended_Pictographic}/gu, '')
    .replace(/\p{Regional_Indicator}/gu, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\s+([,.;:!?])/g, '$1')
    .trim();
}

// Inline trailing sentence telling the user how to export from chat.
const INLINE_EXPORT_SENTENCE_RE =
  /(?:^|\s+)(?:you can|just|simply|feel free to)?\s*(?:say|type|ask(?:\s+me)?\s+to)\s+["'“‘]?(?:save|export|download|convert|generate|create|make)\s+(?:this|it|the\s+above)(?:\s+as|\s+to|\s+into)?\s+(?:an?\s+)?(?:pdf|word(?:\s+doc(?:ument)?)?|docx|excel|xlsx|powerpoint|pptx|document|file)[^.!?\n]*[.!?]?$/i;

function stripBlockEmojis(block) {
  if (!block || typeof block !== 'object') return block;
  if (typeof block.text === 'string' && block.type !== 'code') {
    return { ...block, text: stripDecorativeEmojis(block.text) };
  }
  if ((block.type === 'bullets' || block.type === 'numbered') && Array.isArray(block.items)) {
    return { ...block, items: block.items.map((item) => stripDecorativeEmojis(item)).filter(Boolean) };
  }
  if (block.type === 'kv' && Array.isArray(block.pairs)) {
    return {
      ...block,
      pairs: block.pairs
        .map(({ key, value }) => ({
          key: stripDecorativeEmojis(key),
          value: stripDecorativeEmojis(value),
        }))
        .filter((p) => p.key || p.value),
    };
  }
  if (block.type === 'table') {
    return {
      ...block,
      ...(block.name ? { name: stripDecorativeEmojis(block.name) } : {}),
      columns: (block.columns || []).map((c) => stripDecorativeEmojis(c)),
      rows: (block.rows || []).map((r) => (Array.isArray(r) ? r.map((c) => stripDecorativeEmojis(c)) : r)),
    };
  }
  return block;
}

const normHeading = (s) =>
  stripDecorativeEmojis(String(s || ''))
    .toLowerCase()
    .replace(/[^a-z0-9\u0900-\u0D7F]+/g, ' ')
    .trim();

/** Drops a leading heading block when it repeats the document title verbatim. */
export function stripDuplicateTitleHeading(blocks, title) {
  if (!Array.isArray(blocks) || !blocks.length || !title) return blocks || [];
  const want = normHeading(title);
  if (!want) return blocks;
  const first = blocks[0];
  if (first?.type === 'heading' && normHeading(first.text) === want) {
    let start = 1;
    while (start < blocks.length && blocks[start]?.type === 'divider') start++;
    return blocks.slice(start);
  }
  return blocks;
}

const TABLE_SEP_RE = /^\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?$/;
const BULLET_RE = /^\s*[-*•–]\s+(.*)$/;
const NUMBERED_RE = /^\s*\d+[.)]\s+(.*)$/;
const HEADING_RE = /^(#{1,6})\s+(.*)$/;
const BOLD_HEADING_RE = /^\*\*([^*\n]{2,90})\*\*:?\s*$/;
const KV_LINE_RE = /^\s*(?:\*\*([A-Za-z0-9][^*\n:]{1,40}?):?\*\*\s*:?|\b([A-Z][A-Za-z0-9 /&()-]{1,35}))\s*:\s+(.{1,240})$/;

function splitTableRow(line) {
  return String(line || '')
    .trim()
    .replace(/^\|/, '')
    .replace(/(?<!\\)\|$/, '')
    .split(/(?<!\\)\|/)
    .map((c) => c.replace(/\\\|/g, '|').trim());
}

/**
 * Split an overly dense wall-of-text paragraph (> 460 chars) into readable
 * 2–3 sentence paragraphs so no generated file ever renders as a wall of text.
 */
export function splitLongParagraph(text, maxChars = 460) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  if (clean.length <= maxChars) return [clean];
  const sentences = clean.split(/(?<=[.!?।])\s+(?=[A-Z0-9"“'(\u0B80-\u0BFF])/);
  if (sentences.length <= 2) return [clean];
  const chunks = [];
  let current = '';
  let count = 0;
  for (const s of sentences) {
    if (current && (current.length + s.length + 1 > maxChars || count >= 3)) {
      chunks.push(current.trim());
      current = s;
      count = 1;
    } else {
      current = current ? `${current} ${s}` : s;
      count++;
    }
  }
  if (current.trim()) chunks.push(current.trim());
  return chunks.length ? chunks : [clean];
}

/**
 * Parse markdown (including mixed headings, single-newline lists, tables,
 * key-value metadata, blockquotes, fenced code, and long prose) into clean,
 * structured document blocks with all reference tags stripped.
 */
export function parseRichBlocks(markdown, { stripChatUi = true, userNames = [] } = {}) {
  const raw = String(markdown || '').replace(/\r\n?/g, '\n');
  const lines = raw.split('\n');
  const blocks = [];

  let para = [];
  let bullets = null;
  let numbered = null;
  let callout = null;
  let kvPairs = null;

  const flushPara = () => {
    if (!para.length) return;
    const joined = para.join(' ').trim();
    para = [];
    if (!joined) return;
    for (const part of splitLongParagraph(joined)) {
      blocks.push({ type: 'paragraph', text: part });
    }
  };

  const flushBullets = () => {
    if (bullets?.length) blocks.push({ type: 'bullets', items: bullets });
    bullets = null;
  };

  const flushNumbered = () => {
    if (numbered?.length) blocks.push({ type: 'numbered', items: numbered });
    numbered = null;
  };

  const flushCallout = () => {
    if (callout?.length) blocks.push({ type: 'callout', text: callout.join(' ').trim() });
    callout = null;
  };

  const flushKv = () => {
    if (!kvPairs?.length) return;
    if (kvPairs.length >= 2) {
      blocks.push({ type: 'kv', pairs: kvPairs });
    } else {
      // A single "Label: Value" line is cleaner as a bold-lead paragraph
      const [{ key, value }] = kvPairs;
      blocks.push({ type: 'paragraph', text: `**${key}:** ${value}` });
    }
    kvPairs = null;
  };

  const flushAll = () => {
    flushPara();
    flushBullets();
    flushNumbered();
    flushCallout();
    flushKv();
  };

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();

    // Fenced code, diagram (mermaid/diagram/flowchart), or chart blocks
    if (/^```/.test(trimmed)) {
      flushAll();
      const fenceLang = trimmed.slice(3).trim().toLowerCase();
      const codeLines = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i].trim())) {
        codeLines.push(lines[i]);
        i++;
      }
      const code = codeLines.join('\n').replace(/\n+$/, '');
      if (code.trim()) {
        if (fenceLang === 'mermaid' || fenceLang === 'flowchart') {
          const diagram = parseMermaidToDiagram(code);
          if (diagram) {
            blocks.push(diagram);
            continue;
          }
        } else if (fenceLang === 'diagram') {
          const diagram = parseDiagramJson(code) || parseMermaidToDiagram(code);
          if (diagram) {
            blocks.push(diagram);
            continue;
          }
        } else if (CHART_FENCE_TAGS.includes(fenceLang) || JSON_FENCE_TAGS.includes(fenceLang)) {
          // Same reading as the chat (frontend/src/chat/chatCharts.js): a ```json block that declares itself a
          // chart, and the layouts local models write, export as the chart the user saw.
          const raw = parseChartJson(code);
          const chart =
            raw && (CHART_FENCE_TAGS.includes(fenceLang) || looksLikeChart(raw)) ? coerceChartSpec(raw) : null;
          if (chart) {
            const { aligned: _aligned, ...spec } = chart;
            blocks.push({ type: 'chart', ...spec });
            continue;
          }
          // Otherwise a code block, as written.
        }
        blocks.push({ type: 'code', text: code });
      }
      continue;
    }

    // Blank line
    if (!trimmed) {
      flushAll();
      continue;
    }

    // Skip chat-only download links / verification lines / pagers when exporting
    if (stripChatUi && CHAT_UI_NOISE_RE.test(trimmed)) {
      flushAll();
      continue;
    }

    // Horizontal rule
    if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) {
      flushAll();
      if (blocks.length && blocks.at(-1).type !== 'divider') blocks.push({ type: 'divider' });
      continue;
    }

    // ATX Markdown heading (# ... ######)
    const heading = trimmed.match(HEADING_RE);
    if (heading) {
      flushAll();
      const text = heading[2].replace(/\*\*/g, '').replace(/:$/, '').trim();
      if (text) blocks.push({ type: 'heading', level: Math.min(3, heading[1].length), text });
      continue;
    }

    // Standalone bold heading line ("**Key Findings**" or "**Summary:**")
    const boldHeading = trimmed.match(BOLD_HEADING_RE);
    if (boldHeading && !boldHeading[1].includes('**')) {
      flushAll();
      const text = boldHeading[1].replace(/:$/, '').trim();
      if (text) blocks.push({ type: 'heading', level: 2, text });
      continue;
    }

    // Markdown table (| a | b | followed by | --- | --- |)
    if (trimmed.includes('|') && i + 1 < lines.length && TABLE_SEP_RE.test(lines[i + 1].trim())) {
      flushAll();
      const columns = splitTableRow(trimmed).map((c) => c.replace(/\*\*|__|`/g, '').trim());
      const rows = [];
      i += 2;
      while (i < lines.length && lines[i].trim().includes('|') && !/^\s*$/.test(lines[i])) {
        const row = splitTableRow(lines[i]).map((c) => c.replace(/\*\*|__|`/g, '').trim());
        rows.push(columns.map((_, idx) => row[idx] ?? ''));
        i++;
      }
      i--;
      if (columns.length && columns.some(Boolean)) {
        blocks.push({ type: 'table', columns, rows });
      }
      continue;
    }

    // Blockquote / Callout (> ...)
    if (/^>\s?/.test(trimmed)) {
      flushPara();
      flushBullets();
      flushNumbered();
      flushKv();
      const q = trimmed.replace(/^>\s?/, '').trim();
      if (q) (callout ||= []).push(q);
      continue;
    }

    // Unordered bullet item
    const bullet = trimmed.match(BULLET_RE);
    if (bullet) {
      flushPara();
      flushNumbered();
      flushCallout();
      flushKv();
      const item = bullet[1].trim();
      if (item) (bullets ||= []).push(item);
      continue;
    }

    // Numbered list item
    const num = trimmed.match(NUMBERED_RE);
    if (num) {
      flushPara();
      flushBullets();
      flushCallout();
      flushKv();
      const item = num[1].trim();
      if (item) (numbered ||= []).push(item);
      continue;
    }

    // Italic standalone note (_..._)
    if (/^_[^_\n]+_$/.test(trimmed)) {
      flushAll();
      blocks.push({ type: 'paragraph', text: trimmed.slice(1, -1).trim(), italic: true });
      continue;
    }

    // Key: Value metadata lines (e.g., "**Department:** Engineering" or "Status: Active")
    const kv = trimmed.match(KV_LINE_RE);
    if (kv && !para.length) {
      const key = (kv[1] || kv[2] || '').trim();
      const value = (kv[3] || '').trim();
      // Avoid treating URLs or long narrative sentences with colons as key-value metadata
      if (key && value && !/^\/\//.test(value) && key.split(/\s+/).length <= 5 && value.length <= 160) {
        flushBullets();
        flushNumbered();
        flushCallout();
        (kvPairs ||= []).push({ key, value });
        continue;
      }
    }

    // Plain prose line
    flushBullets();
    flushNumbered();
    flushCallout();
    flushKv();
    para.push(trimmed);
  }

  flushAll();
  const cleaned = stripReferenceFromBlocks(blocks);
  return stripChatUi ? sanitizeDocumentBlocks(cleaned, { userNames }) : cleaned;
}

/**
 * Removes chat-only greetings, signed-in user names, emojis, conversational openers/sign-offs,
 * and export hints from structured document blocks so generated files read cleanly while
 * normal chat messages retain their friendly conversational style.
 */
export function sanitizeDocumentBlocks(blocks, { userNames = [] } = {}) {
  const list = Array.isArray(blocks) ? blocks : [];
  let cleaned = list
    .map(stripBlockEmojis)
    .filter((b) => {
      if (!b || typeof b !== 'object') return false;
      if ((b.type === 'paragraph' || b.type === 'callout' || b.type === 'heading') && !String(b.text || '').trim())
        return false;
      if ((b.type === 'bullets' || b.type === 'numbered') && !b.items?.length) return false;
      return true;
    });

  // Identify leading prose blocks before the first structural block (heading, table, list, etc.)
  // and trailing prose blocks after the last structural block.
  const firstStructIdx = cleaned.findIndex((b) => b.type !== 'paragraph' && b.type !== 'callout' && b.type !== 'divider');
  const openingEnd = firstStructIdx === -1 ? Math.min(2, cleaned.length) : firstStructIdx;
  const lastStructIdx = cleaned.findLastIndex((b) => b.type !== 'paragraph' && b.type !== 'callout' && b.type !== 'divider');
  const closingStart = lastStructIdx === -1 ? Math.max(0, cleaned.length - 2) : lastStructIdx + 1;

  cleaned = cleaned
    .map((b, idx) => {
      if (!b || (b.type !== 'paragraph' && b.type !== 'callout')) return b;
      const plain = String(b.text || '').replace(/\*\*|__|`/g, '').trim();
      if (!plain || CHAT_EXPORT_HINT_RE.test(plain)) return null;
      const isOpening = idx < openingEnd;
      const isClosing = idx >= closingStart || idx >= cleaned.length - 2;
      const scrubbed = cleanChatProseForDocument(b.text, {
        userNames,
        isOpening,
        isClosing,
      });
      return scrubbed ? { ...b, text: scrubbed } : null;
    })
    .filter(Boolean);

  // Drop leading conversational opener ("Sure! Here is a guide...") when real content follows.
  while (
    cleaned.length > 1 &&
    cleaned[0]?.type === 'paragraph' &&
    CHAT_OPENING_RE.test(cleaned[0].text || '')
  ) {
    cleaned.shift();
  }

  // Drop trailing conversational sign-offs & orphan horizontal rules left at the start/end.
  while (cleaned.length && cleaned[0]?.type === 'divider') cleaned.shift();
  while (cleaned.length) {
    const last = cleaned.at(-1);
    if (last?.type === 'divider') {
      cleaned.pop();
      continue;
    }
    if (
      last?.type === 'paragraph' &&
      cleaned.length > 1 &&
      (CHAT_CLOSING_RE.test(last.text || '') || CHAT_EXPORT_HINT_RE.test(last.text || ''))
    ) {
      cleaned.pop();
      continue;
    }
    break;
  }

  return cleaned;
}

/**
 * Expand an array of structured blocks (e.g. from LLM JSON or report specs) so
 * any paragraph containing embedded markdown/newlines or walls of text becomes
 * properly structured blocks, and all reference markers are stripped.
 */
export function normalizeDocumentBlocks(blocks) {
  const expanded = [];
  for (const b of Array.isArray(blocks) ? blocks : []) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'paragraph' && typeof b.text === 'string' && !b.italic) {
      const text = b.text.trim();
      if (!text) continue;
      if (/\n/.test(text) || /^#{1,6}\s|^\s*[-*•]\s|^\s*\d+[.)]\s/m.test(text) || text.length > 460) {
        expanded.push(...parseRichBlocks(text, { stripChatUi: false }));
      } else {
        expanded.push({ ...b, text: stripInlineRefs(text) });
      }
    } else if (b.type === 'diagram') {
      const clean = normalizeDiagramBlock(b);
      if (clean) expanded.push(clean);
    } else {
      expanded.push(b);
    }
  }
  return stripReferenceFromBlocks(expanded);
}
