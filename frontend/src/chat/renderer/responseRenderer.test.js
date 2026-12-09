import test from 'node:test';
import assert from 'node:assert/strict';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import remarkRehype from 'remark-rehype';
import rehypeKatex from 'rehype-katex';
import { sanitizeThought } from './sanitizeThought.js';
import { tokenizeCode } from './syntaxHighlight.js';
import { parseLatexToAst } from './mathRenderer.js';
import {
  normalizeLatexExpression,
  normalizeMarkdownMath,
  stabilizeStreamingMarkdown,
} from './latexNormalizer.js';
import { renderKatexHtml, KATEX_OPTIONS } from './katexConfig.js';
import {
  parseResponseSegments,
  splitCitationTokens,
  splitInlineTokens,
} from './responseParser.js';
import {
  highlightCodeWithShiki,
  resolveShikiLanguage,
} from './shikiHighlighter.js';

test('sanitizeThought removes closed and streaming private chain-of-thought blocks', () => {
  const closed = sanitizeThought('<think>secret reasoning</think>\n\nFinal answer here.');
  assert.equal(closed.hadThought, true);
  assert.equal(closed.isThinkingInProgress, false);
  assert.equal(closed.text, 'Final answer here.');

  const streaming = sanitizeThought('Intro\n<thinking>still thinking...');
  assert.equal(streaming.hadThought, true);
  assert.equal(streaming.isThinkingInProgress, true);
  assert.equal(streaming.text.trim(), 'Intro');
});

test('tokenizeCode classifies keywords, strings, numbers, comments, and functions safely', () => {
  const tokens = tokenizeCode('const count = 42; // total\nconsole.log("ok")', 'javascript');
  assert.ok(tokens.some((t) => t.type === 'keyword' && t.value === 'const'));
  assert.ok(tokens.some((t) => t.type === 'number' && t.value === '42'));
  assert.ok(tokens.some((t) => t.type === 'comment' && t.value.includes('total')));
  assert.ok(tokens.some((t) => t.type === 'string' && t.value === '"ok"'));
  assert.ok(tokens.some((t) => t.type === 'function' && t.value === 'log'));
});

test('parseLatexToAst backward compatibility handles fractions, roots, and Greek letters', () => {
  const ast = parseLatexToAst('\\frac{\\alpha + \\sqrt{x^2}}{2}');
  assert.equal(ast.tag, 'mfrac');
  assert.equal(ast.children.length, 2);
});

test('KaTeX renders the Transformer Attention equation with fractions, sum, sqrt, and zero errors', () => {
  const raw =
    '$$ \\text{Attention}(i,j) = \\frac{\\text{exp}(Q_i K_j^T / \\sqrt{d_k})}{\\sum_k \\text{exp}(Q_i K_k^T / \\sqrt{d_k})} $$';
  const { segments } = parseResponseSegments(raw);
  assert.equal(segments.length, 1);
  assert.equal(segments[0].type, 'math');

  const rendered = renderKatexHtml(segments[0].tex, true);
  assert.equal(rendered.hasError, false);
  assert.ok(rendered.html.includes('katex-display'), 'should emit display KaTeX markup');
  assert.ok(rendered.html.includes('mfrac'), 'should render fraction structure');
  assert.ok(rendered.html.includes('sqrt'), 'should render square root structure');
  assert.ok(rendered.html.includes('Attention'), 'should preserve Attention label');
  assert.ok(rendered.html.includes('∑') || rendered.html.includes('mop'), 'should render summation symbol');
});

test('KaTeX renders simple inline math, complex integrals, limits, Greek symbols, and macros', () => {
  const inline = renderKatexHtml('E = mc^2', false);
  assert.equal(inline.hasError, false);
  assert.ok(inline.html.includes('katex'));
  assert.ok(!inline.html.includes('katex-display'));

  const integral = renderKatexHtml(
    '\\lim_{n \\to \\infty} \\int_0^\\infty e^{-\\alpha x^2} \\, dx = \\frac{\\sqrt{\\pi}}{2\\sqrt{\\alpha}}, \\quad \\alpha \\in \\R_{>0}',
    true,
  );
  assert.equal(integral.hasError, false);
  assert.ok(integral.html.includes('mfrac'));
  assert.ok(integral.html.includes('sqrt'));
  assert.ok(integral.html.includes('α') || integral.html.includes('alpha'));
});

