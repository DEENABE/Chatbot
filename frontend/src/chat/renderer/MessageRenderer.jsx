import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Sparkles } from 'lucide-react';
import ChatChart, { ChartPending } from '../ChatChart.jsx';
import TableRenderer from './TableRenderer.jsx';
import MathRenderer, { MathPending } from './MathRenderer.jsx';
import DiagramRenderer, { DiagramPending } from './DiagramRenderer.jsx';
import MarkdownRenderer from './MarkdownRenderer.jsx';
import CalloutBlock from './CalloutBlock.jsx';
import ExpandableSection from './ExpandableSection.jsx';
import { parseResponseSegments } from './responseParser.js';

/**
 * Smooth adaptive reveal hook for newly arriving / streaming AI responses.
 * - Historical messages (`animate === false`) render immediately with zero timers.
 * - Live messages glide smoothly without re-parsing completed earlier segments unnecessarily.
 */
function useSmoothTypewriter(rawContent, animate = false) {
  const target = rawContent || '';
  const [displayedLen, setDisplayedLen] = useState(() => (animate ? 0 : target.length));
  const animatedOnceRef = useRef(!animate);

  useEffect(() => {
    if (!animate && animatedOnceRef.current) {
      setDisplayedLen(target.length);
      return undefined;
    }
    if (displayedLen >= target.length) {
      if (target.length > 0) animatedOnceRef.current = true;
      if (displayedLen > target.length) setDisplayedLen(target.length);
      return undefined;
    }

    const timer = setTimeout(() => {
      setDisplayedLen((current) => {
        if (current >= target.length) return target.length;
        const remaining = target.length - current;
        const step = Math.max(6, Math.ceil(remaining / 7));
        let next = Math.min(target.length, current + step);
        const code = target.charCodeAt(next - 1);
        if (code >= 0xd800 && code <= 0xdbff && next < target.length) {
          next += 1;
        }
        return next;
      });
    }, 33);

    return () => clearTimeout(timer);
  }, [target, animate, displayedLen]);

  const text = displayedLen >= target.length ? target : target.slice(0, displayedLen);
  const isTyping = displayedLen < target.length;
  return { text, isTyping };
}

function areSegmentsEqual(prev, next) {
  if (prev.accent !== next.accent) return false;
  const a = prev.segment;
  const b = next.segment;
  if (a === b) return true;
  if (!a || !b || a.type !== b.type) return false;

  switch (a.type) {
    case 'text':
      return a.text === b.text;
    case 'math':
      return a.tex === b.tex;
    case 'math-pending':
      return a.raw === b.raw;
    case 'diagram':
      return a.source === b.source;
    case 'diagram-pending':
      return a.raw === b.raw;
    case 'callout':
      return a.kind === b.kind && a.title === b.title && a.body === b.body;
    case 'details':
      return a.title === b.title && a.body === b.body && a.defaultOpen === b.defaultOpen;
    case 'table':
      return (
        a.header?.length === b.header?.length &&
        a.rows?.length === b.rows?.length &&
        JSON.stringify(a.header) === JSON.stringify(b.header) &&
        JSON.stringify(a.rows) === JSON.stringify(b.rows)
      );
    case 'chart':
      return JSON.stringify(a.chart) === JSON.stringify(b.chart);
    case 'chart-pending':
      return true;
    default:
      return false;
  }
}

const MemoizedSegment = React.memo(function MemoizedSegment({ segment, accent }) {
  if (segment.type === 'chart') return <ChatChart chart={segment.chart} />;
  if (segment.type === 'chart-pending') return <ChartPending />;
  if (segment.type === 'table') {
    return (
      <TableRenderer
        header={segment.header}
        rows={segment.rows}
        aligns={segment.aligns}
        accent={accent}
      />
    );
  }
  if (segment.type === 'math') {
    return <MathRenderer tex={segment.tex} display />;
  }
  if (segment.type === 'math-pending') {
    return <MathPending raw={segment.raw} />;
  }
  if (segment.type === 'diagram') {
    return <DiagramRenderer source={segment.source} />;
  }
  if (segment.type === 'diagram-pending') {
    return <DiagramPending />;
  }
  if (segment.type === 'callout') {
    return <CalloutBlock kind={segment.kind} title={segment.title} body={segment.body} />;
  }
  if (segment.type === 'details') {
    return (
      <ExpandableSection
        title={segment.title}
        body={segment.body}
        defaultOpen={segment.defaultOpen}
      />
    );
  }
  if (!segment.text?.trim()) return null;
  return <MarkdownRenderer content={segment.text} />;
}, areSegmentsEqual);

/**
 * Top-level assistant message renderer:
 * - Strips private chain-of-thought safely (never exposes raw <think> blocks)
 * - Stabilizes incomplete LaTeX and Mermaid fences during live Ollama streaming
 * - Memoizes completed segments so token streaming only updates the active tail
 * - Supports ChatGPT-grade KaTeX equations, GFM Markdown, Shiki code blocks,
 *   Mermaid diagrams, interactive sortable DataTables, callouts, expandable sections,
 *   citation badges, safe images, and interactive FileAgentLink actions.
 */
export default function MessageRenderer({
  content,
  accent,
  animate = false,
  isStreaming = false,
}) {
  const { text, isTyping } = useSmoothTypewriter(content, animate);
  const activelyStreaming = isStreaming || isTyping;

  const parsed = useMemo(
    () => parseResponseSegments(text, { isStreaming: activelyStreaming }),
    [text, activelyStreaming],
  );
  const { segments, hadThought, isThinkingInProgress } = parsed;

  const showCaret = activelyStreaming && Boolean(text) && !isThinkingInProgress;
  const liveClass = activelyStreaming ? 'response-content-live' : '';

  return (
    <div className={`response-content-flow ${liveClass}`}>
      {hadThought && !isThinkingInProgress && segments.length > 0 && (
        <div className="mb-2 inline-flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-2 py-0.5 text-[10px] font-medium text-[var(--text-muted)]">
          <Sparkles size={10} className="text-[var(--accent-bronze)]" />
          <span>Reasoned response</span>
        </div>
      )}

      {segments.map((segment, index) => (
        <MemoizedSegment key={index} segment={segment} accent={accent} />
      ))}

      {showCaret && (
        <span
          className="typing-caret"
          style={{ backgroundColor: accent || 'var(--accent-indigo)' }}
          aria-hidden="true"
        />
      )}
    </div>
  );
}
