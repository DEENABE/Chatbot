import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ValidationError } from '../lib/validate.js';
import { config } from '../config.js';
import { indexDocumentFiles } from './documentIngestionService.js';
import { jobStore, INTERRUPTED_MESSAGE } from './jobStore.js';

/**
 * Background indexing for the existing upload section. A job is a batch of
 * already-uploaded files (a folder, many files, or a large archive); it is
 * indexed through the same indexDocumentFiles pipeline as a normal upload,
 * but the HTTP request returns at once and the client polls the job.
 *
 * One job runs at a time so interactive chat attachments always keep a free
 * slot in the ingestion semaphore. The work runs in this process; every state
 * change is also written to SQLite (jobStore.js, OPS-01), so after a restart a
 * job that was queued or running reads back as "interrupted" with its staged
 * files kept for a Retry, instead of vanishing. Finished jobs are kept for an
 * hour, interrupted ones (and their files) for a day.
 */

const MAX_QUEUED_PER_USER = 5;
const KEEP_FINISHED_MS = 60 * 60 * 1000;
const KEEP_INTERRUPTED_MS = 24 * 60 * 60 * 1000;
const ACTIVE = ['queued', 'running'];
const jobs = new Map(); // live jobs of this process: the ones holding an AbortController
const queue = [];
let running = 0;
const MAX_RUNNING = 1;

let store = jobStore;
let indexer = indexDocumentFiles;
/** Tests: an isolated store, or an indexer that can be held open to simulate a crash. */
export function configureIngestionQueue({ store: nextStore, indexer: nextIndexer } = {}) {
  if (nextStore) store = nextStore;
  if (nextIndexer) indexer = nextIndexer;
}

const stagedFile = (file) => ({
  path: file.path,
  originalname: file.originalname,
  relativePath: file.relativePath,
  size: file.size,
  mimetype: file.mimetype || '',
});

/** Only files staged in the uploads folder are ever reused or removed from a stored row. */
const insideUploads = (filePath) => {
  const root = path.resolve(config.uploadDir);
  const resolved = path.resolve(String(filePath || ''));
  return path.dirname(resolved) === root;
};

const removeFiles = (files = []) =>
  Promise.all(
    files
      .filter((file) => insideUploads(file.path))
      .map((file) => fs.rm(file.path, { force: true }).catch(() => {})),
  );

function persist(job) {
  try {
    store.save({
      id: job.id,
      userId: job.userId,
      source: 'upload',
      kind: job.purpose,
      status: job.status,
      total: job.total,
      completed: job.completed,
      current: job.current,
      stage: job.stage,
      payload: {
        purpose: job.purpose,
        workspaceId: job.workspaceId,
        files: (job.files || []).map(stagedFile),
      },
      result: job.result,
      error: job.error ? { message: job.error } : null,
      attempts: job.attempts,
      createdAt: job.createdAt,
      finishedAt: job.finishedAt,
    });
  } catch (error) {
    // Recording is best effort: an indexing job never fails because its status could not be saved.
    console.warn('[upload-queue] could not save job state:', error.message);
  }
}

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
    attempts: job.attempts,
    retryable: job.status === 'interrupted',
    ...(job.result || {}),
  };
}

/** A stored row in the same shape as a live job (for jobs of an earlier process). */
const fromRecord = (record) => ({
  id: record.id,
  userId: record.userId,
  purpose: record.payload?.purpose || record.kind || 'knowledge',
  workspaceId: record.payload?.workspaceId ?? null,
  files: record.payload?.files || [],
  status: record.status,
  total: record.total,
  completed: record.completed,
  current: record.current,
  stage: record.stage,
  createdAt: record.createdAt,
  finishedAt: record.finishedAt,
  result: record.result,
  error: record.error?.message || null,
  attempts: record.attempts || 1,
});

function prune(now = Date.now()) {
  for (const [id, job] of jobs)
    if (job.finishedAt && now - job.finishedAt > KEEP_FINISHED_MS) jobs.delete(id);
  try {
    for (const record of store.expired(
      'upload',
      ['done', 'failed', 'cancelled'],
      now - KEEP_FINISHED_MS,
    ))
      store.remove(record.id);
    // An interrupted job nobody retried: its staged files go with it.
    for (const record of store.expired('upload', ['interrupted'], now - KEEP_INTERRUPTED_MS)) {
      store.remove(record.id);
      removeFiles(record.payload?.files);
    }
  } catch (error) {
    console.warn('[upload-queue] could not prune stored jobs:', error.message);
  }
}

