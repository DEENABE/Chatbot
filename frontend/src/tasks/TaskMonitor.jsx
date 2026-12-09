import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Bot,
  FileText,
  ListChecks,
  Loader2,
  RefreshCw,
  RotateCcw,
  UploadCloud,
  X,
} from 'lucide-react';
import { tasks as tasksApi } from '../services/api.js';
import { useAppStore } from '../stores/useAppStore.js';
import {
  FILTERS,
  SOURCE_LABELS,
  STATUS_LABELS,
  STATUS_STYLES,
  pollDelay,
  progressText,
  summaryText,
  timeAgo,
} from './taskDisplay.js';

const SOURCE_ICONS = { upload: UploadCloud, document: FileText, agent: Bot };

function ProgressBar({ task, style }) {
  return (
    <div className="flex items-center gap-2">
      <div
        className="h-1.5 flex-1 overflow-hidden rounded-full bg-[var(--bg-surface-subtle)]"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(task.progress)}
        aria-label={`${task.title} progress`}
      >
        <div
          className={`h-full rounded-full transition-[width] duration-500 ${style.bar}`}
          style={{ width: `${Math.max(0, Math.min(100, task.progress))}%` }}
        />
      </div>
      <span className="w-9 text-right tabular-nums text-[var(--text-muted)]">
        {progressText(task.progress)}
      </span>
    </div>
  );
}

/**
 * Live status of background uploads, document conversions/reports, and agent runs (GET /api/tasks).
 */
