import { hideReferences } from '../../../../backend/src/docintel/references.js';
import { splitChartBlocks } from '../chatCharts.js';
import { splitMarkdownTables } from '../markdownTables.js';
import { sanitizeThought } from './sanitizeThought.js';
import {
  normalizeLatexExpression,
  stabilizeStreamingMarkdown,
} from './latexNormalizer.js';

const CODE_FENCE_RE = /(^|\n)([ \t]*)(`{3,}|~{3,})([^\n]*)\n([\s\S]*?)(?:\n\2\3[ \t]*(?=\n|$)|$)/g;
const MERMAID_FENCE_RE = /(^|\n)[ \t]*(?:`{3,}|~{3,})[ \t]*mermaid[ \t]*\n([\s\S]*?)\n[ \t]*(?:`{3,}|~{3,})[ \t]*(?=\n|$)/gi;

const TOP_LEVEL_MATH_ENV_RE =
  /\\begin\{(equation\*?|align\*?|aligned|gather\*?|gathered|multline\*?|eqnarray\*?|bmatrix|pmatrix|vmatrix|Vmatrix|matrix|cases|split)\}[\s\S]*?\\end\{\1\}/g;

/**
 * Protects fenced code blocks during custom block splitting so `$`, `$$`,
 * `<details>`, `> [!NOTE]`, and table pipes inside code blocks are never altered.
 */
function withProtectedCodeFences(text, transform) {
  const fences = [];
  const masked = String(text || '').replace(CODE_FENCE_RE, (full, prefix) => {
    const body = prefix ? full.slice(prefix.length) : full;
    const id = fences.length;
    fences.push(body);
    return `${prefix}@@CH_FENCE_${id}@@`;
  });

  const restore = (str) =>
    String(str || '').replace(/@@CH_FENCE_(\d+)@@/g, (_, idx) => fences[Number(idx)] ?? '');

  return transform(masked, restore);
}

/**
 * Splits complete ```mermaid fenced blocks into independently memoizable `diagram` segments
 * so completed diagrams never flicker or re-render while subsequent prose streams.
 */
function splitMermaidBlocks(text) {
  const out = [];
  let last = 0;
  let match;
  MERMAID_FENCE_RE.lastIndex = 0;
  while ((match = MERMAID_FENCE_RE.exec(text)) !== null) {
    const prefixLen = match[1] ? match[1].length : 0;
    const blockStart = match.index + prefixLen;
    if (blockStart > last) {
      out.push({ type: 'text', text: text.slice(last, blockStart) });
    }
    const source = (match[2] || '').trim();
    if (source) {
      out.push({ type: 'diagram', source });
    }
    last = match.index + match[0].length;
  }
  if (last < text.length) {
    out.push({ type: 'text', text: text.slice(last) });
  }
  return out.length ? out : [{ type: 'text', text }];
}

function splitDetailsBlocks(text) {
  const out = [];
  const re = /<details(?:\s+open)?>\s*<summary>([\s\S]*?)<\/summary>([\s\S]*?)<\/details>/gi;
  let last = 0;
  let match;
  while ((match = re.exec(text)) !== null) {
    if (match.index > last) {
      out.push({ type: 'text', text: text.slice(last, match.index) });
    }
    out.push({
      type: 'details',
      title: match[1].trim() || 'Details',
      body: match[2].trim(),
      defaultOpen: /^<details\s+open/i.test(match[0]),
    });
    last = match.index + match[0].length;
  }
  if (last < text.length) out.push({ type: 'text', text: text.slice(last) });
  return out.length ? out : [{ type: 'text', text }];
}

/**
 * Returns true if the match sits inside an indented list continuation or blockquote line,
 * in which case leaving it to MarkdownRenderer preserves list numbering & blockquote nesting.
 */
function isNestedBlockMath(text, index) {
  const lineStart = text.lastIndexOf('\n', index - 1) + 1;
  const linePrefix = text.slice(lineStart, index);
  if (/^\s*>/.test(linePrefix)) return true;
  if (/^[ \t]{2,}/.test(linePrefix)) return true;
  if (/^\s*(?:[-*+]|\d+[.)])\s+/.test(linePrefix)) return true;
  return false;
}

function splitDisplayMath(text) {
  const out = [];
  const re = new RegExp(
    `\\$\\$([\\s\\S]+?)\\$\\$|\\\\\\[([\\s\\S]+?)\\\\\\]|(${TOP_LEVEL_MATH_ENV_RE.source})`,
    'g',
  );
  let last = 0;
  let match;
  while ((match = re.exec(text)) !== null) {
    if (isNestedBlockMath(text, match.index)) {
      continue;
    }
    if (match.index > last) {
      out.push({ type: 'text', text: text.slice(last, match.index) });
    }
    const rawTex = match[1] ?? match[2] ?? match[3] ?? '';
    const tex = normalizeLatexExpression(rawTex, { display: true });
    if (tex) out.push({ type: 'math', tex });
    last = match.index + match[0].length;
  }
  if (last < text.length) out.push({ type: 'text', text: text.slice(last) });
  return out.length ? out : [{ type: 'text', text }];
}

