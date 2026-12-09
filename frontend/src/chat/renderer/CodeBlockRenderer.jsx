import React, { useEffect, useMemo, useState } from 'react';
import { Check, ChevronDown, ChevronRight, Copy, Terminal, WrapText } from 'lucide-react';
import { tokenizeCode } from './syntaxHighlight.js';
import {
  getCachedShikiLines,
  highlightCodeWithShiki,
  resolveShikiLanguage,
} from './shikiHighlighter.js';
import DiagramRenderer from './DiagramRenderer.jsx';
import { copyText } from '../../utils/clipboard.js';

const TOKEN_CLASS = {
  keyword: 'ch-tok-keyword',
  string: 'ch-tok-string',
  number: 'ch-tok-number',
  comment: 'ch-tok-comment',
  function: 'ch-tok-function',
  type: 'ch-tok-type',
  operator: 'ch-tok-operator',
  property: 'ch-tok-property',
  punctuation: 'ch-tok-punctuation',
  added: 'ch-tok-added',
  removed: 'ch-tok-removed',
  plain: 'ch-tok-plain',
};

const COLLAPSE_LINE_THRESHOLD = 38;

/**
 * Syntax-highlighted code block renderer powered by Shiki (JS engine, dual dark/light themes)
 * with instant synchronous fallback tokenization so streaming and initial paint never flicker.
 * Automatically routes `mermaid` fenced code blocks to `DiagramRenderer`.
 */
export default function CodeBlockRenderer({
  inline,
  isFencedBlock = false,
  className,
  children,
  node: _node,
  ...props
}) {
  const [copied, setCopied] = useState(false);
  const [wrapped, setWrapped] = useState(false);
  const [collapsed, setCollapsed] = useState(false);

  const match = /language-([\w#+.-]+)/i.exec(className || '');
  const rawCode = String(children ?? '').replace(/\n$/, '');
  const isBlock = Boolean(isFencedBlock) || (!inline && (Boolean(match) || rawCode.includes('\n')));
  const language = match?.[1] || 'code';
  const isMermaid = isBlock && language.toLowerCase() === 'mermaid';

  const shikiLang = useMemo(
    () => (isBlock && !isMermaid ? resolveShikiLanguage(language) : null),
    [isBlock, isMermaid, language],
  );

  const [shikiLines, setShikiLines] = useState(() =>
    shikiLang ? getCachedShikiLines(rawCode, language) : null,
  );

  useEffect(() => {
    if (!shikiLang || !rawCode) {
      setShikiLines(null);
      return undefined;
    }

    const cached = getCachedShikiLines(rawCode, language);
    if (cached) {
      setShikiLines(cached);
      return undefined;
    }

    let cancelled = false;
    // Slight debounce keeps live streaming smooth while highlighting completed blocks immediately.
    const timer = setTimeout(() => {
      highlightCodeWithShiki(rawCode, language).then((lines) => {
        if (!cancelled && lines) {
          setShikiLines(lines);
        }
      });
    }, 60);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [rawCode, language, shikiLang]);

  const linesCount = useMemo(
    () => (isBlock && !isMermaid ? rawCode.split('\n').length : 0),
    [isBlock, isMermaid, rawCode],
  );

  const fallbackTokens = useMemo(
    () => (isBlock && !isMermaid && !shikiLines ? tokenizeCode(rawCode, language) : []),
    [isBlock, isMermaid, shikiLines, rawCode, language],
  );

  if (isMermaid) {
    return <DiagramRenderer source={rawCode} />;
  }

  if (!isBlock) {
    return (
      <code className={className} {...props}>
        {children}
      </code>
    );
  }

  const handleCopyCode = async () => {
    const ok = await copyText(rawCode);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    }
  };

  return (
    <div className="code-block-card my-3 overflow-hidden rounded-[var(--radius-md)]">
      <div className="code-block-header flex items-center justify-between gap-2 px-3 py-1.5 text-[11px]">
        <div className="flex min-w-0 items-center gap-2">
          <span className="inline-flex items-center gap-1.5 font-mono font-semibold uppercase tracking-wider text-[var(--text-muted)]">
            <Terminal size={11} className="text-[var(--accent-bronze)]" />
            {language}
          </span>
          <span className="text-[10px] tabular-nums text-[var(--text-faint)]">
            {linesCount} {linesCount === 1 ? 'line' : 'lines'}
          </span>
        </div>

        <div className="flex items-center gap-1">
          {linesCount > COLLAPSE_LINE_THRESHOLD && (
            <button
              type="button"
              onClick={() => setCollapsed((v) => !v)}
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--text-muted)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)] transition-colors cursor-pointer"
              title={collapsed ? 'Expand code' : 'Collapse code'}
            >
              {collapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
              <span>{collapsed ? 'Expand' : 'Collapse'}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => setWrapped((v) => !v)}
            aria-pressed={wrapped}
            className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium transition-colors cursor-pointer ${
              wrapped
                ? 'bg-[var(--accent-indigo-soft)] text-[var(--accent-indigo)]'
                : 'text-[var(--text-muted)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]'
            }`}
            title="Toggle line wrap"
          >
            <WrapText size={11} />
            <span className="hidden sm:inline">Wrap</span>
          </button>
          <button
            type="button"
            onClick={handleCopyCode}
            className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[10.5px] font-medium text-[var(--text-muted)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)] transition-colors cursor-pointer"
            title="Copy code"
          >
            {copied ? (
              <>
                <Check size={12} className="text-[var(--status-success)]" />
                <span className="text-[var(--status-success)]">Copied</span>
              </>
            ) : (
              <>
                <Copy size={12} />
                <span>Copy</span>
              </>
            )}
          </button>
        </div>
      </div>

      {!collapsed && (
        <pre
          className={`!my-0 !rounded-none !border-0 ${
            wrapped ? '!whitespace-pre-wrap !break-words' : '!whitespace-pre'
          }`}
        >
          <code className={className} {...props}>
            {shikiLines
              ? shikiLines.map((line, lineIdx) => (
                  <React.Fragment key={lineIdx}>
                    {line.map((tok, tokIdx) => (
                      <span
                        key={tokIdx}
                        className="ch-shiki-tok"
                        style={{
                          color: tok.color,
                          '--shiki-dark': tok.darkColor,
                          fontStyle: tok.fontStyle & 1 ? 'italic' : undefined,
                          fontWeight: tok.fontStyle & 2 ? 600 : undefined,
                          textDecoration: tok.fontStyle & 4 ? 'underline' : undefined,
                        }}
                      >
                        {tok.content}
                      </span>
                    ))}
                    {lineIdx < shikiLines.length - 1 ? '\n' : null}
                  </React.Fragment>
                ))
              : fallbackTokens.map((tok, idx) => (
                  <span key={idx} className={TOKEN_CLASS[tok.type] || 'ch-tok-plain'}>
                    {tok.value}
                  </span>
                ))}
          </code>
        </pre>
      )}
    </div>
  );
}
