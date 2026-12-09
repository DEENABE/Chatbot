import React from 'react';
import { AlertTriangle, Flame, Info, Lightbulb, Sparkles } from 'lucide-react';
import MarkdownRenderer from './MarkdownRenderer.jsx';

const CALLOUT_META = {
  NOTE: {
    label: 'Note',
    icon: Info,
    className: 'ch-callout-note',
    titleClass: 'text-[var(--accent-indigo)]',
  },
  INFO: {
    label: 'Info',
    icon: Info,
    className: 'ch-callout-info',
    titleClass: 'text-[var(--accent-indigo)]',
  },
  TIP: {
    label: 'Tip',
    icon: Lightbulb,
    className: 'ch-callout-tip',
    titleClass: 'text-[var(--status-success)]',
  },
  IMPORTANT: {
    label: 'Important',
    icon: Sparkles,
    className: 'ch-callout-important',
    titleClass: 'text-[var(--accent-bronze)]',
  },
  WARNING: {
    label: 'Warning',
    icon: AlertTriangle,
    className: 'ch-callout-warning',
    titleClass: 'text-[var(--status-warning)]',
  },
  CAUTION: {
    label: 'Caution',
    icon: Flame,
    className: 'ch-callout-caution',
    titleClass: 'text-[var(--status-danger)]',
  },
};

export default function CalloutBlock({ kind = 'NOTE', title, body }) {
  const meta = CALLOUT_META[String(kind).toUpperCase()] || CALLOUT_META.NOTE;
  const Icon = meta.icon;

  return (
    <aside className={`ch-callout ${meta.className}`} role="note" aria-label={title || meta.label}>
      <div className={`mb-1 flex items-center gap-1.5 text-[11.5px] font-bold uppercase tracking-wider ${meta.titleClass}`}>
        <Icon size={13} className="shrink-0" />
        <span>{title || meta.label}</span>
      </div>
      <div className="text-[13.5px] leading-relaxed text-[var(--text-primary)] [&>p]:my-1">
        <MarkdownRenderer content={body || ''} />
      </div>
    </aside>
  );
}