function splitCalloutBlocks(text) {
  const lines = String(text || '').split('\n');
  const out = [];
  let buf = [];
  let i = 0;

  const flushText = () => {
    if (buf.length) {
      out.push({ type: 'text', text: buf.join('\n') });
      buf = [];
    }
  };

  while (i < lines.length) {
    const startMatch = /^>\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION|INFO)\]\s*(.*)$/i.exec(
      lines[i],
    );
    if (!startMatch) {
      buf.push(lines[i]);
      i += 1;
      continue;
    }

    flushText();
    const kind = startMatch[1].toUpperCase();
    const customTitle = startMatch[2]?.trim() || '';
    const bodyLines = [];
    i += 1;
    while (i < lines.length && /^>/.test(lines[i])) {
      bodyLines.push(lines[i].replace(/^>\s?/, ''));
      i += 1;
    }
    out.push({
      type: 'callout',
      kind,
      title: customTitle || undefined,
      body: bodyLines.join('\n').trim(),
    });
  }

  flushText();
  return out.length ? out : [{ type: 'text', text }];
}

/**
 * Splits prose into inline text, inline math ($...$ / \(...\)), and citation pills ([1]).
 * Preserved for direct consumers & inline table cells; main Markdown prose parses math
 * natively at the AST level via remark-math + rehype-katex.
 */
export function splitInlineTokens(text) {
  if (typeof text !== 'string' || !text) return [text];
  const re = /(\$(?!\s)([^$\n]+?)(?<!\s)\$|\\\((.+?)\\\)|\[(\d{1,3})\](?!\())/g;
  const parts = [];
  let last = 0;
  let match;
  while ((match = re.exec(text)) !== null) {
    if (match.index > last) parts.push(text.slice(last, match.index));
    if (match[4]) {
      parts.push({ type: 'citation', index: match[4] });
    } else {
      const isDollar = match[2] !== undefined;
      const tex = (match[2] ?? match[3] ?? '').trim();
      // Guard against currency ranges like "$5-$10" or "$5–$10"
      const looksLikeCurrencyRange =
        isDollar && /^\d[\d,.]*(?:\s*[-–—]\s*|\s+(?:and|or|to|per)\b)/i.test(tex);
      if (tex && !looksLikeCurrencyRange) {
        parts.push({ type: 'inline-math', tex });
      } else {
        parts.push(match[0]);
      }
    }
    last = match.index + match[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

/**
 * Splits prose ONLY for numeric citation badges (`[1]`, `[2]`) without touching math
 * (which is already parsed by remark-math + rehype-katex).
 */
export function splitCitationTokens(text) {
  if (typeof text !== 'string' || !text) return [text];
  const re = /\[(\d{1,3})\](?!\()/g;
  const parts = [];
  let last = 0;
  let match;
  while ((match = re.exec(text)) !== null) {
    if (match.index > last) parts.push(text.slice(last, match.index));
    parts.push({ type: 'citation', index: match[1] });
    last = match.index + match[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts.length ? parts : [text];
}

/**
 * Master parser turning raw assistant markdown into memoizable typed segments.
 * When `isStreaming` is true, incomplete LaTeX and Mermaid blocks at the active tail
 * are safely held as pending segments so rendering never breaks mid-token.
 */
export function parseResponseSegments(rawContent = '', { isStreaming = false } = {}) {
  const withoutRefs = hideReferences(rawContent || '');
  const { text: cleanText, hadThought, isThinkingInProgress } = sanitizeThought(withoutRefs);

  if (!cleanText.trim()) {
    return {
      segments: [],
      hadThought,
      isThinkingInProgress,
    };
  }

  const { text: stabilized, pendingMath, pendingDiagram } = stabilizeStreamingMarkdown(
    cleanText,
    isStreaming,
  );

  const segments = stabilized.trim()
    ? splitChartBlocks(stabilized).flatMap((part) => {
        if (part.type !== 'text') return [part];

        return splitMermaidBlocks(part.text).flatMap((mermaidPart) => {
          if (mermaidPart.type !== 'text') return [mermaidPart];

          return withProtectedCodeFences(mermaidPart.text, (masked, restore) => {
            const afterDetails = splitDetailsBlocks(masked);
            const afterMath = afterDetails.flatMap((seg) =>
              seg.type === 'text'
                ? splitDisplayMath(seg.text)
                : [{ ...seg, body: restore(seg.body) }],
            );
            const afterCallouts = afterMath.flatMap((seg) =>
              seg.type === 'text' ? splitCalloutBlocks(seg.text) : [seg],
            );
            return afterCallouts.flatMap((seg) => {
              if (seg.type === 'callout') {
                return [{ ...seg, body: restore(seg.body) }];
              }
              if (seg.type !== 'text') return [seg];
              return splitMarkdownTables(restore(seg.text));
            });
          });
        });
      })
    : [];

  if (pendingMath !== null) {
    segments.push({ type: 'math-pending', raw: pendingMath });
  }
  if (pendingDiagram !== null) {
    segments.push({ type: 'diagram-pending', raw: pendingDiagram });
  }

  return {
    segments,
    hadThought,
    isThinkingInProgress,
  };
}
