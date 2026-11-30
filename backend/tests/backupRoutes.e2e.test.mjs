// OPS-02 route security: restoring replaces every account's data, so it needs a session, the
// caller's password, and an Admin account once one exists on this installation.
import '../test/helpers/isolatedAppData.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { default: express } = await import('express');
const { db } = await import('../src/services/db.js');
const { registerUser } = await import('../src/services/authService.js');
const { createSession } = await import('../src/services/sessionService.js');
const { createBackupRouter } = await import('../src/routes/backups.js');

const app = express();
app.use(express.json());
app.use('/api/backups', createBackupRouter());
const server = await new Promise((resolve) => {
  const s = app.listen(0, '127.0.0.1', () => resolve(s));
});
const base = `http://127.0.0.1:${server.address().port}/api/backups`;
test.after(() => server.close());

const account = async (name, password) => {
  const id = (await registerUser(name, name, password)).id;
  return { id, token: createSession(id).token, password };
};
const call = async (method, url, token, body) => {
  const response = await fetch(base + url, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: await response.json() };
};

test('backups need a session; restore needs the password, then Admin once one exists', async () => {
  const owner = await account('backup-route-owner', 'correct horse 8');
  const other = await account('backup-route-other', 'correct horse 9');
  assert.equal((await call('GET', '/')).status, 401);

  const made = await call('POST', '/', owner.token);
  assert.equal(made.status, 201);
  const id = made.body.backup.id;

  assert.equal(
    (await call('POST', `/${id}/restore`, owner.token, { password: 'wrong' })).status,
    401,
  );
  const forged = await call('POST', '/..%5C..%5Cdb/restore', owner.token, {
    password: owner.password,
  });
  assert.equal(forged.status, 400, 'a path-like backup id is rejected');

  // No Admin on this installation yet: the signed-in owner may restore with their password.
  const listed = await call('GET', '/', owner.token);
  assert.equal(listed.body.canRestore, true);
  const staged = await call('POST', `/${id}/restore`, owner.token, { password: owner.password });
  assert.equal(staged.status, 200);
  assert.equal(staged.body.pendingRestore.backupId, id);
  assert.equal((await call('DELETE', '/restore', owner.token)).body.cancelled, true);

  // Once an Admin exists, other accounts can no longer restore.
  db.prepare("UPDATE users SET role = 'Admin' WHERE id = ?").run(owner.id);
  assert.equal((await call('GET', '/', other.token)).body.canRestore, false);
  assert.equal(
    (await call('POST', `/${id}/restore`, other.token, { password: other.password })).status,
    403,
  );
  assert.equal(
    (await call('POST', `/${id}/restore`, owner.token, { password: owner.password })).status,
    200,
  );
  await call('DELETE', '/restore', owner.token);
});
