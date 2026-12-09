import React, { useState } from 'react';

export function Tooltip({ content, side = 'top', children, className = '' }) {
  const [visible, setVisible] = useState(false);

  if (!content) return children;

  const positionClass =
    side === 'bottom'
      ? 'top-full left-1/2 -translate-x-1/2 mt-1.5'
      : side === 'right'
        ? 'left-full top-1/2 -translate-y-1/2 ml-2'
        : side === 'left'
          ? 'right-full top-1/2 -translate-y-1/2 mr-2'
          : 'bottom-full left-1/2 -translate-x-1/2 mb-1.5';

  return (
    <span
      className={`relative inline-flex ${className}`}
      onMouseEnter={() => setVisible(true)}
      onMouseLeave={() => setVisible(false)}
      onFocus={() => setVisible(true)}
      onBlur={() => setVisible(false)}
    >
      {children}
      {visible && (
        <span
          role="tooltip"
          className={`pointer-events-none absolute z-50 whitespace-nowrap rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface-elevated)] px-2 py-1 text-[10.5px] font-medium text-[var(--text-primary)] shadow-md ${positionClass}`}
        >
          {content}
        </span>
      )}
    </span>
  );
}

export default Tooltip;
