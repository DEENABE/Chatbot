/**
 * Explicit, admin-triggered retraining with a promotion gate. Never runs automatically.
 *
 *   base dataset + VERIFIED user corrections (training split only)  ->  worker-thread training  ->  new user version
 *   -> promoted (activated) only if its held-out test macro-F1 is not worse than the active model's by more than
 *      `tolerance`; otherwise saved as an inactive candidate that an admin may activate or ignore.
 * One job at a time; the previous active version stays available for rollback.
 */
import { Worker } from 'node:worker_threads';
import { randomUUID } from 'node:crypto';
import {
  loadDataset,
  loadChallenge,
  challengeTextSet,
  mergeVerifiedFeedback,
} from './dataset/datasetTools.js';
import {
  saveModelVersion,
  setActiveVersion,
  nextVersionName,
  activeVersionName,
  locateVersion,
  userModelsDir,
} from './modelStore.js';
import { verifiedFeedbackExamples } from '../services/routingLog.js';
import { intentRegistry } from '../intent/intentRegistry.js';
import { resetHybridRouter } from '../services/hybridRouter.js';
import fs from 'node:fs';

const jobs = new Map();
let running = null;

export function retrainStatus(id) {
  return jobs.get(id) || null;
}

export function startRetrain({ tolerance = 0.01, requestedBy = null } = {}) {
  if (running) {
    const error = new Error('a retraining job is already running');
    error.status = 409;
    error.jobId = running;
    throw error;
  }
  const id = randomUUID();
  const challenge = loadChallenge();
  const merged = mergeVerifiedFeedback(loadDataset(), verifiedFeedbackExamples(), {
    challengeTexts: challengeTextSet(challenge),
    knownIntents: new Set(intentRegistry().ids()),
  });
  const version = nextVersionName();
  const job = {
    id,
    version,
    state: 'running',
    startedAt: new Date().toISOString(),
    requestedBy,
    feedback: { added: merged.added.length, rejected: merged.rejected.length },
  };
  jobs.set(id, job);
  running = id;
  const worker = new Worker(new URL('./retrainWorker.js', import.meta.url), {
    workerData: { rows: merged.rows, challenge, version },
    // The worker needs none of the host's Node flags (Electron or CLI flags can be invalid for a worker).
    execArgv: [],
  });
  const finish = (patch) => {
    Object.assign(job, patch, { finishedAt: new Date().toISOString() });
    running = null;
  };
  worker.once('message', (message) => {
    if (!message.ok) return finish({ state: 'failed', error: message.error });
    try {
      saveModelVersion(message.model, userModelsDir());
      const activeFile = locateVersion(activeVersionName() || '');
      const activeF1 = activeFile
        ? (JSON.parse(fs.readFileSync(activeFile, 'utf8')).metrics?.test?.macroF1 ?? 0)
        : 0;
      const candidateF1 = message.summary.test?.macroF1 ?? 0;
      const promoted = candidateF1 >= activeF1 - tolerance;
      if (promoted) {
        setActiveVersion(version, userModelsDir());
        resetHybridRouter();
      }
      finish({
        state: 'done',
        promoted,
        summary: message.summary,
        comparedTo: { macroF1: activeF1 },
      });
    } catch (error) {
      finish({ state: 'failed', error: error.message });
    }
  });
  worker.once('error', (error) => finish({ state: 'failed', error: error.message }));
  worker.once('exit', (code) => {
    if (job.state === 'running')
      finish({ state: 'failed', error: `worker exited with code ${code}` });
  });
  return job;
}
