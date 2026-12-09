import React, { useEffect } from 'react';
import {
  Bot,
  ChevronDown,
  ChevronLeft,
  Layers,
  MessageSquare,
  Moon,
  MoveHorizontal,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Sun,
} from 'lucide-react';
import { useAppStore } from '../stores/useAppStore.js';
import { useNavStore } from '../stores/useNavStore.js';
import ModelPicker from '../chat/ModelPicker.jsx';
import TokenUsageIndicator from '../chat/TokenUsageIndicator.jsx';
import WindowControls from './WindowControls.jsx';

const PAGE_LABELS = {
  chat: '',
  agents: 'AI Agents',
  prompts: 'Prompt Generator',
  coding: 'Coding Agent',
  translator: 'Translator',
  reports: 'Enterprise Dashboard',
  workspace: {
    files: 'Projects & Files',
    coding: 'Coding Agent',
    knowledge: 'Knowledge Base (RAG)',
    memories: 'Memories & Self-Learning',
    translator: 'Translator',
    tasks: 'Automation & Tasks',
    apps: 'App Permissions',
    diagnostics: 'System Diagnostics',
  },
  history: 'Chat History',
  settings: 'Settings',
};

const MODE_PILLS = [
  { id: 'chat', label: 'Chat', icon: MessageSquare },
  { id: 'agents', label: 'Agents', icon: Bot },
  { id: 'workspace', label: 'Workspace', icon: Layers },
];

/**
 * Cosmic Indigo Top Navbar:
 * - Left: sidebar expand + breadcrumb or ModelPicker
 * - Center: Chat | Agents | Workspace segmented mode switcher
 * - Right: 100% Offline pill, transcript width, token ring, inspector toggle, theme switch, window controls
 */
