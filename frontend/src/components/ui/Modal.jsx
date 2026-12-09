import React, { useEffect } from 'react';
import { X } from 'lucide-react';

export function Modal({
  open,
  onClose,
  title,
  ariaLabel,
  maxWidthClass = 'max-w-md',
  className = '',
  children,
}) {
  useEffect(() => {
    if (!open || !onClose) return undefined;
    const onKeyDown = (event) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-[9998] flex items-center justify-center bg-black/55 p-4 backdrop-blur-sm"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && onClose) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel || (typeof title === 'string' ? title : 'Dialog')}
        className={`ch-glass-strong w-full ${maxWidthClass} max-h-[90vh] overflow-y-auto rounded-[var(--radius-xl)] border border-[var(--border-strong)] p-5 text-[var(--text-primary)] shadow-2xl ${className}`}
      >
        {(title || onClose) && (
          <div className="mb-3 flex items-start justify-between gap-3">
            {title ? (
              <h2 className="text-base font-bold tracking-tight text-[var(--text-primary)]">
                {title}
              </h2>
            ) : (
              <span />
            )}
            {onClose && (
              <button
                type="button"
                onClick={onClose}
                aria-label="Close dialog"
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[var(--text-muted)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
              >
                <X size={15} />
              </button>
            )}
          </div>
        )}
        {children}
      </div>
    </div>
  );
}

export default Modal;
