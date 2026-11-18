// Chunked, resumable uploads with background indexing for the existing upload
// section (Knowledge files/folders, Workspace imports, large chat attachments).
// Each file is sent in server-sized chunks; if the app closes or the network
// drops, choosing the same files again resumes from the chunks already stored.
// The server then indexes the batch in a background job that this helper polls.
// Result shape matches POST /upload: { documents, skipped, warnings }.

export const RESUMABLE_MIN_BYTES = 8 * 1024 * 1024;
const ARCHIVE = /\.(?:zip|rar)$/i;

/** Large files, archives and many-file batches go through the resumable pipeline. */
export function needsResumableUpload(files) {
  const list = Array.from(files || []);
  return (
    list.length > 20 ||
    list.some((file) => ARCHIVE.test(file.name) || file.size >= RESUMABLE_MIN_BYTES)
  );
}

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });

const errorMessage = (error) => error?.response?.data?.error || error?.message || 'Upload failed.';

// Network drops, server restarts and rate limits are retried; a 4xx answer is final.
async function withRetry(fn, signal, attempts = 5) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      const status = error?.response?.status;
      const retryable = !status || status >= 500 || status === 429;
      if (signal?.aborted || !retryable || attempt >= attempts) throw error;
      await sleep(Math.min(8000, 500 * 2 ** (attempt - 1)), signal);
    }
  }
}

async function runLimited(items, limit, worker) {
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await worker(items[next++]);
  });
  await Promise.all(lanes);
}

/**
 * @param {import('axios').AxiosInstance} client the app's authenticated API client
 * @param {File[]|FileList} files
 * @param {{ purpose?: string, workspaceId?: string, relativePaths?: string[],
 *   onProgress?: (p: { phase: 'uploading', loaded: number, total: number } |
 *     { phase: 'indexing', completed: number, total: number, name?: string }) => void,
 *   signal?: AbortSignal, pollMs?: number, concurrency?: number }} options
 */
export async function uploadResumable(
  client,
  files,
  {
    purpose = 'knowledge',
    workspaceId,
    relativePaths,
    onProgress,
    signal,
    pollMs = 1000,
    concurrency = 3,
  } = {},
) {
  const list = Array.from(files || []);
  const totalBytes = list.reduce((sum, file) => sum + (file.size || 0), 0) || 1;
  let loaded = 0;
  const report = () => onProgress?.({ phase: 'uploading', loaded, total: totalBytes });
  const sessionIds = [];
  const skipped = [];
  for (const [index, file] of list.entries()) {
    signal?.throwIfAborted();
    const relativePath = relativePaths?.[index] || file.webkitRelativePath || undefined;
    let session;
    try {
      ({ data: session } = await withRetry(
        () =>
          client.post(
            '/upload/sessions',
            {
              name: file.name,
              size: file.size,
              relativePath,
              fingerprint: `${relativePath || file.name}|${file.size}|${file.lastModified || 0}`,
            },
            { signal },
          ),
        signal,
      ));
    } catch (error) {
      if (signal?.aborted) throw error;
      // One unusable file (empty, too large, unsafe name) must not stop a folder upload.
      if (error?.response?.status >= 400 && error.response.status < 500) {
        skipped.push({ name: relativePath || file.name, reason: errorMessage(error) });
        loaded += file.size || 0;
        report();
        continue;
      }
      throw error;
    }
    const received = new Set(session.received || []);
    const length = (chunk) => Math.min(session.chunkSize, session.size - chunk * session.chunkSize);
    for (const chunk of received) loaded += length(chunk);
    report();
    const missing = [];
    for (let chunk = 0; chunk < session.totalChunks; chunk++)
      if (!received.has(chunk)) missing.push(chunk);
    await runLimited(missing, concurrency, async (chunk) => {
      const start = chunk * session.chunkSize;
      const blob = file.slice(start, start + length(chunk));
      await withRetry(
        () =>
          client.put(`/upload/sessions/${session.id}/chunks/${chunk}`, blob, {
            headers: { 'Content-Type': 'application/octet-stream' },
            signal,
            timeout: 300000,
          }),
        signal,
      );
      loaded += length(chunk);
      report();
    });
    sessionIds.push(session.id);
  }
  if (!sessionIds.length) return { documents: [], skipped, warnings: [] };

  const { data: queued } = await withRetry(
    () => client.post('/upload/jobs', { sessionIds, purpose, workspaceId }, { signal }),
    signal,
  );
  try {
    for (let job = queued; ;) {
      onProgress?.({
        phase: 'indexing',
        completed: job.completed || 0,
        total: job.total || sessionIds.length,
        name: job.current || undefined,
      });
      if (job.status === 'done')
        return {
          documents: job.documents || [],
          skipped: [...skipped, ...(job.skipped || [])],
          warnings: job.warnings || [],
        };
      // "interrupted": the backend restarted mid-job (OPS-01); the job waits for a Retry in Tasks.
      if (['failed', 'cancelled', 'interrupted'].includes(job.status))
        throw new Error(job.error || 'The files could not be processed.');
      await sleep(pollMs, signal);
      ({ data: job } = await withRetry(
        () => client.get(`/upload/jobs/${queued.id}`, { signal }),
        signal,
      ));
    }
  } catch (error) {
    if (signal?.aborted) await client.delete(`/upload/jobs/${queued.id}`).catch(() => {});
    throw error;
  }
}