export default function AppNavbar({ sidebarOpen, onToggleSidebar }) {
  const tab = useNavStore((state) => state.tab);
  const workspaceTab = useNavStore((state) => state.workspaceTab);
  const setTab = useNavStore((state) => state.setTab);
  const contextPanelOpen = useNavStore((state) => state.contextPanelOpen);
  const toggleContextPanel = useNavStore((state) => state.toggleContextPanel);

  const settings = useAppStore((state) => state.settings);
  const toggleTheme = useAppStore((state) => state.toggleTheme);
  const fetchModels = useAppStore((state) => state.fetchModels);
  const modelsCount = useAppStore((state) => state.models.length);
  const windowMode = useAppStore((state) => state.windowMode);
  const transcriptWidth = useAppStore((state) => state.transcriptWidth);
  const setTranscriptWidth = useAppStore((state) => state.setTranscriptWidth);
  const activeToolExecutions = useAppStore((state) => state.activeToolExecutions);
  const activeChatId = useAppStore((state) => state.activeChatId);
  const activeMessagesCount = useAppStore((state) => state.activeMessages.length);

  useEffect(() => {
    if (modelsCount === 0) fetchModels?.();
  }, [modelsCount, fetchModels]);

  const isDark = settings.theme === 'dark';
  const sectionLabel =
    tab === 'workspace'
      ? PAGE_LABELS.workspace[workspaceTab] || 'Workspace'
      : PAGE_LABELS[tab] || '';
  const isWelcomeChat = tab === 'chat' && !activeChatId && activeMessagesCount === 0;

  const activeMode =
    tab === 'chat'
      ? 'chat'
      : tab === 'agents' || tab === 'coding'
        ? 'agents'
        : tab === 'workspace'
          ? 'workspace'
          : null;

  const startDrag = (event) => {
    if (
      windowMode === 'full' ||
      !window.electronAPI?.dragStart ||
      event.target.closest('select, button, input, a, [role="dialog"]')
    )
      return;
    window.electronAPI.dragStart();
    const onMove = () => window.electronAPI.dragMove();
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      window.electronAPI.dragEnd();
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  return (
    <header
      onMouseDown={startDrag}
      className={`app-navbar relative z-30 flex h-14 shrink-0 items-center justify-between gap-2 px-3 sm:px-5 select-none ${
        window.electronAPI && windowMode !== 'full' ? 'cursor-move' : ''
      }`}
    >
      {/* Left: Sidebar expand + Breadcrumb / Model Picker */}
      <div className="flex min-w-0 items-center gap-2">
        {!sidebarOpen && (
          <button
            type="button"
            onClick={onToggleSidebar}
            aria-label="Open sidebar"
            title="Open sidebar (Ctrl+B)"
            className="app-pill flex h-9 w-9 shrink-0 items-center justify-center rounded-full cursor-pointer"
          >
            <PanelLeftOpen size={16} />
          </button>
        )}

        {sectionLabel ? (
          <div className="flex min-w-0 items-center gap-2">
            <button
              type="button"
              onClick={() => setTab('chat')}
              title="Back to Chat"
              className="app-pill inline-flex h-8 items-center gap-1 rounded-full px-2.5 text-xs font-semibold cursor-pointer"
            >
              <ChevronLeft size={14} />
              <span className="truncate">{sectionLabel}</span>
            </button>
            <div className="hidden xl:block">
              <ModelPicker placement="down" />
            </div>
          </div>
        ) : (
          <ModelPicker placement="down" />
        )}
      </div>

      {/* Center: Segmented Mode Switcher (Chat | Agents | Workspace) */}
      <nav
        aria-label="Primary workspace modes"
        className="hidden lg:flex items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] p-1"
      >
        {MODE_PILLS.map((pill) => {
          const Icon = pill.icon;
          const isActive = activeMode === pill.id;
          return (
            <button
              key={pill.id}
              type="button"
              aria-current={isActive ? 'page' : undefined}
              onClick={() => setTab(pill.id)}
              className={`inline-flex h-7 items-center gap-1.5 rounded-full px-3.5 text-[11.5px] font-semibold transition-all cursor-pointer ${
                isActive
                  ? 'ch-btn-gradient shadow-sm'
                  : 'text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]'
              }`}
            >
              <Icon size={12.5} />
              <span>{pill.label}</span>
            </button>
          );
        })}
      </nav>

      {/* Right: 100% Offline Status, Width, Token Usage, Inspector, Theme Switch, Window Controls */}
      <div className="flex shrink-0 items-center gap-2">
        <span
          className="ch-offline-badge hidden md:inline-flex"
          title="All models, documents, and memories run 100% locally on this computer"
        >
          <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 shadow-[0_0_8px_#34d399]" />
          <span>100% Offline</span>
        </span>

        {tab === 'chat' && !isWelcomeChat && (
          <label className="relative hidden items-center sm:flex">
            <span className="sr-only">Transcript width</span>
            <MoveHorizontal
              size={13}
              className="pointer-events-none absolute left-3 text-[var(--text-muted)]"
            />
            <select
              value={transcriptWidth}
              onChange={(event) => setTranscriptWidth(event.target.value)}
              className="app-pill h-9 cursor-pointer appearance-none rounded-full pl-8 pr-8 text-[12px] font-medium"
              title="Reading width: Wide, Normal, or Narrow"
              aria-label="Transcript width"
            >
              <option value="wide">Wide</option>
              <option value="normal">Normal</option>
              <option value="narrow">Narrow</option>
            </select>
            <ChevronDown
              size={14}
              className="pointer-events-none absolute right-2.5 text-[var(--text-muted)]"
            />
          </label>
        )}

        <TokenUsageIndicator />

        <button
          type="button"
          onClick={toggleContextPanel}
          aria-pressed={contextPanelOpen}
          aria-label={contextPanelOpen ? 'Hide inspector panel' : 'Open inspector panel'}
          title={contextPanelOpen ? 'Hide inspector (Ctrl+\\)' : 'Open inspector (Ctrl+\\)'}
          className={`relative flex h-9 w-9 items-center justify-center rounded-full cursor-pointer transition-all ${
            contextPanelOpen ? 'app-pill-active text-[var(--accent-indigo-hover)]' : 'app-pill'
          }`}
        >
          {contextPanelOpen ? <PanelRightClose size={15} /> : <PanelRightOpen size={15} />}
          {activeToolExecutions > 0 && (
            <span
              className="absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-[var(--accent-cyan)] animate-pulse"
              aria-hidden="true"
            />
          )}
        </button>

        <button
          type="button"
          onClick={toggleTheme}
          role="switch"
          aria-checked={isDark}
          aria-label={isDark ? 'Switch to light mode' : 'Switch to dark mode'}
          title={isDark ? 'Switch to light mode' : 'Switch to dark mode'}
          className="app-pill flex h-9 items-center gap-1 rounded-full p-1 cursor-pointer"
        >
          <span
            className={`flex h-7 w-7 items-center justify-center rounded-full transition-all ${
              !isDark
                ? 'ch-btn-gradient shadow-xs'
                : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
            }`}
          >
            <Sun size={14} />
          </span>
          <span
            className={`flex h-7 w-7 items-center justify-center rounded-full transition-all ${
              isDark
                ? 'ch-btn-gradient shadow-xs'
                : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
            }`}
          >
            <Moon size={14} />
          </span>
        </button>

        {window.electronAPI && (
          <div className="ml-1 flex items-center">
            <WindowControls />
          </div>
        )}
      </div>
    </header>
  );
}
