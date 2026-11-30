import { db as defaultDb } from './db.js';

/**
 * OPS-01: background job state in SQLite, so an app or backend restart never silently loses a
 * job. One row per upload-indexing job (source "upload") or document job (source "document").
 *
 * The in-process queues (ingestionQueue.js, docintel JobRegistry) still run the work; this only
 * records it. Rows carry status metadata and, for uploads, the staged file list a Retry needs —
 * never document text or results bigger than the upload summary.
 */

export const INTERRUPTED_MESSAGE =
  'Stopped when the app restarted. Retry it from Workspace → Tasks, or upload the files again.';
const ACTIVE = ['queued', 'running'];

const json = (value) => (value === undefined || value === null ? null : JSON.stringify(value));
const parse = (text, fallback = null) => {
  if (!text) return fallback;
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
};

export function createJobStore(database = defaultDb) {
  let ready = false;
  const ensure = () => {
    if (ready) return;
    database.exec(`
      CREATE TABLE IF NOT EXISTS background_jobs (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        source TEXT NOT NULL CHECK (source IN ('upload', 'document')),
        kind TEXT,
        label TEXT,
        status TEXT NOT NULL,
        total INTEGER NOT NULL DEFAULT 0,
        completed INTEGER NOT NULL DEFAULT 0,
        current TEXT,
        stage TEXT,
        progress_percent INTEGER,
        progress_message TEXT,
        payload_json TEXT,
        result_json TEXT,
        error_json TEXT,
        attempts INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        finished_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_background_jobs_owner
        ON background_jobs(user_id, source, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_background_jobs_status
        ON background_jobs(status, finished_at);
    `);
    ready = true;
  };

  const fromRow = (row) =>
    row && {
      id: row.id,
      userId: row.user_id,
      source: row.source,
      kind: row.kind,
      label: row.label || '',
      status: row.status,
      total: row.total,
      completed: row.completed,
      current: row.current,
      stage: row.stage,
      progress:
        row.progress_percent === null && row.progress_message === null
          ? null
          : { percent: row.progress_percent ?? 0, message: row.progress_message || '' },
      payload: parse(row.payload_json, {}),
      result: parse(row.result_json),
      error: parse(row.error_json),
      attempts: row.attempts,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      finishedAt: row.finished_at,
    };

  /** Insert or replace the whole row from a job snapshot. */
  const save = (job, now = Date.now()) => {
    ensure();
    database
      .prepare(
        `INSERT INTO background_jobs
           (id, user_id, source, kind, label, status, total, completed, current, stage,
            progress_percent, progress_message, payload_json, result_json, error_json,
            attempts, created_at, updated_at, finished_at)
         VALUES (@id, @userId, @source, @kind, @label, @status, @total, @completed, @current, @stage,
            @percent, @message, @payload, @result, @error, @attempts, @createdAt, @updatedAt, @finishedAt)
         ON CONFLICT(id) DO UPDATE SET
           kind = excluded.kind, label = excluded.label, status = excluded.status,
           total = excluded.total, completed = excluded.completed, current = excluded.current,
           stage = excluded.stage, progress_percent = excluded.progress_percent,
           progress_message = excluded.progress_message, payload_json = excluded.payload_json,
           result_json = excluded.result_json, error_json = excluded.error_json,
           attempts = excluded.attempts, updated_at = excluded.updated_at,
           finished_at = excluded.finished_at
         WHERE background_jobs.user_id = excluded.user_id`,
      )
      .run({
        id: job.id,
        userId: String(job.userId),
        source: job.source,
        kind: job.kind ?? null,
        label: job.label || null,
        status: job.status,
        total: Number(job.total) || 0,
        completed: Number(job.completed) || 0,
        current: job.current ?? null,
        stage: job.stage ?? null,
        percent: job.progress ? Math.round(Number(job.progress.percent) || 0) : null,
        message: job.progress ? String(job.progress.message || '') : null,
        payload: json(job.payload),
        result: json(job.result),
        error: json(job.error),
        attempts: Number(job.attempts) || 1,
        createdAt: Number(job.createdAt) || now,
        updatedAt: now,
        finishedAt: job.finishedAt ?? null,
      });
  };

  const get = (id) => {
    ensure();
    return fromRow(database.prepare('SELECT * FROM background_jobs WHERE id = ?').get(id));
  };

  const list = (userId, source) => {
    ensure();
    return database
      .prepare(
        'SELECT * FROM background_jobs WHERE user_id = ? AND source = ? ORDER BY created_at DESC LIMIT 200',
      )
      .all(String(userId), source)
      .map(fromRow);
  };

  /**
   * Startup only: jobs left queued or running belong to a process that no longer exists.
   * Returns the jobs it marked, so the caller can log them.
   */
  const interruptActive = (source, now = Date.now()) => {
    ensure();
    const rows = database
      .prepare(
        `SELECT * FROM background_jobs WHERE source = ? AND status IN (${ACTIVE.map(() => '?').join(',')})`,
      )
      .all(source, ...ACTIVE)
      .map(fromRow);
    const mark = database.prepare(
      `UPDATE background_jobs SET status = 'interrupted', error_json = ?, updated_at = ?, finished_at = ?
       WHERE id = ?`,
    );
    database.transaction(() => {
      for (const job of rows)
        mark.run(json({ code: 'INTERRUPTED', message: INTERRUPTED_MESSAGE }), now, now, job.id);
    })();
    return rows;
  };

  /** Rows whose status is one of `statuses` and that finished before `before` (for pruning). */
  const expired = (source, statuses, before) => {
    ensure();
    return database
      .prepare(
        `SELECT * FROM background_jobs WHERE source = ? AND finished_at IS NOT NULL AND finished_at < ?
           AND status IN (${statuses.map(() => '?').join(',')})`,
      )
      .all(source, before, ...statuses)
      .map(fromRow);
  };

  const remove = (id) => {
    ensure();
    database.prepare('DELETE FROM background_jobs WHERE id = ?').run(id);
  };

  return { save, get, list, interruptActive, expired, remove };
}

export const jobStore = createJobStore();
