import React from 'react';

export function Skeleton({ className = '', ...props }) {
  return <div className={`shimmer-bg rounded-[var(--radius-sm)] ${className}`} aria-hidden="true" {...props} />;
}

export function LoadingState({ label = 'Loading…', lines = 3, className = '' }) {
  return (
    <div className={`space-y-3 p-4 ${className}`} role="status" aria-live="polite">
      <div className="flex items-center gap-2 text-xs font-medium text-[var(--text-muted)]">
        <span className="h-2 w-2 rounded-full bg-[var(--accent-indigo)] animate-pulse" />
        <span>{label}</span>
      </div>
      <div className="space-y-2">
        {Array.from({ length: lines }).map((_, idx) => (
          <Skeleton
            key={idx}
            className="h-2.5 rounded-full"
            style={{ width: `${Math.max(45, 92 - idx * 16)}%` }}
          />
        ))}
      </div>
    </div>
  );
}
