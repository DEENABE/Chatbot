import React from 'react';
import { Loader2 } from 'lucide-react';

const VARIANTS = {
  primary:
    'bg-[var(--accent-indigo)] hover:bg-[var(--accent-indigo-hover)] text-white border border-transparent shadow-sm keep-white',
  bronze:
    'bg-[var(--accent-bronze)] hover:bg-[var(--accent-bronze-hover)] text-white border border-transparent shadow-sm keep-white',
  secondary:
    'bg-[var(--bg-surface)] hover:bg-[var(--bg-surface-hover)] text-[var(--text-primary)] border border-[var(--border-default)] hover:border-[var(--border-strong)] shadow-xs',
  ghost:
    'bg-transparent hover:bg-[var(--bg-surface-hover)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] border border-transparent',
  danger:
    'bg-[var(--status-danger-soft)] hover:bg-red-500/20 text-[var(--status-danger)] border border-red-500/25',
  pill: 'app-pill',
  icon: 'bg-transparent hover:bg-[var(--bg-surface-hover)] text-[var(--text-muted)] hover:text-[var(--text-primary)] border border-transparent',
};

const SIZES = {
  xs: 'h-7 px-2.5 text-[11px] rounded-[var(--radius-sm)] gap-1',
  sm: 'h-8 px-3 text-xs rounded-[var(--radius-sm)] gap-1.5',
  md: 'h-9 px-3.5 text-xs rounded-[var(--radius-md)] gap-2',
  lg: 'h-10 px-4 text-sm rounded-[var(--radius-md)] gap-2',
  icon: 'h-8 w-8 p-0 rounded-[var(--radius-sm)]',
  'icon-sm': 'h-7 w-7 p-0 rounded-[var(--radius-xs)]',
};

/**
 * Reusable Chanakya AI button primitive with accessible focus, loading state, and theme tokens.
 */
export const Button = React.forwardRef(function Button(
  {
    variant = 'secondary',
    size = 'md',
    loading = false,
    disabled = false,
    type = 'button',
    className = '',
    children,
    ...props
  },
  ref,
) {
  const variantClass = VARIANTS[variant] || VARIANTS.secondary;
  const sizeClass = SIZES[size] || SIZES.md;

  return (
    <button
      ref={ref}
      type={type}
      disabled={disabled || loading}
      className={`inline-flex shrink-0 items-center justify-center font-semibold transition-all duration-150 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed active:scale-[0.98] ${variantClass} ${sizeClass} ${className}`}
      {...props}
    >
      {loading && <Loader2 size={13} className="animate-spin shrink-0" aria-hidden="true" />}
      {children}
    </button>
  );
});

export default Button;
