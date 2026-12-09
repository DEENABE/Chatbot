import React from 'react';
import { Search, X } from 'lucide-react';

const baseFieldClass =
  'w-full rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-input)] text-[var(--text-primary)] placeholder:text-[var(--text-faint)] transition-colors focus:border-[var(--accent-indigo)] focus:ring-2 focus:ring-[var(--accent-indigo-soft)] disabled:opacity-50';

export const Input = React.forwardRef(function Input({ className = '', ...props }, ref) {
  return <input ref={ref} className={`${baseFieldClass} h-9 px-3 text-xs ${className}`} {...props} />;
});

export const Textarea = React.forwardRef(function Textarea({ className = '', ...props }, ref) {
  return (
    <textarea
      ref={ref}
      className={`${baseFieldClass} px-3 py-2 text-xs leading-relaxed ${className}`}
      {...props}
    />
  );
});

export const Select = React.forwardRef(function Select({ className = '', children, ...props }, ref) {
  return (
    <select
      ref={ref}
      className={`${baseFieldClass} h-9 px-3 text-xs cursor-pointer ${className}`}
      {...props}
    >
      {children}
    </select>
  );
});

export const SearchInput = React.forwardRef(function SearchInput(
  { value, onChange, onClear, placeholder = 'Search…', className = '', inputClassName = '', ...props },
  ref,
) {
  return (
    <div className={`relative flex items-center ${className}`}>
      <Search
        size={14}
        className="pointer-events-none absolute left-3 text-[var(--text-muted)]"
        aria-hidden="true"
      />
      <input
        ref={ref}
        type="text"
        value={value}
        onChange={onChange}
        placeholder={placeholder}
        className={`${baseFieldClass} h-9 rounded-full pl-9 pr-8 text-xs ${inputClassName}`}
        {...props}
      />
      {value ? (
        <button
          type="button"
          onClick={onClear}
          aria-label="Clear search"
          className="absolute right-2.5 flex h-5 w-5 items-center justify-center rounded-full text-[var(--text-muted)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
        >
          <X size={12} />
        </button>
      ) : null}
    </div>
  );
});
