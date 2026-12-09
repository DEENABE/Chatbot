/**
 * LaTeX normalization and streaming-safe Markdown stabilization for local LLMs
 * (Qwen 3 / 3.5, Gemma 4, DeepSeek R1, Phi-4, etc.).
 *
 * Pure JS (zero DOM dependencies) so it can be unit-tested in Node and shared
 * across both top-level segment parsing and MarkdownRenderer.
 */

const CODE_FENCE_CLOSED_OR_OPEN_RE = /(^|\n)([ \t]*)(`{3,}|~{3,})([^\n]*)\n([\s\S]*?)(?:\n\2\3[ \t]*(?=\n|$)|$)/g;
const INLINE_CODE_RE = /(`+)([^`\n]+?)\1/g;

// Standalone LaTeX math environments that models sometimes emit without $$...$$ wrappers.
const STANDALONE_MATH_ENV_NAMES =
  'equation\\*?|align\\*?|aligned|gather\\*?|gathered|multline\\*?|eqnarray\\*?|bmatrix|pmatrix|vmatrix|Vmatrix|matrix|cases|split';

const STANDALONE_ENV_RE = new RegExp(
  `\\\\begin\\{(${STANDALONE_MATH_ENV_NAMES})\\}[\\s\\S]*?\\\\end\\{\\1\\}`,
  'g',
);

const ENV_TAG_RE = new RegExp(
  `\\\\(begin|end)\\{(${STANDALONE_MATH_ENV_NAMES})\\}`,
  'g',
);

/**
 * Normalizes a LaTeX expression for KaTeX compatibility without changing mathematical meaning.
 * Handles common model quirks (e.g. `\begin{equation}` inside display math, `\mbox`, `\text{exp}`).
 */
export function normalizeLatexExpression(raw = '', { display = false } = {}) {
  let tex = String(raw ?? '').trim();
  if (!tex) return '';

  // Strip redundant outer delimiters if nested accidentally (e.g. $$ \[ ... \] $$)
  if (display) {
    if (tex.startsWith('\\[') && tex.endsWith('\\]')) {
      tex = tex.slice(2, -2).trim();
    } else if (tex.startsWith('$$') && tex.endsWith('$$') && tex.length > 4) {
      tex = tex.slice(2, -2).trim();
    }
  }

  // KaTeX does not support \begin{equation} / \begin{equation*} inside math mode.
  tex = tex.replace(
    /\\begin\{equation\*?\}([\s\S]*?)\\end\{equation\*?\}/g,
    (_, inner) => {
      const body = inner.trim();
      return /\\\\/.test(body) ? `\\begin{aligned}\n${body}\n\\end{aligned}` : body;
    },
  );

  // KaTeX supports gathered / aligned rather than multline / eqnarray.
  tex = tex
    .replace(/\\begin\{multline\*?\}/g, '\\begin{gathered}')
    .replace(/\\end\{multline\*?\}/g, '\\end{gathered}')
    .replace(/\\begin\{eqnarray\*?\}/g, '\\begin{aligned}')
    .replace(/\\end\{eqnarray\*?\}/g, '\\end{aligned}')
    .replace(/\\mbox\{/g, '\\text{');

  // Fix common model typo: \align or \aligned inside display math without proper newlines
  return tex.trim();
}

/**
 * Heuristic check for whether a space-padded `$ ... $` span is genuine math
 * rather than prose between two currency amounts (e.g. "$5 and $10").
 */
export function looksLikeMathExpression(inner) {
  const trimmed = String(inner || '').trim();
  if (!trimmed || trimmed.length > 300) return false;

  // Reject obvious currency-to-prose spans like "5 and ", "10.50 to ", "500 (range ...", "500 because ..."
  if (/^\d[\d,]*(?:\.\d+)?\s+\(?[a-z]{2,}\b/i.test(trimmed)) {
    return false;
  }

  // Definite LaTeX / mathematical syntax
  if (
    /\\[a-zA-Z]+/.test(trimmed) ||
    /[_^]/.test(trimmed) ||
    /[=<>≤≥≠≈≡±×÷∑∏∫√∞α-ωΑ-Ω]/.test(trimmed) ||
    /[+\-*/]\s*[a-zA-Z0-9(\\]/.test(trimmed)
  ) {
    return true;
  }

  // Short variable / function notation like "x", "f(x)", "Q_i", "O(n log n)"
  if (/^[a-zA-Z](?:[0-9]|(?:\([a-zA-Z0-9,\s]+\)))?$/.test(trimmed)) {
    return true;
  }

  return false;
}

/**
 * Protects fenced code blocks and inline code spans while transforming markdown prose.
 */
export function maskCodeRegions(text, transform) {
  const placeholders = [];
  const stash = (value) => {
    const idx = placeholders.length;
    placeholders.push(value);
    return `@@CH_CODE_${idx}@@`;
  };

  let masked = String(text ?? '').replace(CODE_FENCE_CLOSED_OR_OPEN_RE, (full, lead) => {
    const body = lead ? full.slice(lead.length) : full;
    return `${lead}${stash(body)}`;
  });

  masked = masked.replace(INLINE_CODE_RE, (full) => stash(full));

  const restored = (str) =>
    String(str ?? '').replace(/@@CH_CODE_(\d+)@@/g, (_, idx) => placeholders[Number(idx)] ?? '');

  return transform(masked, restored);
}

/**
 * Escapes standalone currency `$` amounts (e.g. `$5`, `$10.50`, `$1,200`) when paired
 * with another `$` on the same line that would otherwise trick `remark-math` into parsing
 * prose between two prices as inline math.
 */
function protectCurrencyDollars(line) {
  // Fast exit when fewer than 2 unescaped dollar signs exist on this line
  const dollarMatches = line.match(/(?<!\\)\$/g);
  if (!dollarMatches || dollarMatches.length < 2) return line;
  // Never alter display $$ lines
  if (line.includes('$$')) return line;

  // Replace currency tokens like "$5 ", "$10.50,", "$1,000/mo", "$20M", "$5-$10" when followed by
  // space/punctuation/price-range/end (not math operators like "$5 + 3 = 8$" or "$5x$").
  return line.replace(
    /(?<!\\)\$(\d[\d,]*(?:\.\d+)?(?:\s*(?:k|m|b|bn|mn|million|billion|thousand|usd|cad|aud|eur))?)(?=\s*[-–—]\s*\$\d|\s+(?:and|or|to|for|per|each|off|more|less|in|on|at|of|the|a|an|is|was|are|with|from|month|year|day|hour|user|seat|credit|only|total|flat|plus|tax|budget|cost|price|fee)\b|[.,;:!?)/]|$)/gi,
    (_, amount) => `\\$${amount}`,
  );
}

/**
 * Scans inline single-dollar math spans left-to-right so adjacent spans on the same line
 * (e.g. `$E = mc^2$ and $ Q_i K_j^T $`) never cross-pair on closing/opening delimiters.
 */
function normalizeInlineDollarsOnLine(line) {
  if (!line.includes('$')) return line;
  const src = protectCurrencyDollars(line);
  let out = '';
  let i = 0;

  while (i < src.length) {
    // Preserve escaped characters (including \$)
    if (src[i] === '\\' && i + 1 < src.length) {
      out += src[i] + src[i + 1];
      i += 2;
      continue;
    }

    if (src[i] !== '$') {
      out += src[i];
      i += 1;
      continue;
    }

    // Preserve $$ verbatim
    if (src[i + 1] === '$') {
      out += '$$';
      i += 2;
      continue;
    }

    // Find next unescaped single $ on this line
    let j = i + 1;
    let foundClose = -1;
    while (j < src.length) {
      if (src[j] === '\\' && j + 1 < src.length) {
        j += 2;
        continue;
      }
      if (src[j] === '$') {
        if (src[j + 1] === '$') {
          j += 2;
          continue;
        }
        foundClose = j;
        break;
      }
      j += 1;
    }

    if (foundClose === -1) {
      out += src.slice(i);
      break;
    }

    const inner = src.slice(i + 1, foundClose);
    const trimmed = inner.trim();

    if (!trimmed) {
      out += src.slice(i, foundClose + 1);
      i = foundClose + 1;
      continue;
    }

    // Already tight `$...$`: keep intact and advance past closing `$`
    if (inner === trimmed) {
      out += `$${normalizeLatexExpression(trimmed, { display: false })}$`;
      i = foundClose + 1;
      continue;
    }

    // Padded `$ ... $`: tighten only when the interior genuinely looks like math
    if (looksLikeMathExpression(trimmed)) {
      out += `$${normalizeLatexExpression(trimmed, { display: false })}$`;
      i = foundClose + 1;
      continue;
    }

    // Not math (likely a stray currency `$500 ...` before a later real `$math$`):
    // escape the currency `$` if followed by digits and continue scanning from i + 1
    if (/^\d[\d,.]*(?:\s|$)/.test(inner)) {
      out += '\\$';
    } else {
      out += '$';
    }
    i += 1;
  }

  return out;
}

/**
 * Converts common local LLM math delimiters (`\[...\]`, `\(...\)`, standalone LaTeX
 * environments, single-line `$$...$$`, space-padded `$ ... $`) into canonical
 * `remark-math` syntax while preserving fenced/inline code and currency amounts.
 */
export function normalizeMarkdownMath(markdown = '') {
  const input = String(markdown ?? '');
  if (!input) return '';

  return maskCodeRegions(input, (masked, restore) => {
    // 1. Protect already-delimited $$...$$ blocks temporarily so step 3 never double-wraps environments inside them.
    // Preserve blockquote (`> `) or list indentation prefixes so nested display math never breaks surrounding Markdown.
    const displayStash = [];
    const stashDisplay = (inner, prefix = '') => {
      const normalized = normalizeLatexExpression(inner, { display: true });
      if (!normalized) return '';
      const id = displayStash.length;
      displayStash.push({ tex: normalized, prefix });
      return `@@CH_DISP_MATH_${id}@@`;
    };

    // Strip leading blockquote markers (`> `) inside a captured blockquoted math region before normalizing.
    const stripQuoteLines = (inner, prefix) => {
      if (!prefix.includes('>')) return inner;
      return String(inner || '')
        .split('\n')
        .map((l) => l.replace(/^[ \t]*>[ \t]?/, ''))
        .join('\n');
    };

    // Match $$...$$ (single-line or multi-line), optionally preceded on its line by blockquote/list indentation
    let out = masked.replace(
      /(^|\n)([ \t]*>[ \t]?|[ \t]{2,})?\$\$([\s\S]+?)\$\$/g,
      (_, lead, prefix = '', inner) => {
        const cleanInner = stripQuoteLines(inner, prefix);
        return `${lead}${stashDisplay(cleanInner, prefix)}`;
      },
    );
    // Catch inline-positioned $$...$$ not at start of line
    out = out.replace(/\$\$([\s\S]+?)\$\$/g, (_, inner) => stashDisplay(inner, ''));

    // 2. Convert \[ ... \] display math blocks (common in Qwen 3, Qwen 3.5, DeepSeek R1)
    out = out.replace(
      /(^|\n)([ \t]*>[ \t]?|[ \t]{2,})?\\\[([\s\S]+?)\\\]/g,
      (_, lead, prefix = '', inner) => {
        const cleanInner = stripQuoteLines(inner, prefix);
        return `${lead}${stashDisplay(cleanInner, prefix)}`;
      },
    );
    out = out.replace(/\\\[([\s\S]+?)\\\]/g, (_, inner) => stashDisplay(inner, ''));

    // 3. Wrap bare top-level LaTeX environments (\begin{aligned}...\end{aligned}, \begin{bmatrix}..., etc.)
    out = out.replace(STANDALONE_ENV_RE, (full) => stashDisplay(full, ''));

    // 4. Convert \( ... \) inline math to canonical $...$
    out = out.replace(/\\\(([\s\S]+?)\\\)/g, (full, inner) => {
      const trimmed = String(inner || '').trim();
      if (!trimmed) return full;
      // If a model put a multi-line equation inside \( ... \), promote to display math
      if (trimmed.includes('\n')) return stashDisplay(trimmed, '');
      return `$${normalizeLatexExpression(trimmed, { display: false })}$`;
    });

    // 5. Line-level inline math & currency hygiene (left-to-right pair scan)
    out = out
      .split('\n')
      .map((line) => normalizeInlineDollarsOnLine(line))
      .join('\n');

    // 6. Restore display math blocks on clean paragraph boundaries for remark-math
    out = out.replace(/\n*@@CH_DISP_MATH_(\d+)@@\n*/g, (_, idx) => {
      const entry = displayStash[Number(idx)];
      if (!entry) return '';
      const { tex, prefix } = entry;
      if (prefix) {
        const prefixedBody = tex
          .split('\n')
          .map((l) => `${prefix}${l}`)
          .join('\n');
        return `\n${prefix}$$\n${prefixedBody}\n${prefix}$$\n`;
      }
      return `\n\n$$\n${tex}\n$$\n\n`;
    });

    // Clean up excessive blank lines introduced around block math
    out = out.replace(/^\n+/, '').replace(/\n{3,}/g, '\n\n');

    return restore(out);
  });
}

/**
 * Inspects a streaming markdown tail and safely stabilizes incomplete delimiters
 * so live Ollama streaming never renders broken partial KaTeX equations or
 * flickering Mermaid syntax errors.
 *
 * Returns:
 *   - `text`: stabilized markdown safe to parse & render now
 *   - `pendingMath`: raw partial display LaTeX (if a display equation is currently mid-stream)
 *   - `pendingDiagram`: raw partial Mermaid source (if a ```mermaid fence is mid-stream)
 */
export function stabilizeStreamingMarkdown(raw = '', isStreaming = false) {
  const input = String(raw ?? '');
  if (!isStreaming || !input) {
    return { text: input, pendingMath: null, pendingDiagram: null };
  }

  // Check for an unclosed fenced code block at the end of the stream.
  const lines = input.split('\n');
  let openFence = null; // { markerChar, markerLen, lang, startLine }
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!openFence) {
      const openMatch = /^[ \t]*(`{3,}|~{3,})([^\n]*)$/.exec(line);
      if (openMatch) {
        const marker = openMatch[1];
        const info = openMatch[2].trim();
        const lang = info.split(/\s+/)[0]?.toLowerCase() || '';
        openFence = {
          markerChar: marker[0],
          markerLen: marker.length,
          lang,
          startLine: i,
        };
      }
    } else {
      const closeRe = new RegExp(`^[ \\t]*${openFence.markerChar}{${openFence.markerLen},}[ \\t]*$`);
      if (closeRe.test(line)) {
        openFence = null;
      }
    }
  }

  if (openFence) {
    // An unclosed ```mermaid fence would cause Mermaid to error on every token — hold as pending diagram.
    if (openFence.lang === 'mermaid') {
      const before = lines.slice(0, openFence.startLine).join('\n');
      const partialSource = lines.slice(openFence.startLine + 1).join('\n');
      return {
        text: before,
        pendingMath: null,
        pendingDiagram: partialSource,
      };
    }
    // Other code fences (js, py, etc.) render cleanly while streaming once temporarily closed.
    return {
      text: `${input}\n${openFence.markerChar.repeat(openFence.markerLen)}`,
      pendingMath: null,
      pendingDiagram: null,
    };
  }

  // Outside code fences: detect unclosed display math (`$$`, `\[`, or `\begin{...}`)
  let pendingMath = null;
  const stabilized = maskCodeRegions(input, (masked, restore) => {
    let working = masked;

    // 1. Check unclosed `\[` (last `\[` after last `\]`)
    const lastOpenBracket = working.lastIndexOf('\\[');
    const lastCloseBracket = working.lastIndexOf('\\]');
    if (lastOpenBracket !== -1 && lastOpenBracket > lastCloseBracket) {
      pendingMath = restore(working.slice(lastOpenBracket + 2)).trim();
      working = working.slice(0, lastOpenBracket).trimEnd();
      return restore(working);
    }

    // 2. Check odd number of `$$` display delimiters
    const ddIndices = [];
    const ddRe = /(?<!\\)\$\$/g;
    let m;
    while ((m = ddRe.exec(working)) !== null) {
      ddIndices.push(m.index);
    }
    if (ddIndices.length % 2 === 1) {
      const lastOpen = ddIndices[ddIndices.length - 1];
      pendingMath = restore(working.slice(lastOpen + 2)).trim();
      working = working.slice(0, lastOpen).trimEnd();
      return restore(working);
    }

    // 3. Check unclosed standalone `\begin{env}` anywhere in the stream (handles multiple or nested envs)
    const envStack = [];
    ENV_TAG_RE.lastIndex = 0;
    let envTok;
    while ((envTok = ENV_TAG_RE.exec(working)) !== null) {
      const kind = envTok[1];
      const envName = envTok[2];
      if (kind === 'begin') {
        envStack.push({ envName, index: envTok.index });
      } else {
        for (let k = envStack.length - 1; k >= 0; k -= 1) {
          if (envStack[k].envName === envName) {
            envStack.splice(k, 1);
            break;
          }
        }
      }
    }
    if (envStack.length > 0) {
      const earliestOpen = envStack[0].index;
      pendingMath = restore(working.slice(earliestOpen)).trim();
      working = working.slice(0, earliestOpen).trimEnd();
      return restore(working);
    }

    // 4. Check unclosed inline `\(` on the active tail
    const lastOpenParen = working.lastIndexOf('\\(');
    const lastCloseParen = working.lastIndexOf('\\)');
    if (lastOpenParen !== -1 && lastOpenParen > lastCloseParen) {
      // Escape the unfinished `\\(` so it doesn't corrupt surrounding text until `\\)` arrives
      const tail = working.slice(lastOpenParen + 2);
      working = `${working.slice(0, lastOpenParen)}${tail}`;
      return restore(working);
    }

    // 5. Check odd single `$` on the final line (incomplete inline math like "where $E = mc")
    const nlIdx = working.lastIndexOf('\n');
    const tailStart = nlIdx === -1 ? 0 : nlIdx + 1;
    const lastLine = working.slice(tailStart);
    const singleDollars = [];
    const singleRe = /(?<!\\)(?<!\$)\$(?!\$)/g;
    while ((m = singleRe.exec(lastLine)) !== null) {
      singleDollars.push(m.index);
    }
    if (singleDollars.length % 2 === 1) {
      const openPos = singleDollars[singleDollars.length - 1];
      const afterDollar = lastLine.slice(openPos + 1);
      // Only guard if it looks like an unfinished formula (not a plain price like "$10")
      if (afterDollar && !/^\d[\d,.]*(?:\s|$)/.test(afterDollar)) {
        const escapedLine = `${lastLine.slice(0, openPos)}\\$${afterDollar}`;
        working = `${working.slice(0, tailStart)}${escapedLine}`;
      }
    }

    return restore(working);
  });

  return {
    text: stabilized,
    pendingMath,
    pendingDiagram: null,
  };
}
