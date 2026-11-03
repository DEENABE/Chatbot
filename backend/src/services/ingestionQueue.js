import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { ValidationError } from '../lib/validate.js';
import { indexDocumentFiles } from './documentIngestionService.js';

/**
 * Background indexing for the existing upload section. A job is a batch of
 * already-uploaded files (a folder, many files, or a large archive); it is
 * indexed through the same indexDocumentFiles pipeline as a normal upload,
 * but the HTTP request returns at once and the client polls the job.
 *
 * One job runs at a time so interactive chat attachments always keep a free
 * slot in the ingestion semaphore. Jobs live in memory; finished jobs are kept
 * for an hour so a reconnecting client can still read the result.
 */

const MAX_QUEUED_PER_USER = 5;
const KEEP_FINISHED_MS = 60 * 60 * 1000;
const jobs = new Map();
const queue = [];
let running = 0;
const MAX_RUNNING = 1;

function view(job) {
  return {
    id: job.id,
    status: job.status,
    purpose: job.purpose,
    workspaceId: job.workspaceId,
    total: job.total,
    completed: job.completed,
    current: job.current,
    stage: job.stage,
    queuedAhead: job.status === 'queued' ? queue.indexOf(job) : 0,
    createdAt: job.createdAt,
    finishedAt: job.finishedAt,
    error: job.error,
    ...(job.result || {}),
  };
}

function prune(now = Date.now()) {
  for (const [id, job] of jobs)
    if (job.finishedAt && now - job.finishedAt > KEEP_FINISHED_MS) jobs.delete(id);
}

async function runNext() {
  if (running >= MAX_RUNNING) return;
  const job = queue.shift();
  if (!job) return;
  running++;
  job.status = 'running';
  try {
    job.result = await indexDocumentFiles(job.files, job.userId, {
      purpose: job.purpose,
      workspaceId: job.workspaceId,
      signal: job.controller.signal,
      cleanupFiles: true,
      onProgress: (progress) => {
        job.total = progress.total;
        job.completed = progress.completed;
        if (progress.name) job.current = progress.name;
        job.stage = progress.status;
      },
    });
    job.completed = job.total;
    job.status = 'done';
  } catch (error) {
    job.status = job.controller.signal.aborted ? 'cancelled' : 'failed';
    job.error =
      error instanceof ValidationError
        ? error.message
        : job.status === 'cancelled'
          ? 'Processing was cancelled.'
          : 'The files could not be processed.';
    if (job.status === 'failed') console.error('[upload-queue] job failed:', error.message);
  } finally {
    job.files = null;
    job.finishedAt = Date.now();
    running--;
    prune();
    setImmediate(runNext);
  }
}

/**
 * @param {Array<{path, originalname, relativePath?, size?}>} files already on disk; the job owns and removes them
 * @returns {object} the job view (status "queued")
 */
export async function enqueueIngestion(
  files,
  userId,
  { purpose = 'knowledge', workspaceId = null } = {},
) {
  const pending = [...jobs.values()].filter(
    (job) => job.userId === userId && ['queued', 'running'].includes(job.status),
  );
  if (pending.length >= MAX_QUEUED_PER_USER) {
    await Promise.all(files.map((file) => fs.rm(file.path, { force: true }).catch(() => {})));
    throw new ValidationError(
      'Several uploads are already being processed. Wait for them to finish.',
    );
  }
  const job = {
    id: randomUUID(),
    userId,
    purpose,
    workspaceId,
    files,
    status: 'queued',
    total: files.length,
    completed: 0,
    current: null,
    stage: 'queued',
    controller: new AbortController(),
    createdAt: Date.now(),
    finishedAt: null,
    result: null,
    error: null,
  };
  jobs.set(job.id, job);
  queue.push(job);
  setImmediate(runNext);
  return view(job);
}

export function getIngestionJob(userId, id) {
  const job = jobs.get(id);
  if (!job || job.userId !== userId) return null;
  return view(job);
}

export async function cancelIngestionJob(userId, id) {
  const job = jobs.get(id);
  if (!job || job.userId !== userId) return null;
  if (job.status === 'queued') {
    queue.splice(queue.indexOf(job), 1);
    job.status = 'cancelled';
    job.error = 'Processing was cancelled.';
    job.finishedAt = Date.now();
    const files = job.files || [];
    job.files = null;
    await Promise.all(files.map((file) => fs.rm(file.path, { force: true }).catch(() => {})));
  } else if (job.status === 'running') job.controller.abort();
  return view(job);
}

/** Resolves when the job leaves the queue (tests and graceful shutdown). */
export async function waitForIngestionJob(userId, id, { intervalMs = 25 } = {}) {
  for (;;) {
    const job = getIngestionJob(userId, id);
    if (!job || !['queued', 'running'].includes(job.status)) return job;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}
