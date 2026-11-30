import React, { useCallback, useEffect, useState } from 'react';
import { Brain, Code2, Cpu, Gauge, HardDrive, Loader2, MemoryStick, RotateCcw } from 'lucide-react';
import * as apiService from '../services/api.js';

const GiB = 1024 ** 3;
export const gb = (bytes) => (Number.isFinite(bytes) && bytes > 0 ? (bytes / GiB).toFixed(1) : '0');

/** 0..1 pressure + tone used by the ring and bars. */
export function pressure(used, total) {
  const ratio = total > 0 ? Math.min(1, Math.max(0, used / total)) : 0;
  return { ratio, tone: ratio > 0.9 ? 'bad' : ratio > 0.7 ? 'warn' : 'ok' };
}

/** Which role an Ollama-loaded model plays in this coding session. */
export function roleOf(name, { coder, reasoner }) {
  if (name && (name === coder || name === `${coder}:latest`)) return 'Coder';
  if (name && (name === reasoner || name === `${reasoner}:latest`)) return 'Planner';
  return '';
}

function Bar({ label, icon: Icon, used, total, detail }) {
  const { ratio, tone } = pressure(used, total);
  return (
    <div className="lim-bar">
      <div className="lim-bar-head">
        <Icon size={13} />
        <span>{label}</span>
        <span className="lim-dim">{detail}</span>
      </div>
      <div className="lim-track" aria-hidden>
        <span className={`lim-fill lim-${tone}`} style={{ width: `${Math.round(ratio * 100)}%` }} />
      </div>
    </div>
  );
}

/**
 * Opened from the composer's limiter ring. Shows what limits this run (context, GPU, RAM,
 * model queue) and lets the user route models and bound the correction loop.
 */
