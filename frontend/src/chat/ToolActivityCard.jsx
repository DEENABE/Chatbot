import React, { useState } from 'react';
import { ChevronDown, ChevronRight, Wrench } from 'lucide-react';
import { toolStatus } from '../utils/attachments.js';

/**
 * Concise, calm execution summary card for `role === 'tool'` messages.
 * Displays tool name and high-level status with optional expandable details.
 */
export default function ToolActivityCard({ message }) {
  const [expanded, setExpanded] = useState(false);
  const summary = toolStatus(message);
  const label = message?.tool_name ? message.tool_name.replace(/_/g, ' ') : 'Tool activity';

  let firstLine = summary;
  let hasExtra = false;
  if (typeof summary === 'string' && summary.includes('\n')) {
    const lines = summary.split('\n').filter(Boolean);
    firstLine = lines[0] || summary;
    hasExtra = lines.length > 1;
  } else if (typeof summary === 'string' && summary.length > 120) {
    firstLine = `${summary.slice(0, 117)}…`;
    hasExtra = true;
  }

  return (
    <div className="w-full rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-surface-subtle)] px-3 py-2 text-[11.5px] text-[var(--text-secondary)]">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-[var(--accent-bronze-soft)] text-[var(--accent-bronze)]">
            <Wrench size={11} />
          </span>
          <span className="font-semibold capitalize text-[var(--text-primary)]">{label}</span>
          <span className="truncate text-[var(--text-muted)]">· {firstLine}</span>
        </div>

        {hasExtra && (
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            aria-expanded={expanded}
            className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--text-muted)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
          >
            {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            <span>{expanded ? 'Hide' : 'Details'}</span>
          </button>
        )}
      </div>

      {expanded && hasExtra && (
        <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 font-mono text-[11px] leading-relaxed text-[var(--text-secondary)] select-text">
          {summary}
        </pre>
      )}
    </div>
  );
}
