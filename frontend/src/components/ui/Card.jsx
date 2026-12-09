import React from 'react';

export function Card({ className = '', interactive = false, padded = true, children, ...props }) {
  return (
    <div
      className={`ch-card rounded-[var(--radius-lg)] ${padded ? 'p-4' : ''} ${
        interactive ? 'hover:border-[var(--border-strong)] hover:-translate-y-[1px]' : ''
      } ${className}`}
      {...props}
    >
      {children}
    </div>
  );
}

export function CardHeader({ className = '', children, ...props }) {
  return (
    <div className={`flex items-start justify-between gap-3 ${className}`} {...props}>
      {children}
    </div>
  );
}

export function CardTitle({ className = '', children }) {
  return <h3 className={`text-sm font-semibold text-[var(--text-primary)] ${className}`}>{children}</h3>;
}

export function CardDescription({ className = '', children }) {
  return (
    <p className={`mt-0.5 text-xs leading-relaxed text-[var(--text-muted)] ${className}`}>
      {children}
    </p>
  );
}

export function PanelHeader({ icon: Icon, title, subtitle, actions, className = '' }) {
  return (
    <div className={`flex flex-wrap items-start justify-between gap-3 ${className}`}>
      <div className="flex min-w-0 items-start gap-3">
        {Icon && (
          <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-[var(--radius-md)] border border-[var(--border-subtle)] bg-[var(--accent-indigo-soft)] text-[var(--accent-indigo)]">
            <Icon size={17} />
          </span>
        )}
        <div className="min-w-0">
          <h2 className="text-base font-bold tracking-tight text-[var(--text-primary)]">{title}</h2>
          {subtitle && (
            <p className="mt-0.5 text-xs leading-relaxed text-[var(--text-muted)]">{subtitle}</p>
          )}
        </div>
      </div>
      {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
    </div>
  );
}

export function EmptyState({ icon: Icon, title, description, action, className = '' }) {
  return (
    <div
      className={`flex flex-col items-center justify-center rounded-[var(--radius-lg)] border border-dashed border-[var(--border-default)] bg-[var(--bg-surface-subtle)] p-8 text-center ${className}`}
    >
      {Icon && (
        <span className="mb-3 flex h-11 w-11 items-center justify-center rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)] text-[var(--text-muted)] shadow-xs">
          <Icon size={20} />
        </span>
      )}
      <div className="text-sm font-semibold text-[var(--text-primary)]">{title}</div>
      {description && (
        <p className="mt-1 max-w-sm text-xs leading-relaxed text-[var(--text-muted)]">
          {description}
        </p>
      )}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}
