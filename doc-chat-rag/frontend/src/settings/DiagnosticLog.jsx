import React from 'react';
import { FileCode2 } from 'lucide-react';
import { useAppStore } from '../stores/useAppStore.js';
import { redactDiagnostics } from '../utils/diagnostics.js';

export default function DiagnosticLog({ embedded = false }) {
  const messages = useAppStore((state) => state.activeMessages);
  const tools = messages.filter((message) => message.role === 'tool');

  return (
    <div className={embedded ? 'mt-4 w-full' : 'mx-auto mb-8 w-full max-w-6xl px-4 sm:px-6'}>
      <div className="ch-cosmic-card rounded-2xl p-5 text-xs text-[var(--text-muted)]">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <span
              className="flex h-7 w-7 items-center justify-center rounded-lg"
              style={{
                background: 'rgba(56, 189, 248, 0.14)',
                border: '1px solid rgba(56, 189, 248, 0.28)',
              }}
            >
              <FileCode2 size={14.5} className="text-sky-400" />
            </span>
            <div>
              <h3 className="text-[13.5px] font-bold text-[var(--text-primary)]">
                Current Conversation Diagnostics
              </h3>
              <p className="text-[11px] text-[var(--text-muted)]">
                Redacted tool call payloads for local troubleshooting (credentials and tokens are
                automatically masked).
              </p>
            </div>
          </div>
          <span className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-2.5 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
            {tools.length} {tools.length === 1 ? 'trace' : 'traces'}
          </span>
        </div>

        {tools.length ? (
          <div className="mt-3 space-y-2">
            {tools.map((message) => {
              let value;
              try {
                value = JSON.parse(message.content);
              } catch {
                value = message.content;
              }
              return (
                <details
                  key={message.id}
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] p-2.5"
                >
                  <summary className="cursor-pointer font-semibold text-[var(--text-primary)]">
                    {message.tool_name || 'Tool response'}
                  </summary>
                  <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-[var(--bg-code)] p-3 font-mono text-[11px] text-[var(--text-secondary)]">
                    {typeof value === 'string'
                      ? redactDiagnostics(value)
                      : JSON.stringify(redactDiagnostics(value), null, 2)}
                  </pre>
                </details>
              );
            })}
          </div>
        ) : (
          <div className="mt-3 rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-3.5 py-2.5 text-[11.5px] text-[var(--text-faint)]">
            No tool responses recorded in the active conversation.
          </div>
        )}
      </div>
    </div>
  );
}
