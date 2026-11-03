import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'avatar-test-'));
process.env.APP_DATA_PATH = dataDir;

const { default: express } = await import('express');
const { authRouter } = await import('../src/routes/auth.js');
const { db } = await import('../src/services/db.js');
const { createSession } = await import('../src/services/sessionService.js');
const { detectImageType } = await import('../src/services/avatarService.js');

const newUser = (username) => {
  const id = crypto.randomUUID();
  db.prepare(
    "INSERT INTO users (id, username, displayName, passwordHash, salt) VALUES (?, ?, 'Tester', 'x', 'y')",
  ).run(id, username);
  return { id, token: createSession(id).token };
};
const owner = newUser('avatar-owner');
const stranger = newUser('avatar-stranger');

const app = express();
app.use(express.json());
app.use('/api/auth', authRouter);
app.use((error, _request, response, _next) => {
  if (error.code === 'LIMIT_FILE_SIZE') return response.status(413).json({ error: 'too large' });
  response.status(error.status || 500).json({ error: error.message });
});
const server = await new Promise((resolve) => {
  const s = app.listen(0, '127.0.0.1', () => resolve(s));
});
const base = `http://127.0.0.1:${server.address().port}/api/auth`;
test.after(() => {
  server.close();
  try {
    db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  } catch {
    /* a temp folder left behind is harmless */
  }
});

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(32, 1),
]);
const upload = (user, bytes, type = 'image/png', name = 'me.png') => {
  const form = new FormData();
  form.append('avatar', new Blob([bytes], { type }), name);
  return fetch(`${base}/avatar`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${user.token}` },
    body: form,
  });
};
const get = (user, url = '/avatar') =>
  fetch(`${base}${url}`, { headers: { Authorization: `Bearer ${user.token}` } });

test('image types are recognised from their bytes', () => {
  assert.equal(detectImageType(PNG), 'image/png');
  assert.equal(
    detectImageType(Buffer.from([0xff, 0xd8, 0xff, 0xe0, ...Buffer.alloc(12)])),
    'image/jpeg',
  );
  assert.equal(detectImageType(Buffer.from('RIFF\0\0\0\0WEBPVP8 ', 'latin1')), 'image/webp');
  assert.equal(detectImageType(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')), null);
});

test('a profile picture is stored per user and reported on the profile', async () => {
  const saved = await upload(owner, PNG);
  assert.equal(saved.status, 200);
  const { avatarUpdatedAt } = await saved.json();
  assert.ok(avatarUpdatedAt);

  const picture = await get(owner);
  assert.equal(picture.status, 200);
  assert.equal(picture.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await picture.arrayBuffer()), PNG);
  assert.equal((await (await get(owner, '/me')).json()).user.avatarUpdatedAt, avatarUpdatedAt);

  assert.equal((await get(stranger)).status, 404, "another user's picture is never served");
  assert.equal((await (await get(stranger, '/me')).json()).user.avatarUpdatedAt, null);
});

test('non-images, disguised files and oversized pictures are refused', async () => {
  assert.equal((await upload(owner, Buffer.from('not an image at all'), 'image/png')).status, 400);
  assert.equal((await upload(owner, PNG, 'image/gif', 'me.gif')).status, 400);
  assert.equal((await upload(owner, PNG, 'image/jpeg', 'me.jpg')).status, 400);
  const big = Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024)]);
  assert.equal((await upload(owner, big)).status, 413);
  assert.equal((await get(owner)).status, 200, 'a refused upload keeps the previous picture');
});

test('removing the picture falls back to initials', async () => {
  const removed = await fetch(`${base}/avatar`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${owner.token}` },
  });
  assert.equal(removed.status, 200);
  assert.equal((await get(owner)).status, 404);
  assert.equal((await (await get(owner, '/me')).json()).user.avatarUpdatedAt, null);
});