test('KaTeX renders multi-line aligned equations, equation/eqnarray normalization, and matrices', () => {
  const aligned = renderKatexHtml(
    '\\begin{aligned}\n\\nabla \\cdot \\mathbf{E} &= \\frac{\\rho}{\\varepsilon_0} \\\\\n\\nabla \\times \\mathbf{B} &= \\mu_0 \\mathbf{J} + \\mu_0 \\varepsilon_0 \\frac{\\partial \\mathbf{E}}{\\partial t}\n\\end{aligned}',
    true,
  );
  assert.equal(aligned.hasError, false);
  assert.ok(aligned.html.includes('mfrac'));

  const matrix = renderKatexHtml(
    'A = \\begin{bmatrix} 1 & 2 \\\\ 3 & 4 \\end{bmatrix}, \\quad v = \\begin{pmatrix} x \\\\ y \\end{pmatrix}',
    true,
  );
  assert.equal(matrix.hasError, false);
  assert.ok(matrix.html.includes('mtable') || matrix.html.includes('col-align-c'));

  // Models frequently emit \begin{equation} or \mbox which KaTeX rejects unless normalized
  const normalizedEq = normalizeLatexExpression('\\begin{equation}\n\\mbox{loss} = x^2\n\\end{equation}', {
    display: true,
  });
  assert.ok(!normalizedEq.includes('\\begin{equation}'));
  assert.ok(normalizedEq.includes('\\text{loss}'));
  const eqResult = renderKatexHtml(normalizedEq, true);
  assert.equal(eqResult.hasError, false);
});

test('normalizeMarkdownMath normalizes Qwen/DeepSeek delimiters while protecting currency and code', () => {
  const input = [
    'The scaled energy is \\( E = mc^2 \\) and $ Q_i K_j^T $ in prose.',
    'Pricing starts at $5 and $10 per seat.',
    '',
    '\\[',
    '\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}',
    '\\]',
    '',
    '```python',
    'formula = "$$not_math$$ and \\(also_not_math\\)"',
    '```',
  ].join('\n');

  const out = normalizeMarkdownMath(input);
  assert.ok(out.includes('$E = mc^2$'), 'should convert \\(...\\) to $...$');
  assert.ok(out.includes('$Q_i K_j^T$'), 'should tighten padded math $ Q_i K_j^T $');
  assert.ok(out.includes('\\$5 and \\$10'), 'should escape currency dollars so remark-math does not parse them');
  assert.ok(out.includes('$$\n\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}\n$$'), 'should convert \\[...\\] to $$...$$');
  assert.ok(out.includes('formula = "$$not_math$$ and \\(also_not_math\\)"'), 'should preserve fenced code verbatim');

  // Mixed currency and genuine inline math on the exact same line
  const mixed = normalizeMarkdownMath('Budget is $500 (range $5-$10) while $x^2 + y^2 = r^2$ holds.');
  assert.ok(mixed.includes('\\$500'), 'should escape standalone currency before math on the same line');
  assert.ok(mixed.includes('\\$5-\\$10'), 'should escape currency range');
  assert.ok(mixed.includes('$x^2 + y^2 = r^2$'), 'should keep genuine inline math intact');
});

test('normalizeMarkdownMath preserves blockquote and list indentation for nested display math', () => {
  const md = [
    '1. First step:',
    '   $$E = mc^2$$',
    '2. Second step',
    '',
    '> $$a^2 + b^2 = c^2$$',
  ].join('\n');

  const out = normalizeMarkdownMath(md);
  assert.ok(out.includes('   $$\n   E = mc^2\n   $$'), 'should preserve list continuation indent');
  assert.ok(out.includes('> $$\n> a^2 + b^2 = c^2\n> $$'), 'should preserve blockquote prefix');
});

