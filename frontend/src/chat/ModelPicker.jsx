import React, { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { Check, ChevronDown, Cpu, LoaderCircle } from 'lucide-react';
import { useAppStore } from '../stores/useAppStore.js';

// Reasoning effort maps onto the router's `thinking` preference.
const EFFORTS = [
  { id: 'low', label: 'Low', thinking: false, hint: 'Fast answers, no reasoning pass' },
  { id: 'high', label: 'High', thinking: true, hint: 'Reasons first on models that can' },
];
// Auto asks for the largest context; the router then caps it to what this PC's memory and
// the model allow, so it is "as much as is safe here".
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

/** Compact "model · effort · context" control next to the send button. */
export default function ModelPicker() {
  const user = useAppStore((state) => state.user);
  const models = useAppStore((state) => state.models);
  const selectedModelId = useAppStore((state) => state.selectedModelId);
  const isModelsLoading = useAppStore((state) => state.isModelsLoading);
  const isGenerating = useAppStore((state) => state.isGenerating);
  const preferences = useAppStore((state) => state.modelPreferences);
  const fetchModelPreferences = useAppStore((state) => state.fetchModelPreferences);
  const saveModelPreferences = useAppStore((state) => state.saveModelPreferences);
  const accent = useAppStore((state) => state.settings.accentColor) || '#3b82f6';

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
      )
        setOpen(false);
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', close);
    };
  }, [open]);

  const installed = models.filter((model) => model.installed !== false);
  const modelId = preferences?.generalModel || selectedModelId;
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

  // The trigger never names a model: answers are routed per question (complex ones may use several local
  // models), so one model name would be misleading. The menu still lets the person pin a model.
  const automatic = !preferences?.generalModel;
  const summary = `${effort.label} effort · ${contextLabel(context)} context`;

  return (
    <div ref={rootRef} className="relative min-w-0">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        disabled={!user}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Answer settings: ${summary}`}
        title={summary}
        className="flex h-8 min-w-0 max-w-full items-center gap-1.5 rounded-lg px-2 text-[11px] text-stone-400 transition-colors hover:bg-white/5 hover:text-stone-200 disabled:opacity-40 cursor-pointer"
      >
        <Cpu size={13} className="shrink-0" />
        <span className="hidden shrink-0 whitespace-nowrap text-stone-400 min-[420px]:inline">
          {effort.label} · {contextLabel(context)}
        </span>
        {busy ? (
          <LoaderCircle
            size={12}
            className="shrink-0 animate-spin"
            style={{ color: accent }}
            aria-hidden="true"
          />
        ) : (
          <ChevronDown size={12} className="shrink-0 text-stone-600" aria-hidden="true" />
        )}
      </button>

      <AnimatePresence>
        {open && (
          <motion.div
            role="menu"
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 6 }}
            transition={{ duration: 0.12 }}
            className="absolute bottom-full right-0 z-50 mb-2 w-64 max-w-[calc(100vw-2rem)] rounded-xl border border-white/10 bg-[#121214]/95 p-2 text-[11px] shadow-2xl backdrop-blur-md"
          >
            <p className="px-1.5 pb-1 text-[9px] font-bold uppercase tracking-wider text-stone-600">
              Model
            </p>
            <div className="max-h-44 overflow-y-auto">
              {installed.length === 0 && (
                <p className="px-1.5 py-1 text-stone-500">
                  {isModelsLoading
                    ? 'Looking for local models…'
                    : 'No local model found. Start Ollama.'}
                </p>
              )}
              {installed.length > 0 && (
                <button
                  type="button"
                  role="menuitemradio"
                  aria-checked={automatic}
                  disabled={saving}
                  onClick={() => !automatic && save({ generalModel: '' })}
                  className="flex w-full items-center gap-2 rounded-lg px-1.5 py-1.5 text-left text-stone-300 hover:bg-white/5 disabled:opacity-60 cursor-pointer"
                >
                  <span className="min-w-0 flex-1 truncate">Automatic</span>
                  <span className="shrink-0 text-[10px] text-stone-600">best per question</span>
                  <Check
                    size={12}
                    className={`shrink-0 ${automatic ? '' : 'invisible'}`}
                    style={{ color: accent }}
                  />
                </button>
              )}
              {installed.map((model) => (
                <button
                  key={model.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={!automatic && model.id === modelId}
                  disabled={saving}
                  onClick={() =>
                    (automatic || model.id !== modelId) && save({ generalModel: model.id })
                  }
                  className="flex w-full items-center gap-2 rounded-lg px-1.5 py-1.5 text-left text-stone-300 hover:bg-white/5 disabled:opacity-60 cursor-pointer"
                >
                  <span className="min-w-0 flex-1 truncate">{shortModelName(model.id)}</span>
                  {model.parameterSize && model.parameterSize !== 'unknown' && (
                    <span className="shrink-0 text-[10px] text-stone-600">
                      {model.parameterSize}
                    </span>
                  )}
                  <Check
                    size={12}
                    className={`shrink-0 ${!automatic && model.id === modelId ? '' : 'invisible'}`}
                    style={{ color: accent }}
                  />
                </button>
              ))}
            </div>

            <p className="mt-2 px-1.5 pb-1 text-[9px] font-bold uppercase tracking-wider text-stone-600">
              Effort
            </p>
            <div className="grid grid-cols-2 gap-1 px-1">
              {EFFORTS.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={option.id === effort.id}
                  title={option.hint}
                  disabled={saving}
                  onClick={() => option.id !== effort.id && save({ thinking: option.thinking })}
                  className="rounded-md py-1 transition-colors disabled:opacity-60 cursor-pointer"
                  style={
                    option.id === effort.id
                      ? { background: `${accent}26`, color: '#fff' }
                      : { color: '#a8a29e' }
                  }
                >
                  {option.label}
                </button>
              ))}
            </div>

            <p className="mt-2 px-1.5 pb-1 text-[9px] font-bold uppercase tracking-wider text-stone-600">
              Context limit
            </p>
            <div className="grid grid-cols-4 gap-1 px-1">
              {CONTEXTS.map((option) => {
                const tooBig =
                  option.value !== 32768 &&
                  current?.contextWindow &&
                  option.value > current.contextWindow;
                return (
                  <button
                    key={option.value}
                    type="button"
                    role="menuitemradio"
                    aria-checked={option.value === context}
                    disabled={saving || tooBig}
                    title={
                      option.value === 32768
                        ? 'As much as this PC and model can handle'
                        : `${option.value.toLocaleString()} tokens`
                    }
                    onClick={() =>
                      option.value !== context && save({ contextWindow: option.value })
                    }
                    className="rounded-md py-1 transition-colors disabled:opacity-40 cursor-pointer"
                    style={
                      option.value === context
                        ? { background: `${accent}26`, color: '#fff' }
                        : { color: '#a8a29e' }
                    }
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>

            {error && (
              <p role="alert" className="mt-2 px-1.5 text-[10px] text-red-300">
                {error}
              </p>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
