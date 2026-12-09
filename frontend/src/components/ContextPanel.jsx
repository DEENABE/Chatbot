import React, { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  BookOpen,
  Cpu,
  FileText,
  FolderOpen,
  Gauge,
  Layers,
  Paperclip,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { useAppStore } from '../stores/useAppStore.js';
import { useNavStore } from '../stores/useNavStore.js';
import * as apiService from '../services/api.js';
import { parseMetadata } from '../utils/attachments.js';
import { shortModelName, getModelThinkingLevel } from '../chat/ModelPicker.jsx';
import { percentValue } from '../utils/metricsDisplay.js';
import TaskMonitor from '../tasks/TaskMonitor.jsx';

const TABS = [
  { id: 'context', label: 'Context', icon: Layers },
  { id: 'models', label: 'Models', icon: Cpu },
  { id: 'activity', label: 'Activity', icon: Activity },
];

function ContextInspectorTab() {
  const activeChatId = useAppStore((state) => state.activeChatId);
  const conversations = useAppStore((state) => state.conversations);
  const activeMessages = useAppStore((state) => state.activeMessages);
  const pendingAttachments = useAppStore((state) => state.pendingAttachments);
  const documents = useAppStore((state) => state.documents);
  const modelPreferences = useAppStore((state) => state.modelPreferences);
  const selectedModelId = useAppStore((state) => state.selectedModelId);
  const openWorkspace = useNavStore((state) => state.openWorkspace);
  const [activeWorkspace, setActiveWorkspace] = useState(null);

  useEffect(() => {
    let alive = true;
    apiService.workspaces
      .get()
      .then((res) => {
        if (!alive) return;
        const list = res?.data?.workspaces || [];
        setActiveWorkspace(list.find((w) => w.active) || null);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  const currentChat = useMemo(
    () => conversations.find((c) => c.id === activeChatId) || null,
    [conversations, activeChatId],
  );

  const latestSources = useMemo(() => {
    const lastAssistant = [...activeMessages].reverse().find((m) => m.role === 'assistant');
    if (!lastAssistant) return [];
    return parseMetadata(lastAssistant.sources) || [];
  }, [activeMessages]);

  const activeModel = modelPreferences?.generalModel
    ? shortModelName(modelPreferences.generalModel)
    : selectedModelId
      ? `Auto (${shortModelName(selectedModelId)})`
      : 'Chanakya Auto';
  const level = getModelThinkingLevel(
    modelPreferences,
    modelPreferences?.generalModel || 'auto',
  );

  return (
    <div className="space-y-4 p-4 text-xs">
      {/* Conversation Summary */}
      <div className="ch-surface rounded-[var(--radius-md)] p-3 space-y-2">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[10.5px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
            Session
          </span>
          <span className="rounded-full bg-[var(--accent-indigo-soft)] px-2 py-0.5 text-[10px] font-semibold capitalize text-[var(--accent-indigo)]">
            {level} think
          </span>
        </div>
        <div className="truncate font-semibold text-[var(--text-primary)]">
          {currentChat?.title || (activeMessages.length ? 'Current conversation' : 'New conversation')}
        </div>
        <div className="flex flex-wrap items-center gap-2 text-[11px] text-[var(--text-muted)]">
          <span>{activeMessages.length} turns</span>
          <span>·</span>
          <span className="truncate">{activeModel}</span>
        </div>
      </div>

      {/* Active Workspace */}
      <div className="ch-surface rounded-[var(--radius-md)] p-3 space-y-2">
        <div className="flex items-center justify-between gap-2">
          <span className="flex items-center gap-1.5 text-[10.5px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
            <FolderOpen size={12} className="text-[var(--accent-bronze)]" />
            Project Workspace
          </span>
          <button
            type="button"
            onClick={() => openWorkspace('files')}
            className="text-[11px] font-semibold text-[var(--accent-indigo)] hover:underline cursor-pointer"
          >
            Manage
          </button>
        </div>
        {activeWorkspace ? (
          <div>
            <div className="truncate font-semibold text-[var(--text-primary)]">
              {activeWorkspace.name}
            </div>
            <div className="mt-0.5 truncate text-[10.5px] text-[var(--text-muted)]" title={activeWorkspace.root}>
              {activeWorkspace.root}
            </div>
          </div>
        ) : (
          <p className="text-[11px] text-[var(--text-muted)]">No active project folder linked.</p>
        )}
      </div>

      {/* Knowledge Base */}
      <div className="ch-surface rounded-[var(--radius-md)] p-3 space-y-2">
        <div className="flex items-center justify-between gap-2">
          <span className="flex items-center gap-1.5 text-[10.5px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
            <BookOpen size={12} className="text-[var(--accent-indigo)]" />
            Knowledge Library
          </span>
          <button
            type="button"
            onClick={() => openWorkspace('knowledge')}
            className="text-[11px] font-semibold text-[var(--accent-indigo)] hover:underline cursor-pointer"
          >
            Open ({documents.length})
          </button>
        </div>
        <p className="text-[11px] text-[var(--text-muted)]">
          {documents.length > 0
            ? `${documents.length} indexed document${documents.length === 1 ? '' : 's'} available across chats.`
            : 'Upload PDFs, Word, Excel, or folders to Library for persistent RAG.'}
        </p>
      </div>

      {/* Staged Attachments */}
      {pendingAttachments.length > 0 && (
        <div className="ch-surface rounded-[var(--radius-md)] p-3 space-y-2">
          <span className="flex items-center gap-1.5 text-[10.5px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
            <Paperclip size={12} />
            Staged Files ({pendingAttachments.length})
          </span>
          <ul className="space-y-1">
            {pendingAttachments.map((file) => (
              <li
                key={file.clientId}
                className="flex items-center gap-2 truncate text-[11px] text-[var(--text-secondary)]"
              >
                <FileText size={11} className="shrink-0 text-[var(--text-muted)]" />
                <span className="truncate">{file.name}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Latest Answer Sources */}
      {latestSources.length > 0 && (
        <div className="ch-surface rounded-[var(--radius-md)] p-3 space-y-2">
          <span className="flex items-center gap-1.5 text-[10.5px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
            <Sparkles size={12} className="text-[var(--accent-bronze)]" />
            Latest Citations ({latestSources.length})
          </span>
          <ul className="space-y-1.5">
            {latestSources.slice(0, 8).map((src, idx) => (
              <li
                key={idx}
                className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-2.5 py-1.5 text-[11px]"
              >
                <div className="truncate font-medium text-[var(--text-primary)]">
                  {src.filename || 'Document source'}
                </div>
                {(src.page || src.chunk) && (
                  <div className="text-[10px] text-[var(--text-muted)]">
                    {src.page ? `Page ${src.page}` : `Chunk ${src.chunk}`}
                  </div>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function ModelsInspectorTab() {
  const models = useAppStore((state) => state.models);
  const modelPreferences = useAppStore((state) => state.modelPreferences);
  const metrics = useAppStore((state) => state.metrics);
  const fetchMetrics = useAppStore((state) => state.fetchMetrics);
  const fetchModels = useAppStore((state) => state.fetchModels);
  const openSettings = useNavStore((state) => state.openSettings);

  const [loadedModels, setLoadedModels] = useState([]);
  const [loadingLoaded, setLoadingLoaded] = useState(false);
  const [unloading, setUnloading] = useState(false);

  const loadRunningModels = async () => {
    setLoadingLoaded(true);
    try {
      const res = await apiService.models.loaded();
      setLoadedModels(res?.data?.models || []);
    } catch {
      setLoadedModels([]);
    } finally {
      setLoadingLoaded(false);
    }
  };

  useEffect(() => {
    loadRunningModels();
    fetchMetrics();
    const timer = setInterval(() => {
      if (!document.hidden) fetchMetrics();
    }, 3000);
    return () => clearInterval(timer);
  }, [fetchMetrics]);

  const handleUnload = async () => {
    setUnloading(true);
    try {
      await apiService.models.unload();
      await loadRunningModels();
    } finally {
      setUnloading(false);
    }
  };

  const installed = models.filter((m) => m.installed !== false);

  return (
    <div className="space-y-4 p-4 text-xs">
      {/* Live Resource Summary */}
      <div className="ch-surface rounded-[var(--radius-md)] p-3 space-y-2.5">
        <div className="flex items-center justify-between">
          <span className="flex items-center gap-1.5 text-[10.5px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
            <Gauge size={12} className="text-[var(--accent-indigo)]" />
            Local Compute
          </span>
          <button
            type="button"
            onClick={() => openSettings('models')}
            className="inline-flex items-center gap-1 text-[11px] font-semibold text-[var(--accent-indigo)] hover:underline cursor-pointer"
          >
            <SlidersHorizontal size={11} />
            Manage
          </button>
        </div>
        <div className="grid grid-cols-3 gap-2">
          <div className="rounded-lg bg-[var(--bg-surface-subtle)] p-2">
            <div className="text-[10px] text-[var(--text-muted)]">CPU</div>
            <div className="mt-0.5 font-mono text-xs font-bold text-[var(--text-primary)]">
              {percentValue(metrics.cpu)}
            </div>
          </div>
          <div className="rounded-lg bg-[var(--bg-surface-subtle)] p-2">
            <div className="text-[10px] text-[var(--text-muted)]">RAM</div>
            <div className="mt-0.5 font-mono text-xs font-bold text-[var(--text-primary)]">
              {percentValue(metrics.ram)}
            </div>
          </div>
          <div className="rounded-lg bg-[var(--bg-surface-subtle)] p-2">
            <div className="text-[10px] text-[var(--text-muted)]">GPU</div>
            <div className="mt-0.5 font-mono text-xs font-bold text-[var(--text-primary)]">
              {percentValue(metrics.gpu)}
            </div>
          </div>
        </div>
      </div>

      {/* Loaded in Memory */}
      <div className="ch-surface rounded-[var(--radius-md)] p-3 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[10.5px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
            Active in Memory ({loadedModels.length})
          </span>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={loadRunningModels}
              disabled={loadingLoaded}
              aria-label="Refresh loaded models"
              className="rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              <RefreshCw size={12} className={loadingLoaded ? 'animate-spin' : ''} />
            </button>
            {loadedModels.length > 0 && (
              <button
                type="button"
                onClick={handleUnload}
                disabled={unloading}
                className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[10.5px] font-semibold text-[var(--status-danger)] hover:bg-[var(--status-danger-soft)] cursor-pointer"
              >
                <Trash2 size={11} />
                {unloading ? 'Freeing…' : 'Unload'}
              </button>
            )}
          </div>
        </div>

        {loadedModels.length === 0 ? (
          <p className="text-[11px] text-[var(--text-muted)]">
            No models currently resident in RAM/VRAM.
          </p>
        ) : (
          <ul className="space-y-1.5">
            {loadedModels.map((item, idx) => (
              <li
                key={item.name || idx}
                className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-2.5 py-1.5"
              >
                <span className="truncate font-medium text-[var(--text-primary)]">
                  {shortModelName(item.name || item.model || '')}
                </span>
                <span className="shrink-0 rounded-full bg-[var(--status-success-soft)] px-2 py-0.5 text-[9.5px] font-semibold text-[var(--status-success)]">
                  Loaded
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* Installed Ollama Models */}
      <div className="ch-surface rounded-[var(--radius-md)] p-3 space-y-2">
        <div className="flex items-center justify-between">
          <span className="text-[10.5px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
            Installed ({installed.length})
          </span>
          <button
            type="button"
            onClick={() => fetchModels({ force: true })}
            className="text-[11px] font-medium text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
          >
            Refresh
          </button>
        </div>
        <ul className="max-h-56 space-y-1 overflow-y-auto pr-1">
          {installed.map((m) => {
            const isPinned = modelPreferences?.generalModel === m.id;
            return (
              <li
                key={m.id}
                className={`flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-[11px] ${
                  isPinned
                    ? 'bg-[var(--accent-indigo-soft)] font-semibold text-[var(--text-primary)]'
                    : 'text-[var(--text-secondary)]'
                }`}
              >
                <span className="truncate">{shortModelName(m.id)}</span>
                {m.parameterSize && m.parameterSize !== 'unknown' && (
                  <span className="shrink-0 text-[10px] text-[var(--text-muted)]">
                    {m.parameterSize}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}

/**
 * Optional collapsible right-hand contextual inspector drawer.
 */
export default function ContextPanel() {
  const contextPanelTab = useNavStore((state) => state.contextPanelTab);
  const setContextPanelTab = useNavStore((state) => state.setContextPanelTab);
  const setContextPanelOpen = useNavStore((state) => state.setContextPanelOpen);

  return (
    <aside
      aria-label="Contextual inspector"
      className="ch-glass relative z-20 flex h-full w-80 max-w-[88vw] shrink-0 flex-col border-l border-[var(--border-subtle)] select-none max-[1100px]:absolute max-[1100px]:right-0 max-[1100px]:top-0 max-[1100px]:bottom-0 max-[1100px]:shadow-2xl"
    >
      {/* Header + Tabs */}
      <div className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3">
        <div role="tablist" aria-label="Inspector sections" className="flex items-center gap-1">
          {TABS.map((item) => {
            const Icon = item.icon;
            const active = contextPanelTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setContextPanelTab(item.id)}
                className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11.5px] font-semibold transition-all cursor-pointer ${
                  active
                    ? 'app-pill-active text-[var(--accent-indigo)]'
                    : 'text-[var(--text-muted)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]'
                }`}
              >
                <Icon size={12} />
                {item.label}
              </button>
            );
          })}
        </div>

        <button
          type="button"
          onClick={() => setContextPanelOpen(false)}
          aria-label="Close inspector"
          title="Close inspector (Ctrl+\\)"
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[var(--text-muted)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
        >
          <X size={14} />
        </button>
      </div>

      {/* Body */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {contextPanelTab === 'context' ? (
          <ContextInspectorTab />
        ) : contextPanelTab === 'models' ? (
          <ModelsInspectorTab />
        ) : (
          <TaskMonitor />
        )}
      </div>
    </aside>
  );
}
