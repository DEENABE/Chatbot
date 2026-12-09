import React, { useCallback, useEffect, useState } from 'react';
import { Brain, Check, Cpu, Eye, RefreshCw, Sparkles, Trash2 } from 'lucide-react';
import { useAppStore } from '../stores/useAppStore.js';
import * as apiService from '../services/api.js';
import { getModelThinkingLevel, shortModelName } from '../chat/ModelPicker.jsx';
import { Badge, Button, EmptyState } from '../components/ui/index.js';

const LEVELS = ['low', 'medium', 'high'];
const CONTEXTS = [
  { value: 4096, label: '4K' },
  { value: 8192, label: '8K' },
  { value: 16384, label: '16K' },
  { value: 32768, label: 'Auto (32K)' },
];

/**
 * Dedicated Model Management panel inside Settings -> Models.
 * Uses existing /models, /models/settings, /models/loaded, and /models/unload contracts.
 */
export default function ModelsSettingsPanel() {
  const models = useAppStore((state) => state.models);
  const selectedModelId = useAppStore((state) => state.selectedModelId);
  const modelPreferences = useAppStore((state) => state.modelPreferences);
  const isModelsLoading = useAppStore((state) => state.isModelsLoading);
  const fetchModels = useAppStore((state) => state.fetchModels);
  const fetchModelPreferences = useAppStore((state) => state.fetchModelPreferences);
  const saveModelPreferences = useAppStore((state) => state.saveModelPreferences);

  const [loaded, setLoaded] = useState([]);
  const [busy, setBusy] = useState(false);
  const [unloading, setUnloading] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const loadLoaded = useCallback(async () => {
    try {
      const res = await apiService.models.loaded();
      setLoaded(res?.data?.models || []);
    } catch {
      setLoaded([]);
    }
  }, []);

  useEffect(() => {
    if (!modelPreferences) fetchModelPreferences().catch(() => {});
    loadLoaded();
  }, [modelPreferences, fetchModelPreferences, loadLoaded]);

  const installed = models.filter((m) => m.installed !== false);
  const pinnedGeneral = modelPreferences?.generalModel || '';
  const contextWindow = modelPreferences?.contextWindow || 8192;

  const save = async (patch, msg = 'Model preferences saved.') => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await saveModelPreferences(patch);
      setNotice(msg);
    } catch (err) {
      setError(err?.response?.data?.error || 'Could not save model preferences.');
    } finally {
      setBusy(false);
    }
  };

  const setModelLevel = (key, level) => {
    const map = { ...(modelPreferences?.modelThinkingLevels || {}), [key]: level };
    const activeKey = pinnedGeneral || 'auto';
    save({
      modelThinkingLevels: map,
      ...(key === activeKey ? { thinkingLevel: level, thinking: level !== 'low' } : {}),
    });
  };

  const unloadAll = async () => {
    setUnloading(true);
    setError('');
    setNotice('');
    try {
      await apiService.models.unload();
      await loadLoaded();
      setNotice('Unloaded resident models from memory.');
    } catch (err) {
      setError(err?.response?.data?.error || 'Could not unload models.');
    } finally {
      setUnloading(false);
    }
  };

  return (
    <div className="space-y-5 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-bold text-[var(--text-primary)]">Local Ollama Models</h3>
          <p className="mt-0.5 text-[11.5px] text-[var(--text-muted)]">
            Pin a default model or keep Chanakya Auto, set per-model reasoning depth, and manage resident RAM/VRAM.
          </p>
        </div>
        <Button
          variant="secondary"
          size="sm"
          loading={isModelsLoading}
          onClick={() => {
            fetchModels({ force: true });
            loadLoaded();
          }}
        >
          <RefreshCw size={12} />
          Refresh
        </Button>
      </div>

      {error && (
        <div role="alert" className="rounded-xl border border-red-500/25 bg-[var(--status-danger-soft)] px-3 py-2 text-xs text-[var(--status-danger)]">
          {error}
        </div>
      )}
      {notice && !error && (
        <div role="status" className="rounded-xl border border-emerald-500/25 bg-[var(--status-success-soft)] px-3 py-2 text-xs text-[var(--status-success)]">
          {notice}
        </div>
      )}

      {/* Loaded in RAM / VRAM */}
      <div className="ch-surface rounded-[var(--radius-md)] p-3.5 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
            Active in RAM / VRAM ({loaded.length})
          </span>
          {loaded.length > 0 && (
            <Button variant="danger" size="xs" loading={unloading} onClick={unloadAll}>
              <Trash2 size={12} />
              Unload all
            </Button>
          )}
        </div>
        {loaded.length === 0 ? (
          <p className="text-[11.5px] text-[var(--text-muted)]">
            No models are currently loaded in memory. Models load automatically when you send a prompt.
          </p>
        ) : (
          <div className="flex flex-wrap gap-2">
            {loaded.map((item, idx) => (
              <Badge key={item.name || idx} tone="success">
                <Cpu size={11} />
                {shortModelName(item.name || item.model || '')}
              </Badge>
            ))}
          </div>
        )}
      </div>

      {/* Context Window */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between">
          <span className="font-semibold text-[var(--text-primary)]">Default Context Window</span>
          <span className="text-[11px] text-[var(--text-muted)]">
            {contextWindow === 32768 ? 'Dynamic max' : `${contextWindow.toLocaleString()} tokens`}
          </span>
        </div>
        <div className="grid grid-cols-4 gap-1.5">
          {CONTEXTS.map((opt) => {
            const active = contextWindow === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                disabled={busy}
                onClick={() => save({ contextWindow: opt.value })}
                className={`h-8 rounded-lg border text-[11px] font-semibold transition-all cursor-pointer ${
                  active
                    ? 'border-[var(--accent-indigo)] bg-[var(--accent-indigo-soft)] text-[var(--accent-indigo)]'
                    : 'app-pill'
                }`}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Model List */}
      {installed.length === 0 ? (
        <EmptyState
          icon={Cpu}
          title="No local Ollama models detected"
          description="Ensure Ollama is running locally with at least one pulled model, then click Refresh."
        />
      ) : (
        <div className="space-y-2">
          {/* Chanakya Auto */}
          <div
            className={`flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-md)] border p-3 ${
              !pinnedGeneral
                ? 'border-[var(--accent-indigo)] bg-[var(--accent-indigo-soft)]'
                : 'border-[var(--border-default)] bg-[var(--bg-surface)]'
            }`}
          >
            <button
              type="button"
              disabled={busy}
              onClick={() => save({ generalModel: '' }, 'Switched to Chanakya Auto routing.')}
              className="flex min-w-0 flex-1 items-center gap-2.5 text-left cursor-pointer"
            >
              <span className="ch-brand-mark flex h-8 w-8 shrink-0 items-center justify-center rounded-lg">
                <Sparkles size={14} />
              </span>
              <div className="min-w-0">
                <div className="flex items-center gap-1.5">
                  <span className="font-semibold text-[var(--text-primary)]">Chanakya Auto</span>
                  <Badge tone="bronze">Smart Router</Badge>
                </div>
                <div className="text-[11px] text-[var(--text-muted)]">
                  Automatically selects the best local model for each query
                  {selectedModelId ? ` · Current: ${shortModelName(selectedModelId)}` : ''}
                </div>
              </div>
            </button>
            <div className="flex items-center gap-1">
              {LEVELS.map((lvl) => {
                const active = getModelThinkingLevel(modelPreferences, 'auto') === lvl;
                return (
                  <button
                    key={lvl}
                    type="button"
                    disabled={busy}
                    onClick={() => setModelLevel('auto', lvl)}
                    className={`rounded-md px-2 py-1 text-[10.5px] font-semibold capitalize cursor-pointer ${
                      active
                        ? 'bg-[var(--accent-indigo)] text-white keep-white'
                        : 'app-pill'
                    }`}
                  >
                    {lvl}
                  </button>
                );
              })}
              {!pinnedGeneral && <Check size={14} className="ml-1 text-[var(--accent-indigo)]" />}
            </div>
          </div>

          {/* Installed Models */}
          {installed.map((model) => {
            const selected = pinnedGeneral === model.id;
            const caps = Array.isArray(model.capabilities) ? model.capabilities : [];
            const lvl = getModelThinkingLevel(modelPreferences, model.id);
            return (
              <div
                key={model.id}
                className={`flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-md)] border p-3 ${
                  selected
                    ? 'border-[var(--accent-indigo)] bg-[var(--accent-indigo-soft)]'
                    : 'border-[var(--border-default)] bg-[var(--bg-surface)]'
                }`}
              >
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    save(
                      { generalModel: model.id, thinkingLevel: lvl, thinking: lvl !== 'low' },
                      `Default model set to ${shortModelName(model.id)}.`,
                    )
                  }
                  className="flex min-w-0 flex-1 items-center gap-2.5 text-left cursor-pointer"
                >
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--bg-surface-subtle)] text-[var(--accent-indigo)]">
                    <Cpu size={14} />
                  </span>
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate font-semibold text-[var(--text-primary)]">
                        {shortModelName(model.id)}
                      </span>
                      {model.parameterSize && model.parameterSize !== 'unknown' && (
                        <Badge tone="neutral">{model.parameterSize}</Badge>
                      )}
                      {caps.includes('vision') && (
                        <Badge tone="info">
                          <Eye size={10} /> Vision
                        </Badge>
                      )}
                      {caps.includes('thinking') ? (
                        <Badge tone="indigo">
                          <Sparkles size={10} /> Native Think
                        </Badge>
                      ) : (
                        <Badge tone="neutral">
                          <Brain size={10} /> Guided
                        </Badge>
                      )}
                    </div>
                  </div>
                </button>

                <div className="flex items-center gap-1">
                  {LEVELS.map((opt) => {
                    const active = lvl === opt;
                    return (
                      <button
                        key={opt}
                        type="button"
                        disabled={busy}
                        onClick={() => setModelLevel(model.id, opt)}
                        className={`rounded-md px-2 py-1 text-[10.5px] font-semibold capitalize cursor-pointer ${
                          active
                            ? 'bg-[var(--accent-indigo)] text-white keep-white'
                            : 'app-pill'
                        }`}
                      >
                        {opt}
                      </button>
                    );
                  })}
                  {selected && <Check size={14} className="ml-1 text-[var(--accent-indigo)]" />}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
