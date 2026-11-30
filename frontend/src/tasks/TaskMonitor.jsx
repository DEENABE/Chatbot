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
        className="h-1.5 flex-1 overflow-hidden rounded-full bg-white/[0.06]"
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
      <span className="w-9 text-right tabular-nums text-stone-400">
        {progressText(task.progress)}
      </span>
    </div>
  );
}

/**
 * Workspace → Tasks: live status of uploads being indexed, document jobs (tasks, conversions,
 * generated files) and agent runs, read from GET /api/tasks. Polls every 2 s while something is
 * active and every 10 s otherwise; stops while the window is hidden.
 */
export default function TaskMonitor() {
  const accent = useAppStore((state) => state.settings.accentColor) || '#3b82f6';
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
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-3 border-b border-white/[0.05] px-4 py-3">
        <ListChecks size={16} style={{ color: accent }} aria-hidden="true" />
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-stone-100">Task monitor</h2>
          <p className="text-[11px] text-stone-500" aria-live="polite">
            {data ? summaryText(data.counts) : 'Loading…'}
          </p>
        </div>
        <div className="ml-auto flex items-center gap-1" role="group" aria-label="Filter tasks">
          {FILTERS.map((f) => (
            <button
              key={f.id}
              type="button"
              aria-pressed={filter === f.id}
              onClick={() => setFilter(f.id)}
              className={`rounded-lg px-2.5 py-1 text-xs transition-colors ${filter === f.id ? 'bg-white/10 text-white' : 'text-stone-500 hover:text-white'}`}
            >
              {f.label}
            </button>
          ))}
          <button
            type="button"
            onClick={refresh}
            aria-label="Refresh tasks"
            title="Refresh"
            className="ml-1 rounded-lg p-1.5 text-stone-400 hover:bg-white/5 hover:text-white"
          >
            <RefreshCw size={14} className={refreshing ? 'animate-spin' : ''} />
          </button>
        </div>
      </div>

      {error && (
        <p
          role="status"
          className="mx-4 mt-3 rounded-lg bg-red-500/10 px-3 py-2 text-xs text-red-300"
        >
          {error}
        </p>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        {!data && !error ? (
          <p className="flex items-center gap-2 text-xs text-stone-500">
            <Loader2 size={14} className="animate-spin" /> Loading tasks…
          </p>
        ) : shown.length === 0 ? (
          <div className="mt-10 text-center">
            <p className="text-sm text-stone-300">
              {all.length ? 'No tasks match this filter' : 'Background work shows up here'}
            </p>
            <p className="mx-auto mt-1 max-w-sm text-xs text-stone-500">
              Folder and multi-file uploads, document conversions and generated reports, and agent
              tasks from chat appear with live progress. Finished uploads and document jobs stay for
              an hour.
            </p>
          </div>
        ) : (
          <table className="w-full table-fixed text-left text-xs">
            <thead className="text-[11px] text-stone-500">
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
                  <tr key={task.id} className="border-t border-white/[0.05] align-top">
                    <td className="py-2.5 pr-3">
                      <div className="flex min-w-0 items-start gap-2">
                        <Icon
                          size={14}
                          className="mt-0.5 shrink-0 text-stone-500"
                          aria-label={SOURCE_LABELS[task.source]}
                        />
                        <div className="min-w-0">
                          <p className="truncate text-stone-200" title={task.title}>
                            {task.title}
                          </p>
                          <p className="truncate text-[11px] text-stone-500" title={task.detail}>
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
                      <span
                        className={`inline-block rounded-md px-2 py-0.5 text-[11px] ${style.pill}`}
                      >
                        {STATUS_LABELS[task.status] || task.status}
                      </span>
                    </td>
                    <td className="hidden py-2.5 pr-3 sm:table-cell">
                      {Number.isFinite(task.progress) ? (
                        <ProgressBar task={task} style={style} />
                      ) : (
                        <span className="text-stone-600">–</span>
                      )}
                    </td>
                    <td className="py-2.5 text-right">
                      <div className="flex flex-col items-end gap-1">
                        {task.retry && (
                          <button
                            type="button"
                            onClick={() => act(task, 'retry')}
                            disabled={cancelling[task.id]}
                            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-stone-300 hover:bg-white/5 hover:text-white"
                          >
                            <RotateCcw size={12} /> Retry
                          </button>
                        )}
                        {task.cancel && (
                          <button
                            type="button"
                            onClick={() => act(task, 'cancel')}
                            disabled={cancelling[task.id]}
                            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-stone-400 hover:bg-white/5 hover:text-red-300"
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
