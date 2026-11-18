// Pure display helpers for the Workspace → Tasks monitor (kept apart from React so they are testable).

export const STATUS_LABELS = Object.freeze({
  queued: 'Queued',
  running: 'Running',
  waiting: 'Needs you',
  stalled: 'Stalled',
  interrupted: 'Interrupted',
  done: 'Done',
  failed: 'Failed',
  cancelled: 'Cancelled',
});

// Tailwind classes per status: pill background/text and progress-bar fill.
export const STATUS_STYLES = Object.freeze({
  queued: { pill: 'bg-sky-500/15 text-sky-300', bar: 'bg-sky-400' },
  running: { pill: 'bg-emerald-500/15 text-emerald-300', bar: 'bg-emerald-400' },
  waiting: { pill: 'bg-amber-500/15 text-amber-300', bar: 'bg-amber-400' },
  stalled: { pill: 'bg-stone-500/20 text-stone-300', bar: 'bg-stone-400' },
  interrupted: { pill: 'bg-orange-500/15 text-orange-300', bar: 'bg-orange-400' },
  done: { pill: 'bg-white/[0.06] text-stone-300', bar: 'bg-stone-400' },
  failed: { pill: 'bg-red-500/15 text-red-300', bar: 'bg-red-400' },
  cancelled: { pill: 'bg-white/[0.06] text-stone-400', bar: 'bg-stone-500' },
});

export const SOURCE_LABELS = Object.freeze({
  upload: 'Upload',
  document: 'Document',
  agent: 'Agent',
});

export const ACTIVE = Object.freeze(['queued', 'running', 'waiting']);
export const isActive = (task) => ACTIVE.includes(task?.status);

export const FILTERS = Object.freeze([
  { id: 'all', label: 'All', test: () => true },
  {
    id: 'active',
    label: 'Active',
    test: (t) => isActive(t) || ['stalled', 'interrupted'].includes(t.status),
  },
  {
    id: 'finished',
    label: 'Finished',
    test: (t) => ['done', 'failed', 'cancelled'].includes(t.status),
  },
]);

/** Poll quickly while something is moving, slowly otherwise, never while the window is hidden. */
export function pollDelay({ active = 0, hidden = false, failed = false } = {}) {
  if (hidden) return null;
  if (failed) return 10000;
  return active > 0 ? 2000 : 10000;
}

export function progressText(progress) {
  return Number.isFinite(progress) ? `${Math.round(progress)}%` : '–';
}

/** "just now", "5 min ago", "3 h ago", "2 d ago" — compact relative time for the table. */
export function timeAgo(iso, now = Date.now()) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 45) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  return `${Math.round(h / 24)} d ago`;
}

/** One-line summary above the table, e.g. "2 running · 1 needs you · 1 queued". */
export function summaryText(counts = {}) {
  const parts = [
    ['running', 'running'],
    ['waiting', 'needs you'],
    ['queued', 'queued'],
    ['interrupted', 'interrupted'],
    ['stalled', 'stalled'],
  ]
    .filter(([key]) => counts[key] > 0)
    .map(([key, label]) => `${counts[key]} ${label}`);
  return parts.length ? parts.join(' · ') : 'Nothing running';
}
