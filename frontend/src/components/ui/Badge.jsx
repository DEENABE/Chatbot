import React from 'react';

const TONES = {
  neutral:
    'border-[var(--border-default)] bg-[var(--bg-surface-subtle)] text-[var(--text-secondary)]',
  indigo:
    'border-[rgba(99,112,214,0.28)] bg-[var(--accent-indigo-soft)] text-[var(--accent-indigo)]',
  bronze:
    'border-[rgba(197,155,95,0.32)] bg-[var(--accent-bronze-soft)] text-[var(--accent-bronze)]',
  success:
    'border-emerald-500/25 bg-[var(--status-success-soft)] text-[var(--status-success)]',
  warning:
    'border-amber-500/25 bg-[var(--status-warning-soft)] text-[var(--status-warning)]',
  danger:
    'border-red-500/25 bg-[var(--status-danger-soft)] text-[var(--status-danger)]',
  info:
    'border-blue-500/25 bg-[var(--status-info-soft)] text-[var(--status-info)]',
};

export function Badge({ tone = 'neutral', className = '', children, ...props }) {
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10.5px] font-semibold leading-4 ${
        TONES[tone] || TONES.neutral
      } ${className}`}
      {...props}
    >
      {children}
    </span>
  );
}

export default Badge;
