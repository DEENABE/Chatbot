import React, { useEffect, useRef } from 'react';
import { useAppStore } from '../stores/useAppStore.js';

export default function SoftwareChoiceModal() {
  const choices = useAppStore((state) => state.pendingSoftwareChoices);
  const choose = useAppStore((state) => state.chooseSoftware);
  const cancel = useAppStore((state) => state.cancelSoftwareChoice);
  const theme = useAppStore((state) => state.settings.theme);
  const choice = choices?.[0];
  const ref = useRef(null);

  useEffect(() => {
    if (choice) ref.current?.focus();
  }, [choice?.discoveryId]);

  if (!choice) return null;
  const themeClass = theme === 'dark' ? 'theme-dark' : 'theme-light';

  return (
    <div
      className={`${themeClass} fixed inset-0 z-[9998] grid place-items-center bg-black/55 p-4 backdrop-blur-sm`}
      role="dialog"
      aria-modal="true"
      aria-label="Choose software identity"
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !choice.resolving) cancel(choice.discoveryId);
      }}
    >
      <div className="ch-glass-strong w-full max-w-xl max-h-[90vh] overflow-y-auto rounded-[var(--radius-xl)] border border-[var(--border-strong)] p-5 text-[var(--text-primary)] shadow-2xl">
        <h2 className="text-base font-bold text-[var(--text-primary)]">
          Choose the exact software
        </h2>
        <p className="mt-1.5 text-xs text-[var(--text-muted)] leading-relaxed">
          {choice.message ||
            'Several products or publishers match. Choosing an identity does not approve installation.'}
        </p>
        <div className="mt-4 space-y-2">
          {choice.candidates.map((candidate, index) => (
            <button
              ref={index === 0 ? ref : undefined}
              type="button"
              key={candidate.candidateId}
              disabled={choice.resolving}
              onClick={() => choose(choice.discoveryId, candidate.candidateId)}
              className="w-full rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] p-3 text-left hover:border-[var(--accent-indigo)] hover:bg-[var(--accent-indigo-soft)] disabled:opacity-50 transition-colors cursor-pointer"
            >
              <span className="block text-xs font-semibold text-[var(--text-primary)]">
                {candidate.name}
              </span>
              <span className="mt-1 block text-[11px] text-[var(--text-muted)]">
                {candidate.publisher || 'Publisher unresolved'} ·{' '}
                {candidate.version || 'Version unresolved'} ·{' '}
                {candidate.edition || 'Edition unspecified'} · {candidate.architecture}
              </span>
              <span className="mt-1 block break-words text-[11px] text-[var(--text-faint)]">
                {candidate.source}
              </span>
              {candidate.handoff && (
                <span className="mt-1 block text-[11px] text-[var(--status-warning)]">
                  User-assisted source; identity still needs review.
                </span>
              )}
            </button>
          ))}
        </div>
        {choice.error && (
          <p role="alert" className="mt-3 text-xs text-[var(--status-danger)]">
            {choice.error}
          </p>
        )}
        <button
          type="button"
          onClick={() => cancel(choice.discoveryId)}
          disabled={choice.resolving}
          className="app-pill mt-4 rounded-xl px-4 py-2 text-xs font-semibold cursor-pointer"
        >
          Cancel this request
        </button>
      </div>
    </div>
  );
}
