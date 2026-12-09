import katex from 'katex';
import { normalizeLatexExpression } from './latexNormalizer.js';

export const KATEX_MACROS = Object.freeze({
  '\\R': '\\mathbb{R}',
  '\\N': '\\mathbb{N}',
  '\\Z': '\\mathbb{Z}',
  '\\Q': '\\mathbb{Q}',
  '\\C': '\\mathbb{C}',
  '\\E': '\\mathbb{E}',
  '\\softmax': '\\operatorname{softmax}',
  '\\argmin': '\\operatorname*{arg\\,min}',
  '\\argmax': '\\operatorname*{arg\\,max}',
  '\\Var': '\\operatorname{Var}',
  '\\Cov': '\\operatorname{Cov}',
});

export const KATEX_OPTIONS = Object.freeze({
  throwOnError: false,
  strict: false,
  // Security: disallow raw HTML, \href javascript:, \htmlClass, \includegraphics, etc.
  trust: false,
  output: 'htmlAndMathml',
  errorColor: 'var(--status-danger)',
  macros: KATEX_MACROS,
});

/**
 * Pure KaTeX string renderer with strict XSS protection (`trust: false`)
 * and graceful fallback when a model produces malformed LaTeX.
 */
export function renderKatexHtml(tex = '', display = false) {
  const normalized = normalizeLatexExpression(tex, { display });
  if (!normalized) return { html: '', normalized: '', hasError: false };
  try {
    const html = katex.renderToString(normalized, {
      ...KATEX_OPTIONS,
      displayMode: Boolean(display),
      macros: { ...KATEX_MACROS },
    });
    const hasError = html.includes('katex-error');
    return { html, normalized, hasError };
  } catch {
    return { html: '', normalized, hasError: true };
  }
}
