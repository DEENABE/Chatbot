import React, { useEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import { Check, Copy, Terminal } from 'lucide-react';
import DataTable from './DataTable.jsx';
import { splitMarkdownTables } from './markdownTables.js';
import { splitChartBlocks } from './chatCharts.js';
import ChatChart, { ChartPending } from './ChatChart.jsx';
import FileAgentLink from './FileAgentLink.jsx';
import { copyText } from '../utils/clipboard.js';
import { hideReferences } from '../../../backend/src/docintel/references.js';

/**
 * Smooth 60fps adaptive typewriter hook for newly arriving / streaming AI responses.
 * - Already-loaded historical messages (`animate === false`) render immediately.
 * - Live messages glide smoothly character-by-character and automatically scale speed
 *   with buffer size so both short replies and large reports feel responsive and natural.
 */
function useSmoothTypewriter(rawContent, animate = false) {
  const cleanTarget = useMemo(() => hideReferences(rawContent || ''), [rawContent]);
  const [displayedLen, setDisplayedLen] = useState(() =>
    animate ? 0 : cleanTarget.length,
  );
  const animatedOnceRef = useRef(!animate);

  useEffect(() => {
    if (!animate && animatedOnceRef.current) {
      setDisplayedLen(cleanTarget.length);
      return undefined;
    }
    if (displayedLen >= cleanTarget.length) {
      if (cleanTarget.length > 0) animatedOnceRef.current = true;
      if (displayedLen > cleanTarget.length) setDisplayedLen(cleanTarget.length);
      return undefined;
    }

    const timer = setTimeout(() => {
      setDisplayedLen((current) => {
        if (current >= cleanTarget.length) return cleanTarget.length;
        const remaining = cleanTarget.length - current;
        // Adaptive step at ~30fps: glides smoothly while halving full-markdown re-parses
        const step = Math.max(4, Math.ceil(remaining / 8));
        let next = Math.min(cleanTarget.length, current + step);
        // Never split a UTF-16 surrogate pair (e.g. emoji) across two frames
        const code = cleanTarget.charCodeAt(next - 1);
        if (code >= 0xd800 && code <= 0xdbff && next < cleanTarget.length) {
          next += 1;
        }
        return next;
      });
    }, 33);

    return () => clearTimeout(timer);
  }, [cleanTarget, animate, displayedLen]);

  const text =
    displayedLen >= cleanTarget.length ? cleanTarget : cleanTarget.slice(0, displayedLen);
  const isTyping = displayedLen < cleanTarget.length;

  return { text, isTyping };
}

function CodeBlock({ inline, className, children, ...props }) {
  const [copied, setCopied] = useState(false);
  const match = /language-([\w-]+)/.exec(className || '');
  const rawCode = String(children ?? '').replace(/\n$/, '');
  const isBlock = !inline && (Boolean(match) || rawCode.includes('\n'));

  if (!isBlock) {
    return (
      <code className={className} {...props}>
        {children}
      </code>
    );
  }

  const language = match?.[1] || 'code';
  const handleCopyCode = async () => {
    const ok = await copyText(rawCode);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    }
  };

  return (
    <div className="code-block-card my-2.5 overflow-hidden rounded-xl border border-[var(--app-border-strong)]">
      <div className="code-block-header flex items-center justify-between px-3 py-1.5 text-[11px]">
        <span className="inline-flex items-center gap-1.5 font-mono font-semibold uppercase tracking-wider text-[var(--app-muted)]">
          <Terminal size={11} className="text-[var(--app-accent)]" />
          {language}
        </span>
        <button
          type="button"
          onClick={handleCopyCode}
          className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium text-[var(--app-muted)] hover:bg-[var(--app-surface-hover)] hover:text-[var(--app-ink)] transition-colors cursor-pointer"
          title="Copy code"
        >
          {copied ? (
            <>
              <Check size={12} className="text-emerald-500" />
              <span className="text-emerald-500">Copied</span>
            </>
          ) : (
            <>
              <Copy size={12} />
              <span>Copy</span>
            </>
          )}
        </button>
      </div>
      <pre className="!my-0 !rounded-none !border-0">
        <code className={className} {...props}>
          {rawCode}
        </code>
      </pre>
    </div>
  );
}

// File-agent downloads and folder-plan buttons arrive as #chanakya-… links.
const MARKDOWN_COMPONENTS = {
  a: FileAgentLink,
  code: CodeBlock,
};

/**
 * Assistant message body: smooth typewriter reveal for live responses, rich markdown for prose,
 * interactive code blocks with 1-click Copy, real DataTables for markdown tables, and inline charts.
 */
export default function RichMessage({ content, accent, animate = false, isStreaming = false }) {
  const { text, isTyping } = useSmoothTypewriter(content, animate);

  const segments = useMemo(
    () =>
      splitChartBlocks(text || '').flatMap((part) =>
        part.type === 'text' ? splitMarkdownTables(part.text) : [part],
      ),
    [text],
  );

  const showCaret = (isStreaming || isTyping) && Boolean(text);
  const liveClass = animate || isStreaming || isTyping ? 'response-content-live' : '';

  return (
    <div className={`response-content-flow ${liveClass}`}>
      {segments.map((segment, index) => {
        if (segment.type === 'chart') return <ChatChart key={index} chart={segment.chart} />;
        if (segment.type === 'chart-pending') return <ChartPending key={index} />;
        if (segment.type === 'table') {
          return (
            <DataTable key={index} header={segment.header} rows={segment.rows} accent={accent} />
          );
        }
        return segment.text.trim() ? (
          <ReactMarkdown key={index} components={MARKDOWN_COMPONENTS}>
            {segment.text}
          </ReactMarkdown>
        ) : null;
      })}
      {showCaret && (
        <span
          className="typing-caret"
          style={{ backgroundColor: accent || 'var(--app-accent)' }}
          aria-hidden="true"
        />
      )}
    </div>
  );
}
