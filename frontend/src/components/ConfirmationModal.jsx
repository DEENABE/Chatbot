import React from 'react';
import { useAppStore } from '../stores/useAppStore.js';
import { ShieldAlert, Check, X } from 'lucide-react';

export default function ConfirmationModal() {
  const pendingConfirmations = useAppStore((state) => state.pendingConfirmations);
  const resolveConfirmation = useAppStore((state) => state.resolveConfirmation);
  const renewConfirmation = useAppStore((state) => state.renewConfirmation);
  const theme = useAppStore((state) => state.settings.theme);

  if (!pendingConfirmations || pendingConfirmations.length === 0) return null;

  const currentConf = pendingConfirmations[0];
  const themeClass = theme === 'dark' ? 'theme-dark' : 'theme-light';

  return (
    <div className={`${themeClass} fixed inset-0 z-[9999] flex items-center justify-center bg-black/55 p-4 backdrop-blur-sm`}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Review requested action"
        className="ch-glass-strong border border-[var(--border-strong)] w-full max-w-md max-h-[90vh] overflow-y-auto rounded-[var(--radius-xl)] p-6 shadow-2xl flex flex-col text-[var(--text-primary)]"
      >
        <div className="flex items-center space-x-3 text-[var(--status-danger)] mb-4">
          <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-[var(--status-danger-soft)]">
            <ShieldAlert size={22} />
          </span>
          <h2 className="text-lg font-bold tracking-tight text-[var(--text-primary)]">
            Action Required
          </h2>
        </div>

        <p className="text-xs text-[var(--text-secondary)] mb-3 leading-relaxed font-medium">
          Review the requested action before allowing it once:
        </p>

        <div className="bg-[var(--bg-surface-subtle)] border border-[var(--border-default)] rounded-xl p-3.5 mb-5 font-mono text-xs text-[var(--text-primary)] break-words">
          {currentConf.message || 'No description provided.'}
        </div>

        {currentConf.approvalDetails?.software && (
          <dl className="mb-4 grid grid-cols-[auto_1fr] gap-x-3 gap-y-2 text-xs">
            {Object.entries({
              Software: currentConf.approvalDetails.software.name,
              Publisher: currentConf.approvalDetails.software.publisher || 'Unresolved',
              Version: currentConf.approvalDetails.software.version || 'Unknown',
              Edition: currentConf.approvalDetails.software.edition || 'Not specified',
              Action: currentConf.approvalDetails.software.operation,
              'Install mode': currentConf.approvalDetails.software.executionMode,
              Source: currentConf.approvalDetails.software.source,
              Architecture: currentConf.approvalDetails.software.architecture || 'Not specified',
              'Download size': currentConf.approvalDetails.software.size
                ? `${(currentConf.approvalDetails.software.size / 1048576).toFixed(1)} MB`
                : 'Unknown',
              Privileges:
                currentConf.approvalDetails.software.privileges || 'Unknown; Windows may prompt',
              License:
                currentConf.approvalDetails.software.license?.paid === true
                  ? 'A paid license is required. Purchase, account login and activation remain under your control.'
                  : currentConf.approvalDetails.software.license?.userAction ||
                    currentConf.approvalDetails.software.license?.description ||
                    (currentConf.approvalDetails.software.license?.required === false
                      ? 'No stated license requirement'
                      : "Review the publisher's license; purchase and activation remain your responsibility"),
              Reboot: currentConf.approvalDetails.software.reboot || 'Unknown',
              'SHA-256':
                currentConf.approvalDetails.software.sha256 || 'Will be checked after download',
            }).map(([label, value]) => (
              <React.Fragment key={label}>
                <dt className="text-[var(--text-muted)]">{label}</dt>
                <dd className="min-w-0 break-words text-[var(--text-primary)]">
                  {String(value || 'Unknown')}
                </dd>
              </React.Fragment>
            ))}
          </dl>
        )}
        {currentConf.approvalDetails && !currentConf.approvalDetails.software && (
          <p className="text-xs text-[var(--text-secondary)] mb-4 leading-relaxed">
            Action: {currentConf.approvalDetails.action}
            <br />
            Risk: Changes current system state
            <br />
            Reason: {currentConf.approvalDetails.reason}
          </p>
        )}

        {currentConf.renewalError && (
          <p className="text-xs text-[var(--status-danger)] mb-3">{currentConf.renewalError}</p>
        )}
        <button
          type="button"
          disabled={currentConf.renewing}
          onClick={() => renewConfirmation(currentConf.confirmationId)}
          className="text-xs text-[var(--accent-indigo)] underline mb-4 text-left disabled:opacity-50 cursor-pointer"
        >
          {currentConf.renewing ? 'Renewing request…' : 'Renew request for a fresh approval'}
        </button>
        <div className="flex justify-end gap-2.5">
          <button
            type="button"
            disabled={currentConf.renewing}
            onClick={() => resolveConfirmation(currentConf.confirmationId, false)}
            className="app-pill flex items-center px-4 py-2 rounded-xl text-xs font-semibold cursor-pointer"
          >
            <X size={14} className="mr-1.5" /> Cancel
          </button>
          <button
            type="button"
            disabled={currentConf.renewing}
            onClick={() => resolveConfirmation(currentConf.confirmationId, true)}
            className="flex items-center px-4 py-2 rounded-xl bg-red-600 hover:bg-red-500 text-white keep-white text-xs font-bold transition-colors shadow-md cursor-pointer"
          >
            <Check size={14} className="mr-1.5" /> Allow once
          </button>
        </div>
      </div>
    </div>
  );
}
