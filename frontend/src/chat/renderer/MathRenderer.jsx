import React, { useMemo, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { KATEX_MACROS, KATEX_OPTIONS, renderKatexHtml } from './katexConfig.js';
import { copyText } from '../../utils/clipboard.js';

export { KATEX_MACROS, KATEX_OPTIONS, renderKatexHtml };

/**
 * Subtle streaming placeholder while a display equation's closing `$$` / `\]` / `\end{...}`
 * is still arriving from Ollama — prevents broken partial KaTeX flashes.
 */
export function MathPending({ raw = '' }) {
  const preview = String(raw || '').trim();
  return (
    <div
      className="ch-math-block ch-math-pending"
      role="status"
      aria-label="Formatting mathematical equation"
    >
      <div className="flex items-center justify-center gap-2 text-[11.5px] text-[var(--text-muted)]">
        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--accent-indigo)]" />
        <span className="font-mono truncate max-w-[85%] opacity-75">
          {preview ? preview.slice(0, 120) : 'Formatting equation…'}
        </span>
      </div>
    </div>
  );
}

/**
 * Renders inline or display mathematical formulas using KaTeX with full LaTeX support
 * (fractions, summations, integrals, matrices, aligned equations, roots, Greek symbols).
 * Display equations are centered, horizontally scrollable on narrow viewports, and include
 * a subtle hover-revealed Copy LaTeX action.
 */
function MathRendererInner({ tex = '', display = false }) {
  const [copied, setCopied] = useState(false);

  const rendered = useMemo(() => renderKatexHtml(tex, display), [tex, display]);

  if (!rendered.normalized) return null;

  const handleCopyFormula = async () => {
    const ok = await copyText(rendered.normalized);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    }
  };

  if (display) {
    if (!rendered.html) {
      return (
        <div className="ch-math-block ch-math-fallback" role="math" aria-label={rendered.normalized}>
          <code className="font-mono text-xs text-[var(--text-secondary)]">
            {rendered.normalized}
          </code>
        </div>
      );
    }

    return (
      <div className="ch-math-block group/math" role="math" aria-label={rendered.normalized}>
        <div
          className="ch-math-scroll"
          dangerouslySetInnerHTML={{ __html: rendered.html }}
        />
        <button
          type="button"
          onClick={handleCopyFormula}
          className="ch-math-copy-btn"
          title="Copy LaTeX formula"
          aria-label="Copy LaTeX formula"
        >
          {copied ? (
            <>
              <Check size={11} className="text-[var(--status-success)]" />
              <span className="text-[var(--status-success)]">Copied</span>
            </>
          ) : (
            <>
              <Copy size={11} />
              <span>LaTeX</span>
            </>
          )}
        </button>
      </div>
    );
  }

  if (!rendered.html) {
    return (
      <code className="font-mono text-xs" role="math" aria-label={rendered.normalized}>
        {rendered.normalized}
      </code>
    );
  }

  return (
    <span
      className="ch-math-inline"
      role="math"
      aria-label={rendered.normalized}
      dangerouslySetInnerHTML={{ __html: rendered.html }}
    />
  );
}

const MathRenderer = React.memo(MathRendererInner);
export default MathRenderer;
