import React from 'react';
import { useAppStore } from '../stores/useAppStore.js';
import { AppWindow, X } from 'lucide-react';
import { describePendingTask } from '../../../backend/src/orchestrator/PendingAppTask.js';

const location = (candidate) => {
  const file = candidate.executablePath;
  if (!file) return candidate.source === 'msix' ? 'Microsoft Store app' : '';
  const cut = Math.max(file.lastIndexOf('\\'), file.lastIndexOf('/'));
  return cut > 0 ? file.slice(0, cut) : file;
};

/** "Which application do you mean?" */
export default function AppChoiceModal() {
  const pendingAppChoices = useAppStore((state) => state.pendingAppChoices);
  const chooseApp = useAppStore((state) => state.chooseApp);
  const cancelAppChoice = useAppStore((state) => state.cancelAppChoice);
  const theme = useAppStore((state) => state.settings.theme);

  if (!pendingAppChoices || pendingAppChoices.length === 0) return null;

  const choice = pendingAppChoices[0];
  const next = describePendingTask(choice.pendingTask);
  const themeClass = theme === 'dark' ? 'theme-dark' : 'theme-light';

  return (
    <div className={`${themeClass} fixed inset-0 z-[9998] flex items-center justify-center bg-black/55 p-4 backdrop-blur-sm`}>
      <div
        role="dialog"
        aria-label="Choose an application"
        className="ch-glass-strong border border-[var(--border-strong)] w-full max-w-md rounded-[var(--radius-xl)] p-6 shadow-2xl flex flex-col text-[var(--text-primary)]"
      >
        <div className="flex items-center space-x-3 text-[var(--accent-indigo)] mb-3">
          <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-[var(--accent-indigo-soft)]">
            <AppWindow size={20} />
          </span>
          <h2 className="text-lg font-bold tracking-tight text-[var(--text-primary)]">
            Which one?
          </h2>
        </div>
        <p className="text-xs text-[var(--text-secondary)] mb-1 leading-relaxed">
          {choice.message}
        </p>
        {next && <p className="text-[11px] text-[var(--text-muted)] mb-3">{next}</p>}
        {choice.error && (
          <p className="text-xs text-[var(--status-danger)] mb-3">{choice.error}</p>
        )}

        <ul className="flex flex-col gap-2 mb-4 max-h-72 overflow-y-auto">
          {choice.candidates.map((candidate, index) => (
            <li key={candidate.id}>
              <button
                type="button"
                disabled={choice.resolving}
                onClick={() => chooseApp(choice.choiceId, candidate.id)}
                className="w-full text-left rounded-xl border border-[var(--border-default)] bg-[var(--bg-surface)] hover:border-[var(--accent-indigo)] hover:bg-[var(--accent-indigo-soft)] px-3.5 py-2.5 transition-colors disabled:opacity-50 cursor-pointer"
              >
                <span className="block text-xs font-semibold text-[var(--text-primary)]">
                  {index + 1}. {candidate.displayName}
                </span>
                <span className="block text-[11px] text-[var(--text-muted)] break-all">
                  {[candidate.publisher, location(candidate)].filter(Boolean).join(' · ')}
                </span>
              </button>
            </li>
          ))}
        </ul>

        <div className="flex justify-end">
          <button
            type="button"
            disabled={choice.resolving}
            onClick={() => cancelAppChoice(choice.choiceId)}
            className="app-pill flex items-center px-4 py-2 rounded-xl text-xs font-semibold disabled:opacity-50 cursor-pointer"
          >
            <X size={14} className="mr-1.5" /> {choice.resolving ? 'Opening…' : 'Cancel'}
          </button>
        </div>
      </div>
    </div>
  );
}
