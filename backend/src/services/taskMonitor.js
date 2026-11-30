/**
 * Task monitor: one status list over the three places background work is already tracked.
 *   - upload indexing jobs  (services/ingestionQueue.js)     → source "upload"
 *   - document jobs         (docintel JobRegistry)           → source "document"
 *   - agent task blackboards (orchestrator/ufo2 blackboards) → source "agent"
 *
 * Read-only projection: nothing here starts, moves or stops work, except that a task row says
 * which existing cancel endpoint applies to it. Only status metadata is returned, never document
 * content, tool parameters or results.
 */

/** A non-terminal agent board not touched for this long is shown as stalled (app closed mid-task). */
export const STALLED_AFTER_MS = 15 * 60 * 1000;
export const TASK_STATUSES = Object.freeze([
  'queued',
  'running',
  'waiting',
  'stalled',
  'interrupted',
  'done',
  'failed',
  'cancelled',
]);
export const ACTIVE_STATUSES = Object.freeze(['queued', 'running', 'waiting']);

const clip = (value, max) => {
  const text = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};
const percent = (done, total) =>
  Number.isFinite(done) && Number.isFinite(total) && total > 0
    ? Math.max(0, Math.min(100, Math.round((done / total) * 100)))
    : null;
const time = (value) => {
  const ms = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
};

const INGEST_STATUS = {
  queued: 'queued',
  running: 'running',
  done: 'done',
  failed: 'failed',
  cancelled: 'cancelled',
  interrupted: 'interrupted',
};

export function ingestionTask(job) {
  const status = INGEST_STATUS[job.status] || 'failed';
  const files = Number(job.total) || 0;
  const done = Number(job.completed) || 0;
  let detail;
  if (status === 'queued')
    detail =
      job.queuedAhead > 0 ? `Waiting for ${job.queuedAhead} earlier upload(s)` : 'Starting soon';
  else if (status === 'running')
    detail = `${done} of ${files} file${files === 1 ? '' : 's'}${job.current ? ` · ${clip(job.current, 60)}` : ''}`;
  else if (status === 'done') detail = `${files} file${files === 1 ? '' : 's'} indexed`;
  else if (status === 'interrupted')
    detail = `Stopped at ${done} of ${files} file${files === 1 ? '' : 's'} when the app restarted. Retry keeps files already indexed.`;
  else detail = clip(job.error || 'The files could not be processed.', 160);
  return {
    id: `upload:${job.id}`,
    source: 'upload',
    title: `Index ${files} file${files === 1 ? '' : 's'}${job.purpose && job.purpose !== 'knowledge' ? ` (${clip(job.purpose, 20)})` : ''}`,
    status,
    progress:
      status === 'done'
        ? 100
        : ['running', 'interrupted'].includes(status)
          ? percent(done, files)
          : null,
    detail,
    startedAt: time(job.createdAt),
    updatedAt: time(job.finishedAt || job.createdAt),
    cancel: ['queued', 'running', 'interrupted'].includes(status)
      ? { kind: 'upload', id: job.id }
      : null,
    retry: status === 'interrupted' ? { kind: 'upload', id: job.id } : null,
  };
}

const DOC_KIND = {
  task: 'Document task',
  convert: 'Convert document',
  generate: 'Create document',
};
const DOC_STATUS = {
  running: 'running',
  done: 'done',
  failed: 'failed',
  cancelled: 'cancelled',
  interrupted: 'interrupted',
};

export function documentTask(job) {
  const status = DOC_STATUS[job.status] || 'failed';
  return {
    id: `document:${job.id}`,
    source: 'document',
    title: clip(job.label || DOC_KIND[job.kind] || 'Document job', 120),
    status,
    progress:
      status === 'done' ? 100 : status === 'running' ? Number(job.progress?.percent) || 0 : null,
    detail:
      status === 'interrupted'
        ? 'Stopped when the app restarted. Run it again from where you started it.'
        : status === 'failed' || status === 'cancelled'
          ? clip(job.error?.message || 'The job did not finish.', 160)
          : status === 'done'
            ? ''
            : clip(job.progress?.message || '', 120),
    startedAt: time(job.createdAt),
    updatedAt: time(job.finishedAt || job.createdAt),
    cancel: status === 'running' ? { kind: 'document', id: job.id } : null,
  };
}

