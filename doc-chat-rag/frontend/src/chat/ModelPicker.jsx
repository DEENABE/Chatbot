import React, { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import {
  Brain,
  Check,
  ChevronDown,
  Cpu,
  Eye,
  Gauge,
  LoaderCircle,
  RefreshCw,
  Sparkles,
  Zap,
} from 'lucide-react';
import { useAppStore } from '../stores/useAppStore.js';

const AUTO_MODEL_KEY = 'auto';

const THINKING_LEVELS = [
  {
    id: 'low',
    label: 'Low',
    short: 'Low',
    tiny: 'L',
    thinking: false,
    hint: 'Fast & direct · minimal CPU',
    effectNative: 'Hidden thinking off · concise direct reply · single fast model',
    effectGuided: 'Concise direct prompt · compact token budget · lower latency',
    pillClass: 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-400',
    activeClass: 'bg-emerald-600 keep-white shadow-sm',
    miniActiveClass: 'bg-emerald-600 keep-white',
    Icon: Zap,
  },
  {
    id: 'medium',
    label: 'Medium',
    short: 'Med',
    tiny: 'M',
    thinking: true,
    hint: 'Balanced speed & reasoning',
    effectNative: 'Smart thinking on normal/complex queries · fast on simple turns',
    effectGuided: 'Balanced reasoning depth · standard tokens & adaptive checks',
    pillClass: 'bg-[#4f6ef7]/12 text-[#4f6ef7]',
    activeClass: 'bg-[#4f6ef7] keep-white shadow-sm',
    miniActiveClass: 'bg-[#4f6ef7] keep-white',
    Icon: Gauge,
  },
  {
    id: 'high',
    label: 'High',
    short: 'High',
    tiny: 'H',
    thinking: true,
    hint: 'Deep reasoning & verification',
    effectNative: 'Full deep thinking · expanded tokens · verification & orchestration',
    effectGuided: 'Deep step-by-step analysis · expanded tokens · stronger verification',
    pillClass: 'bg-violet-500/15 text-violet-600 dark:text-violet-400',
    activeClass: 'bg-violet-600 keep-white shadow-sm',
    miniActiveClass: 'bg-violet-600 keep-white',
    Icon: Sparkles,
  },
];

const CONTEXTS = [
  { value: 32768, label: 'Auto' },
  { value: 4096, label: '4K' },
  { value: 8192, label: '8K' },
  { value: 16384, label: '16K' },
];

export const shortModelName = (id = '') =>
  String(id)
    .replace(/^hf\.co\/[^/]+\//i, '')
    .replace(/^(?:Qwen|microsoft)_/i, '')
    .replace(/-GGUF(?=:|$)/i, '')
    .replace(/:latest$/, '');

const contextLabel = (value) =>
  CONTEXTS.find((option) => option.value === value)?.label ||
  `${Math.round((value || 8192) / 1024)}K`;

const normalizeLevelId = (value, legacyThinking) => {
  const v = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (v === 'low' || v === 'medium' || v === 'high') return v;
  if (legacyThinking === false) return 'low';
  return 'medium';
};

export const getModelThinkingLevel = (preferences, modelKey = AUTO_MODEL_KEY) => {
  const perModel = preferences?.modelThinkingLevels || {};
  if (modelKey && perModel[modelKey]) return normalizeLevelId(perModel[modelKey]);
  if (modelKey && modelKey.endsWith(':latest')) {
    const bare = modelKey.slice(0, -7);
    if (perModel[bare]) return normalizeLevelId(perModel[bare]);
  }
  return normalizeLevelId(preferences?.thinkingLevel, preferences?.thinking);
};

const levelMeta = (id) =>
  THINKING_LEVELS.find((item) => item.id === id) || THINKING_LEVELS[1];

/**
 * Model Selection & Thinking Level pill. Lets the user switch between Chanakya Auto
 * or any installed local Ollama model, set Low / Medium / High thinking level for
 * EVERY model (with real backend response, token, prompt & verification control),
 * and adjust context window.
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
  const activeKey = automatic ? AUTO_MODEL_KEY : pinnedGeneral;
  const modelId = pinnedGeneral || selectedModelId;
  const current = installed.find((model) => model.id === modelId);
  const currentSupportsNativeThink =
    automatic || (Array.isArray(current?.capabilities) && current.capabilities.includes('thinking'));
  const activeLevelId = getModelThinkingLevel(preferences, activeKey);
  const effort = levelMeta(activeLevelId);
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

  const selectModelWithItsLevel = (nextGeneralModel) => {
    const key = nextGeneralModel || AUTO_MODEL_KEY;
    const nextLevel = getModelThinkingLevel(preferences, key);
    save({
      generalModel: nextGeneralModel,
      thinkingLevel: nextLevel,
      thinking: nextLevel !== 'low',
    });
  };

  const setThinkingLevelFor = (key, nextLevelId, { alsoSelect = false } = {}) => {
    const existingMap = { ...(preferences?.modelThinkingLevels || {}) };
    existingMap[key] = nextLevelId;
    const isTargetActive = alsoSelect || key === activeKey;
    const patch = {
      modelThinkingLevels: existingMap,
      ...(isTargetActive
        ? {
            thinkingLevel: nextLevelId,
            thinking: nextLevelId !== 'low',
          }
        : {}),
      ...(alsoSelect
        ? {
            generalModel: key === AUTO_MODEL_KEY ? '' : key,
          }
        : {}),
    };
    save(patch);
  };

  const activeLabel = automatic
    ? 'Chanakya Auto'
    : shortModelName(pinnedGeneral || modelId || 'Local Model');

  const popoverPos =
    placement === 'up' ? 'bottom-full right-0 mb-2' : 'top-full left-0 mt-2';

  const renderInlineLevelPicker = (key, labelName) => {
    const rowLevel = getModelThinkingLevel(preferences, key);
    return (
      <div
        role="group"
        aria-label={`Thinking level for ${labelName}`}
        className="flex shrink-0 items-center gap-0.5 rounded-lg bg-[var(--app-surface-solid)] p-0.5 border border-[var(--app-border)]"
      >
        {THINKING_LEVELS.map((opt) => {
          const isCurrent = rowLevel === opt.id;
          return (
            <button
              key={opt.id}
              type="button"
              disabled={saving}
              title={`${labelName}: ${opt.label} thinking (${opt.hint})`}
              aria-label={`Set ${labelName} thinking level to ${opt.label}`}
              aria-pressed={isCurrent}
              onClick={(event) => {
                event.stopPropagation();
                if (!isCurrent) setThinkingLevelFor(key, opt.id);
              }}
              className={`h-5 min-w-[20px] rounded-md px-1 text-[9.5px] font-bold transition-colors cursor-pointer disabled:opacity-50 ${
                isCurrent
                  ? opt.miniActiveClass
                  : 'text-[var(--app-muted)] hover:bg-[var(--app-surface-hover)] hover:text-[var(--app-ink)]'
              }`}
            >
              {opt.tiny}
            </button>
          );
        })}
      </div>
    );
  };

  return (
    <div ref={rootRef} className="relative min-w-0">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        disabled={!user}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Model selection: ${activeLabel}, thinking ${effort.label}`}
        title={`Model: ${activeLabel} · Thinking: ${effort.label} (${effort.hint}) · ${contextLabel(context)} context`}
        className="app-pill flex h-9 min-w-0 max-w-[250px] items-center gap-2 rounded-full px-3 text-xs font-semibold cursor-pointer disabled:opacity-40"
      >
        <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-[#4f6ef7] to-[#7c3aed] keep-white shadow-sm">
          {busy ? (
            <LoaderCircle size={11} className="animate-spin" />
          ) : (
            <Sparkles size={11} />
          )}
        </span>
        <span className="min-w-0 truncate">{activeLabel}</span>
        <span
          className={`hidden shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-semibold sm:inline ${effort.pillClass}`}
        >
          {effort.short}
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
            className={`app-popover absolute ${popoverPos} z-50 w-[348px] max-w-[calc(100vw-1.5rem)] rounded-2xl p-3 text-xs`}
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
                <span
                  title="L = Low (Fast), M = Medium (Balanced), H = High (Deep)"
                  className="rounded-full bg-[var(--app-surface-soft)] px-2 py-0.5 text-[9.5px] font-semibold text-[var(--app-muted)]"
                >
                  L · M · H
                </span>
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

            {/* Model list (every model has its own Low / Medium / High thinking level) */}
            <div className="mt-2 max-h-56 space-y-1 overflow-y-auto pr-0.5">
              {installed.length === 0 && (
                <div className="rounded-xl bg-[var(--app-surface-soft)] px-3 py-2.5 text-[11px] text-[var(--app-muted)]">
                  {isModelsLoading
                    ? 'Discovering local Ollama models…'
                    : 'No local models detected. Start Ollama to load models.'}
                </div>
              )}

              {installed.length > 0 && (
                <div
                  className={`flex w-full items-center gap-2 rounded-xl px-2 py-1.5 transition-colors ${
                    automatic
                      ? 'bg-[#4f6ef7]/12 text-[var(--app-ink)] ring-1 ring-[#4f6ef7]/30'
                      : 'hover:bg-[var(--app-surface-hover)] text-[var(--app-ink-2)]'
                  }`}
                >
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={automatic}
                    disabled={saving}
                    onClick={() => {
                      if (!automatic) selectModelWithItsLevel('');
                      setOpen(false);
                    }}
                    className="flex min-w-0 flex-1 items-center gap-2 text-left cursor-pointer disabled:opacity-60"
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
                      <div className="truncate text-[10px] text-[var(--app-muted)]">
                        Auto-routes best local model per task
                      </div>
                    </div>
                  </button>
                  {renderInlineLevelPicker(AUTO_MODEL_KEY, 'Chanakya Auto')}
                  <Check
                    size={13}
                    className={`shrink-0 text-[#4f6ef7] ${automatic ? '' : 'invisible'}`}
                  />
                </div>
              )}

              {installed.map((model) => {
                const selected = !automatic && model.id === modelId;
                const caps = Array.isArray(model.capabilities) ? model.capabilities : [];
                const displayName = shortModelName(model.id);
                return (
                  <div
                    key={model.id}
                    className={`flex w-full items-center gap-2 rounded-xl px-2 py-1.5 transition-colors ${
                      selected
                        ? 'bg-[#4f6ef7]/12 text-[var(--app-ink)] ring-1 ring-[#4f6ef7]/30'
                        : 'hover:bg-[var(--app-surface-hover)] text-[var(--app-ink-2)]'
                    }`}
                  >
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={selected}
                      disabled={saving}
                      onClick={() => {
                        if (automatic || model.id !== modelId) selectModelWithItsLevel(model.id);
                        setOpen(false);
                      }}
                      className="flex min-w-0 flex-1 items-center gap-2 text-left cursor-pointer disabled:opacity-60"
                    >
                      <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[var(--app-surface-soft)] text-[var(--app-accent)]">
                        <Cpu size={13} />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1">
                          <span className="truncate font-semibold">{displayName}</span>
                          {model.parameterSize && model.parameterSize !== 'unknown' && (
                            <span className="shrink-0 rounded-md bg-[var(--app-surface-soft)] px-1 py-0.5 text-[9px] font-medium text-[var(--app-muted)]">
                              {model.parameterSize}
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-1 text-[9.5px] text-[var(--app-muted)]">
                          {caps.includes('vision') && (
                            <span className="inline-flex items-center gap-0.5 rounded bg-sky-500/10 px-1 text-sky-600 dark:text-sky-400">
                              <Eye size={9} /> Vision
                            </span>
                          )}
                          {caps.includes('thinking') ? (
                            <span className="inline-flex items-center gap-0.5 rounded bg-violet-500/10 px-1 text-violet-600 dark:text-violet-400">
                              <Sparkles size={9} /> Native Think
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-0.5 rounded bg-[var(--app-surface-soft)] px-1 text-[var(--app-muted)]">
                              <Brain size={9} /> Guided Think
                            </span>
                          )}
                        </div>
                      </div>
                    </button>
                    {renderInlineLevelPicker(model.id, displayName)}
                    <Check
                      size={13}
                      className={`shrink-0 text-[#4f6ef7] ${selected ? '' : 'invisible'}`}
                    />
                  </div>
                );
              })}
            </div>

            {/* Active Thinking Level (Low / Medium / High) */}
            <div className="mt-3 border-t border-[var(--app-border)] pt-2.5">
              <div className="mb-1.5 flex items-center justify-between gap-2 px-1">
                <span className="truncate text-[10px] font-bold uppercase tracking-wider text-[var(--app-muted)]">
                  Thinking Level · {activeLabel}
                </span>
                <span className="shrink-0 text-[10px] text-[var(--app-faint)]">{effort.hint}</span>
              </div>
              <div className="grid grid-cols-3 gap-1 rounded-xl bg-[var(--app-surface-soft)] p-1">
                {THINKING_LEVELS.map((option) => {
                  const active = option.id === effort.id;
                  const Icon = option.Icon;
                  return (
                    <button
                      key={option.id}
                      type="button"
                      role="menuitemradio"
                      aria-checked={active}
                      disabled={saving}
                      onClick={() => !active && setThinkingLevelFor(activeKey, option.id)}
                      className={`flex items-center justify-center gap-1 rounded-lg py-1.5 text-[11px] font-semibold transition-all cursor-pointer disabled:opacity-60 ${
                        active
                          ? option.activeClass
                          : 'text-[var(--app-muted)] hover:text-[var(--app-ink)]'
                      }`}
                    >
                      <Icon size={11} />
                      {option.label}
                    </button>
                  );
                })}
              </div>
              <p className="mt-1.5 px-1 text-[10px] leading-snug text-[var(--app-faint)]">
                {currentSupportsNativeThink ? effort.effectNative : effort.effectGuided}
              </p>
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
