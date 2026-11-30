import test from 'node:test';
import assert from 'node:assert/strict';
import { needsResumableUpload, uploadResumable } from './resumableUpload.js';

const file = (name, size, extra = {}) => {
  const blob = new Blob([new Uint8Array(size).fill(65)]);
  return Object.assign(blob, { name, lastModified: 7, ...extra });
};

function fakeServer({ received = [], failFirstPut = false, rejectNames = [] } = {}) {
  const calls = [];
  let failed = !failFirstPut;
  let polls = 0;
  const client = {
    async post(url, body) {
      calls.push(['POST', url, body]);
      if (url === '/upload/sessions') {
        if (rejectNames.includes(body.name))
          throw Object.assign(new Error('bad'), {
            response: { status: 400, data: { error: 'The file is empty.' } },
          });
        return {
          data: {
            id: `s-${body.name}`,
            size: body.size,
            chunkSize: 4,
            totalChunks: Math.ceil(body.size / 4),
            received,
          },
        };
      }
      return { data: { id: 'job-1', status: 'queued', total: body.sessionIds.length } };
    },
    async put(url, blob) {
      calls.push(['PUT', url, blob.size]);
      if (!failed) {
        failed = true;
        throw new Error('network down'); // no response → retried
      }
      return { data: {} };
    },
    async get(url) {
      calls.push(['GET', url]);
      polls++;
      return {
        data:
          polls < 2
            ? { status: 'running', completed: 0, total: 1, current: 'a.txt' }
            : {
                status: 'done',
                completed: 1,
                total: 1,
                documents: [{ id: 'd1', name: 'a.txt' }],
                skipped: [],
                warnings: [],
              },
      };
    },
    async delete(url) {
      calls.push(['DELETE', url]);
      return { data: {} };
    },
  };
  return { client, calls };
}

test('large files, archives and big batches use the resumable pipeline', () => {
  assert.equal(needsResumableUpload([file('a.txt', 10)]), false);
  assert.equal(needsResumableUpload([file('a.zip', 10)]), true);
  assert.equal(needsResumableUpload([file('a.pdf', 9 * 1024 * 1024)]), true);
  assert.equal(
    needsResumableUpload(Array.from({ length: 21 }, (_, i) => file(`${i}.txt`, 1))),
    true,
  );
});

test('resumes from received chunks, retries a dropped chunk, then polls the job to the result', async () => {
  const { client, calls } = fakeServer({ received: [0], failFirstPut: true });
  const progress = [];
  const result = await uploadResumable(
    client,
    [file('a.txt', 10, { webkitRelativePath: 'F/a.txt' })],
    {
      pollMs: 1,
      onProgress: (p) => progress.push(p),
    },
  );
  assert.deepEqual(result.documents, [{ id: 'd1', name: 'a.txt' }]);
  const session = calls.find((c) => c[1] === '/upload/sessions')[2];
  assert.equal(session.relativePath, 'F/a.txt');
  assert.equal(session.fingerprint, 'F/a.txt|10|7');
  // Chunk 0 was already on the server; chunk 1 failed once and was sent again; chunk 2 is 2 bytes.
  const puts = calls.filter((c) => c[0] === 'PUT').map((c) => c[1].split('/').pop());
  assert.deepEqual(
    puts.filter((n) => n === '0'),
    [],
  );
  assert.equal(puts.filter((n) => n === '1').length + puts.filter((n) => n === '2').length, 3);
  assert.equal(calls.find((c) => c[1] === '/upload/jobs')[2].purpose, 'knowledge');
  assert.ok(progress.some((p) => p.phase === 'uploading' && p.loaded === 10));
  assert.ok(progress.some((p) => p.phase === 'indexing' && p.name === 'a.txt'));
});

test('a rejected file is reported as skipped without stopping the folder', async () => {
  const { client } = fakeServer({ rejectNames: ['empty.txt'] });
  const result = await uploadResumable(client, [file('empty.txt', 1), file('a.txt', 4)], {
    pollMs: 1,
  });
  assert.deepEqual(result.skipped, [{ name: 'empty.txt', reason: 'The file is empty.' }]);
  assert.equal(result.documents.length, 1);
});
