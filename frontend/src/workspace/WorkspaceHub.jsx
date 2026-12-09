import React, { Suspense } from 'react';
import {
  Activity,
  Brain,
  Code2,
  FolderOpen,
  Info,
  Languages,
  Library,
  ListChecks,
  ShieldCheck,
} from 'lucide-react';
import { useNavStore } from '../stores/useNavStore.js';
import ChatArea from '../chat/ChatArea.jsx';
import DiagnosticLog from '../settings/DiagnosticLog.jsx';

const CodingPanel = React.lazy(() => import('../coding/CodingPanel.jsx'));

const SECTIONS = [
  { id: 'files', label: 'Projects & Files', icon: FolderOpen, panel: 'workspace' },
  { id: 'coding', label: 'Coding Agent', icon: Code2 },
  { id: 'knowledge', label: 'Documents', icon: Library, panel: 'documents' },
  { id: 'memories', label: 'Memories & Learning', icon: Brain, panel: 'memories' },
  { id: 'translator', label: 'Translator', icon: Languages, panel: 'translator' },
  { id: 'tasks', label: 'Automation & Tasks', icon: ListChecks, panel: 'tasks' },
  { id: 'apps', label: 'Apps', icon: ShieldCheck, panel: 'apps' },
  { id: 'diagnostics', label: 'Diagnostics', icon: Activity, panel: 'diagnostics' },
];

export default function WorkspaceHub() {
  const workspaceTab = useNavStore((state) => state.workspaceTab);
  const setWorkspaceTab = useNavStore((state) => state.setWorkspaceTab);
  const section = SECTIONS.find((item) => item.id === workspaceTab) || SECTIONS[0];

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div
        role="tablist"
        aria-label="Workspace sections"
        className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-glass)] px-4 py-2.5"
      >
        {SECTIONS.map((item) => {
          const Icon = item.icon;
          const active = item.id === section.id;
          return (
            <button
              key={item.id}
              type="button"
              role="tab"
              id={`workspace-tab-${item.id}`}
              aria-selected={active}
              aria-controls="workspace-panel"
              onClick={() => setWorkspaceTab(item.id)}
              className={`flex shrink-0 items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-semibold transition-all cursor-pointer ${
                active ? 'app-pill-active text-[var(--accent-indigo)]' : 'app-pill'
              }`}
            >
              <Icon size={13} />
              {item.label}
            </button>
          );
        })}
      </div>

      <div
        id="workspace-panel"
        role="tabpanel"
        aria-labelledby={`workspace-tab-${section.id}`}
        className="flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        {section.id === 'knowledge' && (
          <div className="ch-surface mx-4 mt-3 flex shrink-0 items-start gap-2 rounded-[var(--radius-md)] px-3.5 py-2.5 text-[11.5px] leading-4 text-[var(--text-muted)]">
            <Info size={14} className="mt-0.5 shrink-0 text-[var(--accent-bronze)]" />
            <span>
              Documents in the Knowledge Library are available across all chats. Files uploaded via{' '}
              <strong>+</strong> inside a chat stay scoped to that conversation.
            </span>
          </div>
        )}
        {section.id === 'coding' ? (
          <Suspense
            fallback={<p className="p-4 text-xs text-[var(--text-muted)]">Loading Coding Agent…</p>}
          >
            <CodingPanel />
          </Suspense>
        ) : section.id === 'diagnostics' ? (
          <div className="min-h-0 flex-1 overflow-y-auto">
            <ChatArea activeTab="diagnostics" />
            <DiagnosticLog />
          </div>
        ) : (
          <div className="min-h-0 flex-1 overflow-hidden">
            <ChatArea activeTab={section.panel} />
          </div>
        )}
      </div>
    </div>
  );
}
