import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AppService } from '../services/AppService.js';

// A throwaway folder tree stands in for a drive / the user's folders; drive search is switched off.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'target-words-'));
const touch = (...p) => {
  fs.mkdirSync(path.join(root, ...p.slice(0, -1)), { recursive: true });
  fs.writeFileSync(path.join(root, ...p), 'x');
};
touch('Films', 'Tamil', 'Jailer 2 [Tamil]-1080P.mp4');
touch('Films', 'Tamil', 'Jailer 2 [Tamil]-1080P.srt');
touch('Usual', 'Rain Song 7.mp3');
touch('Usual', 'Notes about jailer 2.txt');
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

function service() {
  const app = new AppService(
    { request: async () => true },
    {
      registry: { directory: null, apps: [], aliases: {}, errors: [] },
      permissions: { levelFor: () => 'modify' },
      targetRoots: [path.join(root, 'Usual')],
    },
  );
  app.driveRoots = async () => [];
  return app;
}

test('a folder path in the request is understood and searched deeply; the movie wins over its subtitle', async () => {
  const r = await service().resolveTarget({ query: `jailer 2 movie location ${path.join(root, 'Films')}` });
  assert.equal(r.status, 'TARGET_RESOLVED', r.message);
  assert.equal(path.basename(r.target.path), 'Jailer 2 [Tamil]-1080P.mp4');
});

test('without a location the usual folders are searched; words, not exact names, are matched', async () => {
  const r = await service().resolveTarget({ query: 'rain song 7' });
  assert.equal(path.basename(r.target.path), 'Rain Song 7.mp3');
  const movie = await service().resolveTarget({ query: 'jailer 2 movie' });
  assert.equal(movie.status, 'TARGET_NOT_FOUND', 'the .txt is not a movie, and Films is not a usual folder');
  assert.match(movie.message, /No file matching .jailer 2. was found/);
});

test('a named location without the file falls back to the usual folders and says where it was found', async () => {
  const r = await service().resolveTarget({
    query: `rain song 7 location ${path.join(root, 'Films')}`,
  });
  assert.equal(path.basename(r.target.path), 'Rain Song 7.mp3');
  assert.match(r.note, /^Not found in .*Films; found in .*Usual\.$/);
});

test('existing full paths and nothing-to-match requests keep their old behaviour', async () => {
  const file = path.join(root, 'Usual', 'Rain Song 7.mp3');
  assert.equal(
    (await service().resolveTarget({ query: file })).target.path.toLowerCase(),
    fs.realpathSync.native(file).toLowerCase(),
  );
  assert.equal((await service().resolveTarget({ query: 'the movie' })).success, false);
});
