import React, { useState } from 'react';
import { ChevronRight } from 'lucide-react';
import MarkdownRenderer from './MarkdownRenderer.jsx';

export default function ExpandableSection({ title = 'Details', body = '', defaultOpen = false }) {
  const [open, setOpen] = useState(defaultOpen);

  return (
    <div className="ch-details my-2.5 overflow-hidden rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-surface-subtle)]">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs font-semibold text-[var(--text-primary)] hover:bg-[var(--bg-surface-hover)] transition-colors cursor-pointer"
      >
        <ChevronRight
          size={14}
          className={`shrink-0 text-[var(--accent-bronze)] transition-transform duration-150 ${
            open ? 'rotate-90' : ''
          }`}
        />
        <span className="min-w-0 flex-1 truncate">{title}</span>
      </button>
      {open && (
        <div className="border-t border-[var(--border-subtle)] px-3.5 py-2.5 text-[13.5px] leading-relaxed text-[var(--text-secondary)]">
          <MarkdownRenderer content={body || ''} />
        </div>
      )}
    </div>
  );
}
