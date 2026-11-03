import React, { useEffect, useState } from 'react';
import { api } from '../services/api.js';
import OfflineInstallerControls from './OfflineInstallerControls.jsx';
import { useAppStore } from '../stores/useAppStore.js';

export default function ModelSettings() {
  const [models, setModels] = useState([]),
    [preferences, setPreferences] = useState(null),
    [hardware, setHardware] = useState(null),
    [automatic, setAutomatic] = useState(null),
    [status, setStatus] = useState('Loading local models…'),
    [saving, setSaving] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    api
      .get('/models/settings', { signal: controller.signal })
      .then(({ data }) => {
        setModels(data.models || []);
        setPreferences(data.preferences);
        setHardware(data.hardware || null);
        setAutomatic(data.automatic || null);
        setStatus('');
      })
      .catch((error) => {
        if (!controller.signal.aborted)
          setStatus(
            error.response?.data?.error ||
              'Local model settings are unavailable. Start Ollama and try again.',
          );
      });
    return () => controller.abort();
  }, []);
  const update = (key, value) => setPreferences((previous) => ({ ...previous, [key]: value }));
  const save = async (event) => {
    event.preventDefault();
    setSaving(true);
    setStatus('');
    try {
      // The chat model, effort and context belong to the composer's picker; keep its latest values.
      const live = useAppStore.getState().modelPreferences;
      const { data } = await api.put('/models/settings', {
        ...preferences,
        ...(live && {
          generalModel: live.generalModel,
          thinking: live.thinking,
          contextWindow: live.contextWindow,
        }),
      });
      setPreferences(data.preferences);
      useAppStore.setState({ modelPreferences: data.preferences });
      setStatus('Model settings saved.');
    } catch (error) {
      setStatus(error.response?.data?.error || 'Could not save model settings.');
    } finally {
      setSaving(false);
    }
  };
  return (
    <form onSubmit={save} className="space-y-4 text-sm">
      <p className="text-stone-400">
        The chat model, effort and context limit are chosen next to the message box. These settings
        cover approved Windows tasks and how long a model stays loaded.
      </p>
      {hardware && (
        <div className="rounded-lg border border-white/10 bg-stone-900 p-3 space-y-1" role="status">
          <p className="font-medium">Automatic hardware configuration</p>
          <p>
            {hardware.cpu?.logicalCores || 1} CPU threads ·{' '}
            {Math.round((hardware.memory?.totalBytes || 0) / 1024 ** 3)} GB RAM
          </p>
          <p>
            {hardware.gpus?.length
              ? hardware.gpus.map((gpu) => gpu.name).join(', ')
              : 'CPU configuration; no dedicated GPU detected'}
          </p>
          <p>
            {hardware.acceleration?.verified
              ? `Observed inference: ${hardware.acceleration.mode.toUpperCase()}`
              : 'Ollama chooses supported CPU/GPU acceleration when a model loads.'}
          </p>
          {automatic && (
            <p>
              Automatic context limit: {automatic.contextWindow.toLocaleString()} tokens. Your
              selected model may use a lower limit.
            </p>
          )}
          <p className="text-xs text-stone-500">
            Memory is checked again for each task. Smaller installed models are selected when
            needed.
          </p>
        </div>
      )}
      {preferences && (
        <>
          {[['windowsModel', 'Windows Agent', 'tools']].map(([key, label, capability]) => (
            <label key={key} className="block space-y-1">
              <span>{label}</span>
              <select
                className="w-full rounded-lg bg-stone-900 border border-white/10 p-2"
                value={preferences[key]}
                onChange={(event) => update(key, event.target.value)}
              >
                <option value="">Automatic from installed capabilities</option>
                {models
                  .filter(
                    (model) =>
                      model.capabilities.includes('completion') &&
                      model.capabilities.includes(capability),
                  )
                  .map((model) => (
                    <option key={model.id} value={model.id}>
                      {model.label} · {model.parameterSize} ·{' '}
                      {model.contextWindow
                        ? `${model.contextWindow.toLocaleString()} context`
                        : 'context unknown'}
                    </option>
                  ))}
              </select>
            </label>
          ))}
          <label className="block space-y-1">
            <span>Keep model in memory after a request</span>
            <select
              className="w-full rounded-lg bg-stone-900 border border-white/10 p-2"
              value={preferences.keepAlive}
              onChange={(event) => update('keepAlive', event.target.value)}
            >
              {[
                ['0', 'Unload immediately'],
                ['30s', '30 seconds'],
                ['2m', '2 minutes'],
                ['5m', '5 minutes'],
                ['10m', '10 minutes'],
              ].map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <p className="text-xs text-stone-500">
            General answers cannot run computer tools. Windows actions still require permission.
            Models are discovered locally; changing these settings does not download anything.
          </p>
          <button
            className="rounded-lg bg-blue-600 px-4 py-2 disabled:opacity-50"
            disabled={saving}
          >
            {saving ? 'Saving…' : 'Save model settings'}
          </button>
        </>
      )}
      {status && (
        <p role="status" className="text-stone-300">
          {status}
        </p>
      )}
      <OfflineInstallerControls />
    </form>
  );
}