export default function TaskMonitor() {
  const accent = useAppStore((state) => state.settings.accentColor) || '#6370d6';
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('all');
  const [refreshing, setRefreshing] = useState(false);
  const [cancelling, setCancelling] = useState({});
  const [now, setNow] = useState(Date.now());
  const timer = useRef(null);
  const alive = useRef(true);

  const load = useCallback(async () => {
    clearTimeout(timer.current);
    let next = { active: 0, failed: false };
    try {
      const response = await tasksApi.list();
      if (!alive.current) return;
      setData(response.data);
      setError('');
      next.active = response.data?.active || 0;
    } catch (failure) {
      if (!alive.current) return;
      setError(
        failure.response?.status === 429
          ? 'Too many refreshes. The list will update again shortly.'
          : "Couldn't load your tasks. Retrying.",
      );
      next.failed = true;
    }
    setNow(Date.now());
    const delay = pollDelay({ ...next, hidden: document.hidden });
    if (delay !== null) timer.current = setTimeout(load, delay);
  }, []);

  useEffect(() => {
    alive.current = true;
    load();
    const onVisibility = () => {
      if (document.hidden) clearTimeout(timer.current);
      else load();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      alive.current = false;
      clearTimeout(timer.current);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [load]);

  const refresh = async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  };

  const act = async (task, action) => {
    setCancelling((state) => ({ ...state, [task.id]: true }));
    try {
      if (action === 'retry') await tasksApi.retry(task.retry);
      else await tasksApi.cancel(task.cancel);
    } catch (failure) {
      setError(
        failure.response?.data?.error ||
          (action === 'retry'
            ? "That upload couldn't be retried."
            : "That task couldn't be cancelled."),
      );
    } finally {
      setCancelling((state) => ({ ...state, [task.id]: false }));
      load();
    }
  };

  const all = data?.tasks || [];
  const shown = all.filter(FILTERS.find((f) => f.id === filter).test);

  return (
    <div className="flex h-full min-h-0 flex-col text-[var(--text-primary)]">
      <div className="flex shrink-0 flex-wrap items-center gap-3 border-b border-[var(--border-subtle)] px-4 py-3">
        <ListChecks size={16} style={{ color: accent }} aria-hidden="true" />
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-[var(--text-primary)]">
            Automation &amp; Tasks
          </h2>
          <p className="text-[11px] text-[var(--text-muted)]" aria-live="polite">
            {data ? summaryText(data.counts) : 'Loading…'}
          </p>
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-1" role="group" aria-label="Filter tasks">
          {FILTERS.map((f) => (
            <button
              key={f.id}
              type="button"
              aria-pressed={filter === f.id}
              onClick={() => setFilter(f.id)}
              className={`rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors cursor-pointer ${
                filter === f.id
                  ? 'app-pill-active text-[var(--accent-indigo)]'
                  : 'text-[var(--text-muted)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]'
              }`}
            >
              {f.label}
            </button>
          ))}
          <button
            type="button"
            onClick={refresh}
            aria-label="Refresh tasks"
            title="Refresh"
            className="ml-1 rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
          >
            <RefreshCw size={14} className={refreshing ? 'animate-spin' : ''} />
          </button>
        </div>
      </div>

      {error && (
        <p
          role="status"
          className="mx-4 mt-3 rounded-lg bg-[var(--status-danger-soft)] px-3 py-2 text-xs text-[var(--status-danger)]"
        >
          {error}
        </p>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        {!data && !error ? (
          <p className="flex items-center gap-2 text-xs text-[var(--text-muted)]">
            <Loader2 size={14} className="animate-spin" /> Loading tasks…
          </p>
        ) : shown.length === 0 ? (
          <div className="mt-8 ch-surface rounded-[var(--radius-lg)] p-6 text-center">
            <p className="text-sm font-semibold text-[var(--text-primary)]">
              {all.length ? 'No tasks match this filter' : 'Background work shows up here'}
            </p>
            <p className="mx-auto mt-1 max-w-sm text-xs text-[var(--text-muted)]">
              Folder and multi-file uploads, document conversions, generated reports, and agent
              tasks from chat appear with live progress.
            </p>
          </div>
        ) : (
          <table className="w-full table-fixed text-left text-xs">
            <thead className="text-[11px] text-[var(--text-muted)]">
              <tr>
                <th className="pb-2 font-medium">Task</th>
                <th className="w-24 pb-2 font-medium">Status</th>
                <th className="hidden w-36 pb-2 font-medium sm:table-cell">Progress</th>
                <th className="w-20 pb-2" aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {shown.map((task) => {
                const Icon = SOURCE_ICONS[task.source] || ListChecks;
                const style = STATUS_STYLES[task.status] || STATUS_STYLES.done;
                return (
                  <tr key={task.id} className="border-t border-[var(--border-subtle)] align-top">
                    <td className="py-2.5 pr-3">
                      <div className="flex min-w-0 items-start gap-2">
                        <Icon
                          size={14}
                          className="mt-0.5 shrink-0 text-[var(--text-muted)]"
                          aria-label={SOURCE_LABELS[task.source]}
                        />
                        <div className="min-w-0">
                          <p className="truncate font-medium text-[var(--text-primary)]" title={task.title}>
                            {task.title}
                          </p>
                          <p className="truncate text-[11px] text-[var(--text-muted)]" title={task.detail}>
                            {SOURCE_LABELS[task.source]}
                            {task.updatedAt ? ` · ${timeAgo(task.updatedAt, now)}` : ''}
                            {task.detail ? ` · ${task.detail}` : ''}
                          </p>
                          {Number.isFinite(task.progress) && task.status !== 'done' && (
                            <div className="mt-1.5 max-w-xs sm:hidden">
                              <ProgressBar task={task} style={style} />
                            </div>
                          )}
                        </div>
                      </div>
                    </td>
                    <td className="py-2.5 pr-3">
                      <span className={`inline-block rounded-md px-2 py-0.5 text-[11px] ${style.pill}`}>
                        {STATUS_LABELS[task.status] || task.status}
                      </span>
                    </td>
                    <td className="hidden py-2.5 pr-3 sm:table-cell">
                      {Number.isFinite(task.progress) ? (
                        <ProgressBar task={task} style={style} />
                      ) : (
                        <span className="text-[var(--text-faint)]">–</span>
                      )}
                    </td>
                    <td className="py-2.5 text-right">
                      <div className="flex flex-col items-end gap-1">
                        {task.retry && (
                          <button
                            type="button"
                            onClick={() => act(task, 'retry')}
                            disabled={cancelling[task.id]}
                            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)] cursor-pointer"
                          >
                            <RotateCcw size={12} /> Retry
                          </button>
                        )}
                        {task.cancel && (
                          <button
                            type="button"
                            onClick={() => act(task, 'cancel')}
                            disabled={cancelling[task.id]}
                            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-[var(--text-muted)] hover:bg-[var(--status-danger-soft)] hover:text-[var(--status-danger)] cursor-pointer"
                          >
                            <X size={12} /> {task.retry ? 'Discard' : 'Cancel'}
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