export default function LimiterPanel({
  usage,
  running,
  busy,
  model,
  modelRoles,
  reasonerModel,
  onReasonerModel,
  maxCorrections,
  defaultMaxCorrections = 3,
  onMaxCorrections,
  pipeline,
}) {
  const [report, setReport] = useState(null);
  const [error, setError] = useState('');
  const [freeing, setFreeing] = useState(false);
  const [freedNote, setFreedNote] = useState('');

  const load = useCallback(async (signal) => {
    try {
      const response = await apiService.coding.resources(signal);
      if (!signal?.aborted) {
        setReport(response.data);
        setError('');
      }
    } catch (failure) {
      if (!signal?.aborted)
        setError(failure?.response?.data?.error || 'Resource monitor unavailable.');
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal);
    const timer = setInterval(() => load(controller.signal), 3000);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [load]);

  const free = async () => {
    setFreeing(true);
    setFreedNote('');
    try {
      const response = await apiService.coding.freeModels();
      const freed = response.data?.freed || [];
      setFreedNote(freed.length ? `Unloaded ${freed.join(', ')}` : 'No models were loaded.');
      await load();
    } catch (failure) {
      setFreedNote(failure?.response?.data?.error || 'Could not free models.');
    } finally {
      setFreeing(false);
    }
  };

  const plannerResolved =
    reasonerModel === 'off'
      ? null
      : reasonerModel && reasonerModel !== 'auto'
        ? reasonerModel
        : modelRoles?.reasoner?.id || null;
  const candidates = modelRoles?.candidates?.reasoner || [];
  const vramTotal = report?.gpu?.vramMiB ? report.gpu.vramMiB * 1024 ** 2 : 0;
  const ram = report?.memory;
  const limit = maxCorrections || defaultMaxCorrections;
  const activeStage = pipeline?.stages?.find((stage) => stage.status === 'running');

  return (
    <div className="lim-panel">
      <div className="cc-sep">Context</div>
      <Bar
        label="Context window"
        icon={Gauge}
        used={usage?.used || 0}
        total={usage?.limit || 1}
        detail={
          usage
            ? `${usage.used.toLocaleString()} / ${usage.limit.toLocaleString()} tokens${usage.speed ? ` · ${usage.speed.toFixed(1)} tok/s` : ''}`
            : 'after the first step'
        }
      />

      <div className="cc-sep">Hardware</div>
      {!report && !error && (
        <p className="cc-empty">
          <Loader2 size={12} className="mr-1 inline animate-spin" /> Reading resources…
        </p>
      )}
      {error && <p className="cc-empty lim-warn-text">{error}</p>}
      {report && (
        <>
          {report.gpu && (
            <Bar
              label={report.gpu.name}
              icon={HardDrive}
              used={report.usedVramBytes}
              total={vramTotal}
              detail={`${gb(report.usedVramBytes)} / ${gb(vramTotal)} GB VRAM`}
            />
          )}
          {ram && (
            <Bar
              label="System RAM"
              icon={MemoryStick}
              used={ram.totalBytes - ram.freeBytes}
              total={ram.totalBytes}
              detail={`${gb(ram.totalBytes - ram.freeBytes)} / ${gb(ram.totalBytes)} GB`}
            />
          )}
          <div className="lim-row">
            <Cpu size={13} />
            <span>CPU {report.cpu.percent ?? '–'}%</span>
            <span className="lim-dim">
              Queue {report.queue.active}/{report.queue.maxActive} · {report.queue.queued} waiting
            </span>
          </div>
          <div className="cc-sep">Loaded in Ollama</div>
          {!report.loaded.length && <p className="cc-empty">No model loaded right now.</p>}
          {report.loaded.map((item) => {
            const role = roleOf(item.name, { coder: model, reasoner: plannerResolved });
            return (
              <div key={item.name} className="lim-row">
                {role === 'Planner' ? <Brain size={13} /> : <Code2 size={13} />}
                <span className="truncate">{item.name}</span>
                {role && <span className="lim-tag">{role}</span>}
                <span className="lim-dim">
                  {gb(item.sizeBytes)} GB · {item.gpuPercent}% GPU
                </span>
              </div>
            );
          })}
        </>
      )}

      <div className="cc-sep">Model routing</div>
      <div className="lim-row">
        <Brain size={13} />
        <span>Planner</span>
        <select
          className="lim-select"
          aria-label="Reasoning model"
          disabled={busy || running}
          value={reasonerModel || 'auto'}
          onChange={(event) => onReasonerModel(event.target.value)}
        >
          <option value="auto">
            Auto{modelRoles?.reasoner?.id ? ` (${modelRoles.reasoner.id})` : ' (none installed)'}
          </option>
          {candidates.map((id) => (
            <option key={id} value={id}>
              {id}
            </option>
          ))}
          <option value="off">Off — coder works alone</option>
        </select>
      </div>
      <div className="lim-row">
        <Code2 size={13} />
        <span>Coder</span>
        <span className="lim-dim">{model || 'choose a model'}</span>
      </div>
      {modelRoles?.mode === 'single' && reasonerModel !== 'off' && (
        <p className="cc-empty lim-warn-text">
          No reasoning model installed. Run <code>ollama pull qwen3:14b</code> to enable planning,
          failure analysis and code review.
        </p>
      )}

      <div className="cc-sep">Correction loop</div>
      <div className="lim-row">
        <RotateCcw size={13} />
        <span>Max fix attempts</span>
        <div className="cc-segment lim-segment">
          {[1, 2, 3, 4, 5, 6].map((n) => (
            <button
              key={n}
              type="button"
              disabled={busy || running}
              className={n === limit ? 'active' : ''}
              onClick={() => onMaxCorrections(n)}
            >
              {n}
            </button>
          ))}
        </div>
      </div>
      {pipeline && (
        <p className="cc-empty">
          This task: {pipeline.corrections}/{pipeline.maxCorrections} corrections
          {activeStage ? ` · now: ${activeStage.label}` : ''}
        </p>
      )}

      <button
        type="button"
        className="cc-item cc-item-compact cc-item-muted"
        disabled={freeing || running || busy}
        title={running ? 'Available when no task is running' : 'Unload all Ollama models now'}
        onClick={free}
      >
        {freeing ? <Loader2 size={13} className="animate-spin" /> : <MemoryStick size={13} />}
        <span>Free GPU memory</span>
      </button>
      {freedNote && <p className="cc-empty">{freedNote}</p>}
    </div>
  );
}
