import React, { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import {
  Check,
  ChevronDown,
  Cpu,
  Eye,
  LoaderCircle,
  RefreshCw,
  Sparkles,
  Zap,
} from 'lucide-react';
import { useAppStore } from '../stores/useAppStore.js';

const EFFORTS = [
  { id: 'low', label: 'Fast', thinking: false, hint: 'Quick responses with lower latency' },
  { id: 'high', label: 'Thinking', thinking: true, hint: 'Deeper reasoning on thinking-capable models' },
];

const CONTEXTS = [
  { value: 32768, label: 'Auto' },
  { value: 4096, label: '4K' },
  { value: 8192, label: '8K' },
  { value: 16384, label: '16K' },
];

export const shortModelName = (id = '') => id.replace(/:latest$/, '');

const contextLabel = (value) =>
  CONTEXTS.find((option) => option.value === value)?.label ||
  `${Math.round((value || 8192) / 1024)}K`;

/**
 * Antigravity-style Model Selection pill (positioned top-left in the unified navbar,
 * matching Image 1's sleek model switcher). Lets the user switch between Auto smart routing
 * or any installed local Ollama model, adjust reasoning effort, and set context window.
 */
export default function ModelPicker({ placement = 'down' }) {
  const user = useAppStore((state) => state.user);
  const models = useAppStore((state) => state.models);
  const selectedModelId = useAppStore((state) => state.selectedModelId);
  const isModelsLoading = useAppStore((state) => state.isModelsLoading);
  const isGenerating = useAppStore((state) => state.isGenerating);
  const preferences = useAppStore((state) => state.modelPreferences);
  const fetchModels = useAppStore((state) => state.fetchModels);
  const fetchModelPreferences = useAppStore((state) => state.fetchModelPreferences);
  const saveModelPreferences = useAppStore((state) => state.saveModelPreferences);

  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const rootRef = useRef(null);

  useEffect(() => {
    if (user && !preferences) fetchModelPreferences().catch(() => {});
  }, [user, preferences, fetchModelPreferences]);

  useEffect(() => {
    if (!open) return undefined;
    const close = (event) => {
      if (
        event.type === 'keydown' ? event.key === 'Escape' : !rootRef.current?.contains(event.target)
      ) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', close);
    };
  }, [open]);

  const installed = models.filter((model) => model.installed !== false);
  const pinnedGeneral =
    preferences?.generalModel &&
    (!installed.length || installed.some((model) => model.id === preferences.generalModel))
      ? preferences.generalModel
      : '';
  const automatic = !pinnedGeneral;
  const modelId = pinnedGeneral || selectedModelId;
  const current = installed.find((model) => model.id === modelId);
  const effort = preferences?.thinking === false ? EFFORTS[0] : EFFORTS[1];
  const context = preferences?.contextWindow || 8192;
  const busy = saving || isModelsLoading || isGenerating;

  const save = async (patch) => {
    setError('');
    setSaving(true);
    try {
      await saveModelPreferences(patch);
    } catch (failure) {
      setError(failure.response?.data?.error || 'Could not save. Is Ollama running?');
    } finally {
      setSaving(false);
    }
  };

  const activeLabel = automatic
    ? 'Chanakya Auto'
    : shortModelName(pinnedGeneral || modelId || 'Local Model');

  const popoverPos =
    placement === 'up' ? 'bottom-full right-0 mb-2' : 'top-full left-0 mt-2';

  return (
    <div ref={rootRef} className="relative min-w-0">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        disabled={!user}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Model selection: ${activeLabel}`}
        title={`Model: ${activeLabel} · ${effort.label} · ${contextLabel(context)} context`}
        className="app-pill flex h-9 min-w-0 max-w-[230px] items-center gap-2 rounded-full px-3 text-xs font-semibold cursor-pointer disabled:opacity-40"
      >
        <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-[#4f6ef7] to-[#7c3aed] keep-white shadow-sm">
          {busy ? (
            <LoaderCircle size={11} className="animate-spin" />
          ) : (
            <Sparkles size={11} />
          )}
        </span>
        <span className="min-w-0 truncate">{activeLabel}</span>
        <span className="hidden rounded-full bg-[var(--app-surface-solid)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--app-muted)] sm:inline">
          {effort.label}
        </span>
        <ChevronDown
          size={13}
          className={`shrink-0 text-[var(--app-muted)] transition-transform ${open ? 'rotate-180' : ''}`}
          aria-hidden="true"
        />
      </button>

      <AnimatePresence>
        {open && (
          <motion.div
            role="menu"
            aria-label="Model selection"
            initial={{ opacity: 0, y: placement === 'up' ? 6 : -6, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: placement === 'up' ? 6 : -6, scale: 0.98 }}
            transition={{ duration: 0.14 }}
            className={`app-popover absolute ${popoverPos} z-50 w-80 max-w-[calc(100vw-1.5rem)] rounded-2xl p-3 text-xs`}
          >
            {/* Header */}
            <div className="flex items-center justify-between gap-2 px-1 pb-2 border-b border-[var(--app-border)]">
              <div className="flex items-center gap-1.5">
                <Cpu size={13} className="text-[var(--app-accent)]" />
                <span className="text-[11px] font-bold uppercase tracking-wider text-[var(--app-muted)]">
                  Model Selection
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                <span className="rounded-full bg-[var(--app-surface-soft)] px-2 py-0.5 text-[10px] font-medium text-[var(--app-muted)]">
                  {installed.length} local
                </span>
                <button
                  type="button"
                  onClick={() => {
                    fetchModels({ force: true });
                    fetchModelPreferences({ force: true }).catch(() => {});
                  }}
                  disabled={isModelsLoading}
                  title="Refresh installed Ollama models"
                  aria-label="Refresh installed models"
                  className="rounded-lg p-1 text-[var(--app-muted)] hover:bg-[var(--app-surface-hover)] hover:text-[var(--app-ink)] transition-colors cursor-pointer"
                >
                  <RefreshCw size={12} className={isModelsLoading ? 'animate-spin' : ''} />
                </button>
              </div>
            </div>

            {/* Model list */}
            <div className="mt-2 max-h-52 space-y-1 overflow-y-auto pr-0.5">
              {installed.length === 0 && (
                <div className="rounded-xl bg-[var(--app-surface-soft)] px-3 py-2.5 text-[11px] text-[var(--app-muted)]">
                  {isModelsLoading
                    ? 'Discovering local Ollama models…'
                    : 'No local models detected. Start Ollama to load models.'}
                </div>
              )}

              {installed.length > 0 && (
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={automatic}
                  disabled={saving}
                  onClick={() => {
                    if (!automatic) save({ generalModel: '' });
                    setOpen(false);
                  }}
                  className={`flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors cursor-pointer disabled:opacity-60 ${
                    automatic
                      ? 'bg-[#4f6ef7]/12 text-[var(--app-ink)] ring-1 ring-[#4f6ef7]/30'
                      : 'hover:bg-[var(--app-surface-hover)] text-[var(--app-ink-2)]'
                  }`}
                >
                  <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-gradient-to-br from-[#4f6ef7] to-[#7c3aed] keep-white">
                    <Sparkles size={13} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate font-semibold">Chanakya Auto</span>
                      <span className="rounded-full bg-[#4f6ef7]/15 px-1.5 py-0.2 text-[9px] font-bold text-[#4f6ef7]">
                        SMART
                      </span>
                    </div>
                    <div className="truncate text-[10.5px] text-[var(--app-muted)]">
                      Automatically picks the best local model per task
                    </div>
                  </div>
                  <Check
                    size={14}
                    className={`shrink-0 text-[#4f6ef7] ${automatic ? '' : 'invisible'}`}
                  />
                </button>
              )}

              {installed.map((model) => {
                const selected = !automatic && model.id === modelId;
                const caps = Array.isArray(model.capabilities) ? model.capabilities : [];
                return (
                  <button
                    key={model.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={selected}
                    disabled={saving}
                    onClick={() => {
                      if (automatic || model.id !== modelId) save({ generalModel: model.id });
                      setOpen(false);
                    }}
                    className={`flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors cursor-pointer disabled:opacity-60 ${
                      selected
                        ? 'bg-[#4f6ef7]/12 text-[var(--app-ink)] ring-1 ring-[#4f6ef7]/30'
                        : 'hover:bg-[var(--app-surface-hover)] text-[var(--app-ink-2)]'
                    }`}
                  >
                    <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[var(--app-surface-soft)] text-[var(--app-accent)]">
                      <Cpu size={13} />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate font-semibold">{shortModelName(model.id)}</span>
                        {model.parameterSize && model.parameterSize !== 'unknown' && (
                          <span className="shrink-0 rounded-md bg-[var(--app-surface-soft)] px-1.5 py-0.5 text-[9.5px] font-medium text-[var(--app-muted)]">
                            {model.parameterSize}
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-1 text-[10px] text-[var(--app-muted)]">
                        {caps.includes('vision') && (
                          <span className="inline-flex items-center gap-0.5 rounded bg-sky-500/10 px-1 text-sky-600 dark:text-sky-400">
                            <Eye size={9} /> Vision
                          </span>
                        )}
                        {caps.includes('thinking') && (
                          <span className="inline-flex items-center gap-0.5 rounded bg-violet-500/10 px-1 text-violet-600 dark:text-violet-400">
                            <Sparkles size={9} /> Thinking
                          </span>
                        )}
                        {!caps.includes('vision') && !caps.includes('thinking') && (
                          <span>Local Ollama model</span>
                        )}
                      </div>
                    </div>
                    <Check
                      size={14}
                      className={`shrink-0 text-[#4f6ef7] ${selected ? '' : 'invisible'}`}
                    />
                  </button>
                );
              })}
            </div>

            {/* Effort tier */}
            <div className="mt-3 border-t border-[var(--app-border)] pt-2.5">
              <div className="mb-1.5 flex items-center justify-between px-1">
                <span className="text-[10px] font-bold uppercase tracking-wider text-[var(--app-muted)]">
                  Reasoning Effort
                </span>
                <span className="text-[10px] text-[var(--app-faint)]">{effort.hint}</span>
              </div>
              <div className="grid grid-cols-2 gap-1 rounded-xl bg-[var(--app-surface-soft)] p-1">
                {EFFORTS.map((option) => {
                  const active = option.id === effort.id;
                  return (
                    <button
                      key={option.id}
                      type="button"
                      role="menuitemradio"
                      aria-checked={active}
                      disabled={saving}
                      onClick={() => !active && save({ thinking: option.thinking })}
                      className={`flex items-center justify-center gap-1.5 rounded-lg py-1.5 text-[11px] font-semibold transition-all cursor-pointer disabled:opacity-60 ${
                        active
                          ? 'bg-[#4f6ef7] keep-white shadow-sm'
                          : 'text-[var(--app-muted)] hover:text-[var(--app-ink)]'
                      }`}
                    >
                      {option.id === 'low' ? <Zap size={11} /> : <Sparkles size={11} />}
                      {option.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Context window */}
            <div className="mt-2.5">
              <div className="mb-1.5 flex items-center justify-between px-1">
                <span className="text-[10px] font-bold uppercase tracking-wider text-[var(--app-muted)]">
                  Context Window
                </span>
                <span className="text-[10px] text-[var(--app-faint)]">
                  {context === 32768 ? 'Dynamic max' : `${context.toLocaleString()} tokens`}
                </span>
              </div>
              <div className="grid grid-cols-4 gap-1 rounded-xl bg-[var(--app-surface-soft)] p-1">
                {CONTEXTS.map((option) => {
                  const active = option.value === context;
                  const tooBig =
                    option.value !== 32768 &&
                    current?.contextWindow &&
                    option.value > current.contextWindow;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      role="menuitemradio"
                      aria-checked={active}
                      disabled={saving || tooBig}
                      onClick={() => !active && save({ contextWindow: option.value })}
                      className={`rounded-lg py-1 text-[11px] font-semibold transition-all cursor-pointer disabled:opacity-35 ${
                        active
                          ? 'bg-[#4f6ef7] keep-white shadow-sm'
                          : 'text-[var(--app-muted)] hover:text-[var(--app-ink)]'
                      }`}
                    >
                      {option.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {error && (
              <p role="alert" className="mt-2 px-1 text-[10.5px] text-red-500">
                {error}
              </p>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