test('stabilizeStreamingMarkdown prevents broken KaTeX and Mermaid mid-stream and recovers on completion', () => {
  // 1. Unclosed $$ block
  const streamDD = stabilizeStreamingMarkdown('Here is attention:\n\n$$ \\frac{\\text{exp}(Q_i', true);
  assert.equal(streamDD.text, 'Here is attention:');
  assert.ok(streamDD.pendingMath.includes('\\frac'));
  assert.equal(streamDD.pendingDiagram, null);

  // Once closing $$ arrives, pendingMath clears and full math segment parses cleanly
  const complete = parseResponseSegments(
    'Here is attention:\n\n$$ \\frac{\\text{exp}(Q_i K_j^T)}{Z} $$',
    { isStreaming: true },
  );
  assert.ok(!complete.segments.some((s) => s.type === 'math-pending'));
  assert.ok(complete.segments.some((s) => s.type === 'math' && s.tex.includes('\\frac')));

  // 2. Unclosed \[ block
  const streamBracket = stabilizeStreamingMarkdown('Result:\n\\[ \\sum_{k=1}^n', true);
  assert.equal(streamBracket.text, 'Result:');
  assert.ok(streamBracket.pendingMath.includes('\\sum'));

  // 3. Multiple \begin{bmatrix} where the first is closed and the second is still streaming
  const streamMultiEnv = stabilizeStreamingMarkdown(
    '\\begin{bmatrix} 1 & 2 \\end{bmatrix}\n\n\\begin{bmatrix} 3 &',
    true,
  );
  assert.ok(streamMultiEnv.text.includes('\\end{bmatrix}'));
  assert.ok(streamMultiEnv.pendingMath.includes('\\begin{bmatrix} 3 &'));

  // 4. Unclosed inline $ on last line
  const streamInline = stabilizeStreamingMarkdown('Energy satisfies $E = mc', true);
  assert.ok(streamInline.text.includes('\\$E = mc'));
  assert.equal(streamInline.pendingMath, null);

  // 5. Unclosed ```mermaid fence is held as pendingDiagram instead of throwing parse errors
  const streamMermaid = stabilizeStreamingMarkdown('Flow:\n```mermaid\ngraph TD\nA -->', true);
  assert.equal(streamMermaid.text, 'Flow:');
  assert.ok(streamMermaid.pendingDiagram.includes('graph TD'));

  // 6. Unclosed normal code fence is temporarily closed so syntax highlighting renders smoothly
  const streamCode = stabilizeStreamingMarkdown('Code:\n```python\ndef add(a, b):\n  return a + b', true);
  assert.ok(streamCode.text.endsWith('\n```'));
  assert.equal(streamCode.pendingDiagram, null);
});

test('parseResponseSegments extracts callouts, details, math, mermaid, tables, and protects code fences', () => {
  const md = [
    '> [!WARNING]',
    '> Check local disk space first.',
    '',
    '$$E = mc^2$$',
    '',
    '```mermaid',
    'graph LR',
    '  Q[Query] --> A[Attention]',
    '```',
    '',
    '<details><summary>Diagnostics</summary>All services healthy.</details>',
    '',
    '```js',
    'const price = "$$not-math$$";',
    '```',
    '',
    '| Algorithm | Complexity |',
    '| --- | --- |',
    '| FlashAttention | $O(N^2)$ |',
  ].join('\n');

  const { segments } = parseResponseSegments(md);
  assert.ok(segments.some((s) => s.type === 'callout' && s.kind === 'WARNING'));
  assert.ok(segments.some((s) => s.type === 'math' && s.tex === 'E = mc^2'));
  assert.ok(segments.some((s) => s.type === 'diagram' && s.source.includes('Q[Query] --> A[Attention]')));
  assert.ok(segments.some((s) => s.type === 'details' && s.title === 'Diagnostics'));
  const tableSeg = segments.find((s) => s.type === 'table');
  assert.ok(tableSeg && tableSeg.rows.length === 1 && tableSeg.rows[0][1] === '$O(N^2)$');
  const codeText = segments.find((s) => s.type === 'text' && s.text.includes('$$not-math$$'));
  assert.ok(codeText, 'code fence should preserve $$ verbatim without turning into math');
});

test('Shiki highlighter resolves aliases and produces dual-theme React-safe tokens', async () => {
  assert.equal(resolveShikiLanguage('js'), 'javascript');
  assert.equal(resolveShikiLanguage('py'), 'python');
  assert.equal(resolveShikiLanguage('ps1'), 'powershell');
  assert.equal(resolveShikiLanguage('unknown-lang-xyz'), null);

  const lines = await highlightCodeWithShiki('def attn(q, k):\n    return q @ k.T', 'py');
  assert.ok(Array.isArray(lines) && lines.length === 2);
  const defTok = lines[0].find((t) => t.content.trim() === 'def');
  assert.ok(defTok, 'should tokenize Python keyword');
  assert.ok(defTok.color.startsWith('#'), 'should include light theme hex color');
  assert.ok(defTok.darkColor.startsWith('#'), 'should include dark theme hex color');
});

test('KaTeX security blocks javascript: URLs and raw HTML macros (trust: false)', () => {
  assert.equal(KATEX_OPTIONS.trust, false);
  const xss = renderKatexHtml('\\href{javascript:alert(1)}{click me}', false);
  assert.ok(!/<a\b/i.test(xss.html), 'must not render an anchor tag for untrusted \\href');
  assert.ok(!/\bhref\s*=/i.test(xss.html), 'must not emit an href attribute');
  assert.ok(xss.html.includes('var(--status-danger)'), 'KaTeX should neutralize untrusted \\href as error-styled text');
  const htmlCmd = renderKatexHtml('\\htmlData{xss=1}{x}', false);
  assert.ok(!htmlCmd.html.includes('data-xss'), 'must block raw htmlData macro when trust is false');
});