const AGENT_DONE = { done: 'done', error: 'failed', cancelled: 'cancelled' };
const AGENT_WAITING = ['waiting_confirmation', 'awaiting_app_choice'];
const PHASE_LABEL = {
  idle: 'Starting',
  plan: 'Planning',
  act: 'Running a step',
  observe: 'Checking the result',
  decide: 'Deciding the next step',
  replan: 'Re-planning',
  verify: 'Verifying',
  waiting_confirmation: 'Waiting for your approval',
  awaiting_app_choice: 'Waiting for you to choose an app',
};

export function agentTask(board, { now = Date.now() } = {}) {
  const phase = board.status?.phase || 'idle';
  const updated = Date.parse(board.updatedAt);
  let status = AGENT_DONE[phase] || (AGENT_WAITING.includes(phase) ? 'waiting' : 'running');
  if (!AGENT_DONE[phase] && Number.isFinite(updated) && now - updated > STALLED_AFTER_MS)
    status = 'stalled';

  const request = board.sections?.requests?.[0]?.data || {};
  const steps = board.sections?.trajectories || [];
  const last = steps.at(-1)?.data;
  const final = (board.sections?.results?.at(-1) || board.sections?.errors?.at(-1))?.data;
  const completed = Number(board.status?.completedSteps) || 0;
  const pending = Number(board.status?.pendingSteps) || 0;

  let detail;
  if (status === 'done' || status === 'failed' || status === 'cancelled')
    detail = clip(final?.summary || final?.stopped || '', 160);
  else if (status === 'stalled')
    detail = 'No update for a while. The app may have closed during this task.';
  else detail = PHASE_LABEL[phase] || 'Working';
  if (last?.tool && status !== 'done') {
    const step = `${clip(last.tool, 30)}${last.action ? `.${clip(last.action, 30)}` : ''}`;
    detail = `${detail}${detail ? ' · ' : ''}last step ${step}${last.success ? '' : last.code ? ` (${clip(last.code, 40)})` : ' (failed)'}`;
  }
  if (status === 'done' && board.status?.verification === 'unverified')
    detail = `${detail}${detail ? ' · ' : ''}not verified`;

  return {
    id: `agent:${board.taskId}`,
    source: 'agent',
    title: clip(request.task || 'Agent task', 120),
    status,
    progress: status === 'done' ? 100 : percent(completed, completed + pending),
    detail,
    steps: steps.length,
    startedAt: time(board.createdAt),
    updatedAt: time(board.updatedAt),
    cancel: null, // agent runs are stopped from their chat, which owns the execution
  };
}

const RANK = { running: 0, waiting: 1, queued: 2, interrupted: 3, stalled: 4 };

/** Active work first (running, waiting, queued, stalled), then everything else newest first. */
export function sortTasks(tasks) {
  return [...tasks].sort((a, b) => {
    const ra = RANK[a.status] ?? 9;
    const rb = RANK[b.status] ?? 9;
    if (ra !== rb) return ra - rb;
    return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
  });
}

/**
 * @param {string} userId
 * @param {{listUploads:(userId)=>object[], listDocumentJobs:(userId)=>object[],
 *          listBoards:(userId)=>object[], now?:number}} sources
 */
export function listUserTasks(
  userId,
  { listUploads, listDocumentJobs, listBoards, now = Date.now() },
) {
  const safe = (fn) => {
    try {
      return fn?.(userId) || [];
    } catch (error) {
      console.warn('[tasks] source unavailable:', error?.message);
      return [];
    }
  };
  const tasks = sortTasks([
    ...safe(listUploads).map(ingestionTask),
    ...safe(listDocumentJobs).map(documentTask),
    ...safe(listBoards).map((board) => agentTask(board, { now })),
  ]);
  const counts = Object.fromEntries(TASK_STATUSES.map((s) => [s, 0]));
  for (const task of tasks) counts[task.status] += 1;
  return {
    tasks,
    counts,
    active: tasks.filter((t) => ACTIVE_STATUSES.includes(t.status)).length,
    generatedAt: new Date(now).toISOString(),
  };
}