async function runNext() {
  if (running >= MAX_RUNNING) return;
  const job = queue.shift();
  if (!job) return;
  running++;
  job.status = 'running';
  persist(job);
  try {
    job.result = await indexer(job.files, job.userId, {
      purpose: job.purpose,
      workspaceId: job.workspaceId,
      signal: job.controller.signal,
      cleanupFiles: true,
      onProgress: (progress) => {
        job.total = progress.total;
        job.completed = progress.completed;
        if (progress.name) job.current = progress.name;
        job.stage = progress.status;
        persist(job);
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
    job.files = null; // indexDocumentFiles removed them (cleanupFiles)
    job.finishedAt = Date.now();
    persist(job);
    running--;
    prune();
    setImmediate(runNext);
  }
}

const activeCount = (userId) =>
  [...jobs.values()].filter((job) => job.userId === userId && ACTIVE.includes(job.status)).length;

function start(job) {
  jobs.set(job.id, job);
  queue.push(job);
  persist(job);
  setImmediate(runNext);
  return view(job);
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
  if (activeCount(userId) >= MAX_QUEUED_PER_USER) {
    await Promise.all(files.map((file) => fs.rm(file.path, { force: true }).catch(() => {})));
    throw new ValidationError(
      'Several uploads are already being processed. Wait for them to finish.',
    );
  }
  return start({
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
    attempts: 1,
  });
}

/**
 * Startup only (before any upload is accepted): jobs a previous process left queued or running
 * are marked interrupted. Their staged files stay on disk so the user can retry.
 */
export function recoverIngestionJobs() {
  const interrupted = store.interruptActive('upload');
  prune();
  return interrupted.length;
}

/** Re-queues an interrupted job with the files it had staged. Already indexed files are reused. */
export async function retryIngestionJob(userId, id) {
  if (jobs.has(id) && ACTIVE.includes(jobs.get(id).status)) return view(jobs.get(id));
  const record = store.get(id);
  if (!record || record.source !== 'upload' || record.userId !== String(userId)) return null;
  if (record.status !== 'interrupted')
    throw new ValidationError('Only an upload that was interrupted by a restart can be retried.');
  if (activeCount(userId) >= MAX_QUEUED_PER_USER)
    throw new ValidationError(
      'Several uploads are already being processed. Wait for them to finish.',
    );
  const job = fromRecord(record);
  const present = [];
  for (const file of job.files)
    if (insideUploads(file.path) && (await fs.stat(file.path).catch(() => null))?.isFile())
      present.push(file);
  if (!present.length || present.length !== job.files.length) {
    await removeFiles(present);
    Object.assign(job, {
      files: null,
      status: 'failed',
      error: 'The uploaded files are no longer available. Upload them again.',
      finishedAt: Date.now(),
    });
    persist(job);
    throw new ValidationError(job.error);
  }
  return start({
    ...job,
    userId,
    files: present,
    status: 'queued',
    completed: 0,
    current: null,
    stage: 'queued',
    controller: new AbortController(),
    finishedAt: null,
    result: null,
    error: null,
    attempts: (job.attempts || 1) + 1,
  });
}

/** This user's upload jobs (active, interrupted, and finished within the last hour), newest first. */
export function listIngestionJobs(userId) {
  prune();
  let records = [];
  try {
    records = store.list(userId, 'upload');
  } catch (error) {
    console.warn('[upload-queue] could not read stored jobs:', error.message);
  }
  const byId = new Map(records.map((record) => [record.id, fromRecord(record)]));
  for (const job of jobs.values()) if (job.userId === userId) byId.set(job.id, job);
  return [...byId.values()].sort((a, b) => b.createdAt - a.createdAt).map(view);
}

export function getIngestionJob(userId, id) {
  const job = jobs.get(id);
  if (job) return job.userId === userId ? view(job) : null;
  const record = store.get(id);
  if (!record || record.source !== 'upload' || record.userId !== String(userId)) return null;
  return view(fromRecord(record));
}

export async function cancelIngestionJob(userId, id) {
  const job = jobs.get(id);
  if (!job) {
    // An interrupted job from an earlier process: cancelling it discards its staged files.
    const record = store.get(id);
    if (!record || record.source !== 'upload' || record.userId !== String(userId)) return null;
    const stored = fromRecord(record);
    if (stored.status === 'interrupted') {
      await removeFiles(stored.files);
      Object.assign(stored, {
        files: null,
        status: 'cancelled',
        error: 'Processing was cancelled.',
        finishedAt: Date.now(),
      });
      persist(stored);
    }
    return view(stored);
  }
  if (job.userId !== userId) return null;
  if (job.status === 'queued') {
    queue.splice(queue.indexOf(job), 1);
    job.status = 'cancelled';
    job.error = 'Processing was cancelled.';
    job.finishedAt = Date.now();
    const files = job.files || [];
    job.files = null;
    persist(job);
    await Promise.all(files.map((file) => fs.rm(file.path, { force: true }).catch(() => {})));
  } else if (job.status === 'running') job.controller.abort();
  return view(job);
}

/** Resolves when the job leaves the queue (tests and graceful shutdown). */
export async function waitForIngestionJob(userId, id, { intervalMs = 25 } = {}) {
  for (;;) {
    const job = getIngestionJob(userId, id);
    if (!job || !ACTIVE.includes(job.status)) return job;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

export { INTERRUPTED_MESSAGE };