test('splitInlineTokens and splitCitationTokens handle inline math, citations, and currency ranges', () => {
  const tokens = splitInlineTokens('Energy $x^2$ is proven [1] and [link](https://example.com).');
  assert.ok(tokens.some((t) => typeof t === 'object' && t.type === 'inline-math' && t.tex === 'x^2'));
  assert.ok(tokens.some((t) => typeof t === 'object' && t.type === 'citation' && t.index === '1'));
  assert.ok(!tokens.some((t) => typeof t === 'object' && t.index === 'link'));

  const priceTokens = splitInlineTokens('Price is $5-$10 per unit.');
  assert.ok(!priceTokens.some((t) => typeof t === 'object' && t.type === 'inline-math'));

  const citations = splitCitationTokens('See [1] and [2] (not [link](https://x.com)).');
  assert.equal(citations.filter((t) => typeof t === 'object' && t.type === 'citation').length, 2);
});

function collectHastNodes(node, pred, acc = []) {
  if (!node || typeof node !== 'object') return acc;
  if (pred(node)) acc.push(node);
  if (Array.isArray(node.children)) {
    for (const child of node.children) collectHastNodes(child, pred, acc);
  }
  return acc;
}

test('remark-gfm + remark-math + rehype-katex pipeline renders subscripts, lists, blockquotes, and blocks raw HTML XSS', async () => {
  const raw = [
    '# Heading 1',
    '###### Heading 6',
    '',
    'Inline attention uses $Q_i K_j^T / \\sqrt{d_k}$ with **bold** and ~~strike~~.',
    '',
    '1. First item with nested formula:',
    '   $$E = mc^2$$',
    '2. Second item keeps numbering',
    '',
    '> Blockquote equation:',
    '> $$a^2 + b^2 = c^2$$',
    '',
    '- [x] Task complete',
    '- [ ] Task open',
    '',
    '<script>window.__xss = 1</script><img src=x onerror="alert(1)">',
  ].join('\n');

  const normalized = normalizeMarkdownMath(raw);
  const processor = unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(remarkMath, { singleDollarTextMath: true })
    .use(remarkRehype)
    .use(rehypeKatex, KATEX_OPTIONS);

  const mdast = processor.parse(normalized);
  const hast = await processor.run(mdast);

  // 1. Subscripts inside inline math must NOT turn into <em> italic elements
  const emNodes = collectHastNodes(hast, (n) => n.type === 'element' && n.tagName === 'em');
  assert.equal(emNodes.length, 0, 'underscores in $Q_i K_j^T$ must not become <em>');

  // 2. KaTeX spans must be emitted for inline + nested display equations with zero katex-error
  const katexNodes = collectHastNodes(
    hast,
    (n) => n.type === 'element' && Array.isArray(n.properties?.className) && n.properties.className.includes('katex'),
  );
  assert.ok(katexNodes.length >= 3, 'should render inline math + list display math + blockquote display math');
  const katexErrors = collectHastNodes(
    hast,
    (n) =>
      n.type === 'element' &&
      Array.isArray(n.properties?.className) &&
      n.properties.className.includes('katex-error'),
  );
  assert.equal(katexErrors.length, 0, 'valid equations must render without katex-error');

  // 3. Ordered list must remain intact with 2 <li> items
  const olNodes = collectHastNodes(hast, (n) => n.type === 'element' && n.tagName === 'ol');
  assert.equal(olNodes.length, 1);
  const olItems = olNodes[0].children.filter((c) => c.type === 'element' && c.tagName === 'li');
  assert.equal(olItems.length, 2, 'nested display math must not break ordered list continuity');

  // 4. H1, H6, blockquote, del, and task checkboxes must all exist
  assert.equal(collectHastNodes(hast, (n) => n.tagName === 'h1').length, 1);
  assert.equal(collectHastNodes(hast, (n) => n.tagName === 'h6').length, 1);
  assert.equal(collectHastNodes(hast, (n) => n.tagName === 'blockquote').length, 1);
  assert.equal(collectHastNodes(hast, (n) => n.tagName === 'del').length, 1);
  assert.equal(collectHastNodes(hast, (n) => n.tagName === 'input').length, 2);

  // 5. Security: without rehype-raw, raw <script> and <img> HTML tags are NEVER created in HAST
  assert.equal(collectHastNodes(hast, (n) => n.tagName === 'script').length, 0, 'must never emit <script> element');
  assert.equal(collectHastNodes(hast, (n) => n.tagName === 'img').length, 0, 'must never emit raw <img> XSS element');
});
