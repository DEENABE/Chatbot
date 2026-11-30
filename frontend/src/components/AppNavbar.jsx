import React, { useEffect } from 'react';
import { ChevronDown, MessageSquare, Moon, MoveHorizontal, PanelLeftOpen, Sun } from 'lucide-react';
import { useAppStore } from '../stores/useAppStore.js';
import { useNavStore } from '../stores/useNavStore.js';
import ModelPicker from '../chat/ModelPicker.jsx';
import TokenUsageIndicator from '../chat/TokenUsageIndicator.jsx';
import WindowControls from './WindowControls.jsx';

const PAGE_LABELS = {
  chat: '',
  prompts: 'Prompt Generator',
  coding: 'Coding Studio',
  translator: 'Translator',
  workspace: {
    files: 'Files',
    coding: 'Coding',
    knowledge: 'Knowledge Library',
    memories: 'Memories & Self-Learning',
    translator: 'Translator',
    apps: 'Apps',
    diagnostics: 'System Diagnostics',
  },
  history: 'Chat History',
  settings: 'Settings',
};

/**
 * Top navbar shown on every page (Chat, Coding, Translator, Workspace, History, Settings):
 * - Left: sidebar toggle (when collapsed) + model picker + page breadcrumb
 * - Right: agent picker (chat), live token-usage ring, light / dark switch and, in the
 *   desktop app, the window controls. Dragging an empty part of the bar moves the window.
 */
export default function AppNavbar({ sidebarOpen, onToggleSidebar }) {
  const tab = useNavStore((state) => state.tab);
  const workspaceTab = useNavStore((state) => state.workspaceTab);
  const setTab = useNavStore((state) => state.setTab);

  const settings = useAppStore((state) => state.settings);
  const toggleTheme = useAppStore((state) => state.toggleTheme);
  const fetchModels = useAppStore((state) => state.fetchModels);
  const modelsCount = useAppStore((state) => state.models.length);
  const windowMode = useAppStore((state) => state.windowMode);
  const transcriptWidth = useAppStore((state) => state.transcriptWidth);
  const setTranscriptWidth = useAppStore((state) => state.setTranscriptWidth);

  useEffect(() => {
    if (modelsCount === 0) fetchModels?.();
  }, [modelsCount, fetchModels]);

  const isDark = settings.theme === 'dark';
  const sectionLabel =
    tab === 'workspace'
      ? PAGE_LABELS.workspace[workspaceTab] || 'Workspace'
      : PAGE_LABELS[tab] || '';

  // Electron: the bar doubles as the window's drag handle (not in full screen).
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
      {/* Left: Sidebar expand (when collapsed) + Model Picker pill + breadcrumb */}
      <div className="flex min-w-0 items-center gap-2">
        {!sidebarOpen && (
          <button
            type="button"
            onClick={onToggleSidebar}
            aria-label="Open sidebar"
            title="Open sidebar"
            className="app-pill flex h-9 w-9 shrink-0 items-center justify-center rounded-full cursor-pointer"
          >
            <PanelLeftOpen size={16} />
          </button>
        )}

        <ModelPicker placement="down" />

        {sectionLabel && (
          <div className="hidden items-center gap-1.5 md:flex">
            <span className="text-[var(--app-faint)]">/</span>
            <span className="truncate text-xs font-semibold text-[var(--app-ink-2)]">
              {sectionLabel}
            </span>
            <button
              type="button"
              onClick={() => setTab('chat')}
              className="app-pill ml-1 inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium cursor-pointer"
            >
              <MessageSquare size={11} />
              Chat
            </button>
          </div>
        )}
      </div>

      {/* Right: transcript width, live token usage ring, light / dark switch, window controls */}
      <div className="flex shrink-0 items-center gap-2">
        {tab === 'chat' && (
          <label className="relative flex items-center">
            <span className="sr-only">Transcript width</span>
            <MoveHorizontal
              size={13}
              className="pointer-events-none absolute left-3 text-[var(--app-muted)]"
            />
            <select
              value={transcriptWidth}
              onChange={(event) => setTranscriptWidth(event.target.value)}
              className="app-pill h-9 cursor-pointer appearance-none rounded-full pl-8 pr-8 text-[12px] font-medium"
              title="Transcript width: Wide, Normal, or Narrow"
              aria-label="Transcript width"
            >
              <option value="wide">Wide</option>
              <option value="normal">Normal</option>
              <option value="narrow">Narrow</option>
            </select>
            <ChevronDown
              size={14}
              className="pointer-events-none absolute right-2.5 text-[var(--app-muted)]"
            />
          </label>
        )}

        <TokenUsageIndicator />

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
                ? 'bg-[#4f6ef7] keep-white shadow-sm'
                : 'text-[var(--app-muted)] hover:text-[var(--app-ink)]'
            }`}
          >
            <Sun size={14} />
          </span>
          <span
            className={`flex h-7 w-7 items-center justify-center rounded-full transition-all ${
              isDark
                ? 'bg-[#6366f1] keep-white shadow-sm'
                : 'text-[var(--app-muted)] hover:text-[var(--app-ink)]'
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
