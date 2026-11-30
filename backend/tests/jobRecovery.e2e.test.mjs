// OPS-01 acceptance test (Enterprise Architecture Blueprint §13): a restart during background
// ingestion leaves a safe, recoverable state. The "crashed" process is one instance of the queue
// module whose job never finishes; the "restarted" backend is a fresh instance of the same module
// (imported under another URL, so it has its own in-memory state) over the same SQLite database.
import '../test/helpers/isolatedAppData.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

process.env.OLLAMA_URL = 'http://127.0.0.1:1'; // no model: documents index keyword-only, offline

const { config } = await import('../src/config.js');
const { db } = await import('../src/services/db.js');
const { registerUser } = await import('../src/services/authService.js');
const { jobStore } = await import('../src/services/jobStore.js');
const { JobRegistry } = await import('../src/docintel/stores.js');
const { ingestionTask, documentTask } = await import('../src/services/taskMonitor.js');
fs.mkdirSync(config.uploadDir, { recursive: true });
const owner = (await registerUser('ops-owner', 'Owner', 'correct horse 5')).id;
const stranger = (await registerUser('ops-stranger', 'Stranger', 'correct horse 6')).id;

/** A file staged the way takeCompletedUploads leaves it in the uploads folder. */
const staged = (name, text, relativePath = undefined) => {
  const file = path.join(config.uploadDir, `${Date.now()}-${crypto.randomUUID()}.txt`);
  fs.writeFileSync(file, text);
  return {
    path: file,
    originalname: name,
    relativePath,
    size: Buffer.byteLength(text),
    mimetype: '',
  };
};

let generation = 0;
/** A process that dies: reports progress on the first file, then never returns. */
const crashingProcess = async () => {
  const queue = await import(`../src/services/ingestionQueue.js?crash=${++generation}`);
  queue.configureIngestionQueue({
    indexer: (files, _userId, { onProgress }) => {
      onProgress({
        completed: 1,
        total: files.length,
        name: files[0].originalname,
        status: 'indexing',
      });
      return new Promise(() => {});
    },
  });
  return queue;
};
const until = async (check) => {
  for (let i = 0; i < 200; i++) {
    const value = check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('timed out');
};
/** Starts an upload in the crashing process and waits until it is mid-run, as seen in SQLite. */
const crashMidway = async (files) => {
  const crashed = await crashingProcess();
  const { id } = await crashed.enqueueIngestion(files, owner, { purpose: 'knowledge' });
  await until(() => jobStore.get(id)?.status === 'running' && jobStore.get(id).completed === 1);
  return id;
};
const restart = async () => {
  const fresh = await import(`../src/services/ingestionQueue.js?restart=${++generation}`);
  return { queue: fresh, recovered: fresh.recoverIngestionJobs() };
};
const docCount = (name) =>
  db.prepare('SELECT COUNT(*) n FROM documents WHERE userId = ? AND name = ?').get(owner, name).n;

test('a restart mid-upload reads back as interrupted with its files kept, and Retry finishes it', async () => {
  // Policy.txt is indexed fully before the crash, so the retry must reuse it, not duplicate it.
  const { queue: earlier } = await restart();
  const seed = await earlier.enqueueIngestion(
    [staged('Policy.txt', 'Casual leave is 12 days.', 'hr/Policy.txt')],
    owner,
  );
  assert.equal((await earlier.waitForIngestionJob(owner, seed.id)).status, 'done');

  const files = [
    staged('Policy.txt', 'Casual leave is 12 days.', 'hr/Policy.txt'),
    staged('Payroll.txt', 'Salaries are paid on the last working day.', 'hr/Payroll.txt'),
  ];
  const id = await crashMidway(files);

  const { queue: restarted, recovered } = await restart();
  assert.equal(recovered, 1, 'the job of the dead process is marked once');
  const job = restarted.getIngestionJob(owner, id);
  assert.deepEqual(
    [job.status, job.completed, job.total, job.retryable],
    ['interrupted', 1, 2, true],
  );
  assert.ok(
    files.every((f) => fs.existsSync(f.path)),
    'staged files are kept for a retry',
  );
  assert.equal(restarted.getIngestionJob(stranger, id), null, "another user can't see it");
  assert.equal(await restarted.retryIngestionJob(stranger, id), null, 'or retry it');

  const task = ingestionTask(restarted.listIngestionJobs(owner).find((j) => j.id === id));
  assert.equal(task.status, 'interrupted');
  assert.equal(task.progress, 50);
  assert.deepEqual(task.retry, { kind: 'upload', id });
  assert.deepEqual(task.cancel, { kind: 'upload', id });

  const retried = await restarted.retryIngestionJob(owner, id);
  assert.deepEqual([retried.id, retried.status, retried.attempts], [id, 'queued', 2]);
  const finished = await restarted.waitForIngestionJob(owner, id);
  assert.equal(finished.status, 'done');
  assert.equal(finished.documents.length, 2);
  assert.equal(finished.documents.find((d) => d.name === 'Policy.txt').unchanged, true);
  assert.equal(docCount('Policy.txt'), 1, 'the file indexed before the crash is not duplicated');
  assert.equal(docCount('Payroll.txt'), 1);
  assert.ok(
    files.every((f) => !fs.existsSync(f.path)),
    'staged files are removed once indexed',
  );
  await assert.rejects(
    restarted.retryIngestionJob(owner, id),
    /Only an upload that was interrupted/,
  );
});

test('an interrupted upload can be discarded, and a retry without its files fails cleanly', async () => {
  const kept = [staged('Notes.txt', 'Meeting notes.')];
  const discardId = await crashMidway(kept);
  const lost = [staged('Gone.txt', 'This file disappears.')];
  const lostId = await crashMidway(lost);
  const { queue: restarted, recovered } = await restart();
  assert.equal(recovered, 2);

  const discarded = await restarted.cancelIngestionJob(owner, discardId);
  assert.equal(discarded.status, 'cancelled');
  assert.ok(!fs.existsSync(kept[0].path), 'discarding removes the staged file');

  fs.rmSync(lost[0].path);
  await assert.rejects(restarted.retryIngestionJob(owner, lostId), /no longer available/);
  assert.equal(restarted.getIngestionJob(owner, lostId).status, 'failed');
});

test('document jobs that were running read back as interrupted after a restart', async () => {
  const before = new JobRegistry({ store: jobStore });
  const job = before.start(owner, 'generate', () => new Promise(() => {}), {
    label: 'Create Q3 report.pdf',
  });
  await until(() => jobStore.get(job.id)?.status === 'running');

  const after = new JobRegistry({ store: jobStore });
  assert.equal(after.recover(), 1);
  const listed = after.list(owner).find((j) => j.id === job.id);
  assert.deepEqual([listed.status, listed.label], ['interrupted', 'Create Q3 report.pdf']);
  assert.equal(after.get(owner, job.id).status, 'interrupted', 'the job route reads it too');
  assert.equal(after.get(stranger, job.id), null);
  assert.match(documentTask(listed).detail, /restarted/);
  assert.equal(after.recover(), 0, 'recovery is idempotent');
});
