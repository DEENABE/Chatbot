import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cliPath = path.resolve(__dirname, '../../scripts/license-cli.mjs');

function httpRequest(port, { method = 'GET', reqPath = '/', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? (typeof body === 'string' ? body : JSON.stringify(body)) : null;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers: {
          ...(payload !== null ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            // non-JSON response (e.g. CSV)
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

test('End-to-end Enterprise Controls: CLI keygen/issue/verify + LAN guards + strict license + global audit chain', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'chanakya-ent-e2e-'));
  const keysDir = path.join(tempRoot, 'keys');
  const dataDir = path.join(tempRoot, 'data');
  const licFile = path.join(tempRoot, 'customer.lic');

  try {
    // 1. Vendor CLI: keygen, machine-id, issue (maxUsers=1, modules=chat,rag,docintel,memory — NO translator), verify
    execFileSync(process.execPath, [cliPath, 'keygen', '--out-dir', keysDir], { encoding: 'utf8' });
    const machineId = execFileSync(process.execPath, [cliPath, 'machine-id'], {
      encoding: 'utf8',
    }).trim();
    assert.match(machineId, /^CHK-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/);

    const privKey = path.join(keysDir, 'vendor.private.pem');
    const pubKey = path.join(keysDir, 'vendor.public.pem');

    execFileSync(
      process.execPath,
      [
        cliPath,
        'issue',
        '--private-key',
        privKey,
        '--customer',
        'E2E Legal Corp',
        '--tier',
        'office',
        '--max-users',
        '1',
        '--modules',
        'chat,rag,docintel,memory',
        '--deploy-modes',
        'local,lan',
        '--machine-id',
        machineId,
        '--days',
        '30',
        '--out',
        licFile,
      ],
      { encoding: 'utf8' },
    );

    const verifyOut = execFileSync(
      process.execPath,
      [cliPath, 'verify', '--public-key', pubKey, '--file', licFile],
      { encoding: 'utf8' },
    );
    assert.equal(JSON.parse(verifyOut).valid, true);

    // 2. Boot backend Express app inside a child-safe isolated environment
    // Configure env BEFORE dynamic import of app.js
    process.env.APP_DATA_PATH = dataDir;
    process.env.DEPLOY_MODE = 'lan';
    process.env.HOST = '127.0.0.1';
    process.env.ALLOW_PRIVATE_LAN_HOSTS = 'true';
    process.env.LICENSE_ENFORCEMENT = 'strict';
    process.env.LICENSE_PUBLIC_KEY_FILE = pubKey;

    const { app } = await import('../app.js');
    const { db } = await import('../services/db.js');

    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = server.address().port;

    try {
      // 3. Health endpoint reflects LAN mode + strict unlicensed state
      const health = await httpRequest(port, { reqPath: '/api/health' });
      assert.equal(health.status, 200);
      assert.equal(health.json.deployMode, 'lan');
      assert.equal(health.json.localOnly, false);
      assert.equal(health.json.license.enforcement, 'strict');
      assert.equal(health.json.license.valid, false);

      // 4. LAN Host/Origin guard: blocks public internet host, permits private RFC1918 LAN host
      const blockedPublic = await httpRequest(port, {
        reqPath: '/api/health',
        headers: { Host: 'evil.com' },
      });
      assert.equal(blockedPublic.status, 403);

      const allowedLan = await httpRequest(port, {
        reqPath: '/api/health',
        headers: { Host: `192.168.1.50:${port}`, Origin: `http://192.168.1.50:${port}` },
      });
      assert.equal(allowedLan.status, 200);

      // 5. Bootstrap first user succeeds so operator can install license, but AI routes stay blocked (402)
      const reg1 = await httpRequest(port, {
        method: 'POST',
        reqPath: '/api/auth/register',
        body: { username: 'admin1', displayName: 'Admin One', password: 'StrongPassword123!' },
      });
      assert.equal(reg1.status, 201);
      const token = reg1.json.token;
      const authHeader = { Authorization: `Bearer ${token}` };

      // 2nd registration blocked while unlicensed
      const reg2Before = await httpRequest(port, {
        method: 'POST',
        reqPath: '/api/auth/register',
        body: { username: 'user2', displayName: 'User Two', password: 'StrongPassword123!' },
      });
      assert.equal(reg2Before.status, 403);

      // Licensed module blocked before install (402 Payment Required)
      const docsBefore = await httpRequest(port, {
        reqPath: '/api/documents',
        headers: authHeader,
      });
      assert.equal(docsBefore.status, 402);

      // 6. Install signed license via API
      const signedLicText = fs.readFileSync(licFile, 'utf8');
      const installRes = await httpRequest(port, {
        method: 'POST',
        reqPath: '/api/license/install',
        headers: authHeader,
        body: { license: signedLicText },
      });
      assert.equal(installRes.status, 201);
      assert.equal(installRes.json.valid, true);
      assert.equal(installRes.json.customer, 'E2E Legal Corp');

      // Licensed RAG module now unlocked!
      const docsAfter = await httpRequest(port, {
        reqPath: '/api/documents',
        headers: authHeader,
      });
      assert.equal(docsAfter.status, 200);

      // Unlicensed module (translator) remains blocked with 403!
      const translateBlocked = await httpRequest(port, {
        reqPath: '/api/translate/status',
        headers: authHeader,
      });
      assert.equal(translateBlocked.status, 403);
      assert.equal(translateBlocked.json.licenseStatus, 'module_not_licensed');

      // Seat limit (maxUsers=1) still blocks 2nd registration!
      const reg2SeatLimit = await httpRequest(port, {
        method: 'POST',
        reqPath: '/api/auth/register',
        body: { username: 'user2', displayName: 'User Two', password: 'StrongPassword123!' },
      });
      assert.equal(reg2SeatLimit.status, 403);
      assert.match(reg2SeatLimit.json.error, /seat limit/i);

      // 7. Global Audit API: denied for regular user, allowed once promoted to Admin
      const auditDenied = await httpRequest(port, {
        reqPath: '/api/audit',
        headers: authHeader,
      });
      assert.equal(auditDenied.status, 403);

      db.prepare("UPDATE users SET role = 'Admin' WHERE id = ?").run(reg1.json.user.id);

      const auditList = await httpRequest(port, {
        reqPath: '/api/audit',
        headers: authHeader,
      });
      assert.equal(auditList.status, 200);
      assert.ok(auditList.json.total >= 4);
      const actions = auditList.json.entries.map((e) => e.action);
      assert.ok(actions.includes('REGISTER_SUCCESS'));
      assert.ok(actions.includes('LICENSE_INSTALLED'));
      assert.ok(actions.includes('LICENSE_ACCESS_DENIED'));
      assert.ok(actions.includes('LICENSE_SEAT_LIMIT_REACHED'));

      // Verify tamper-evident SHA-256 chain
      const verifyChain = await httpRequest(port, {
        reqPath: '/api/audit/verify',
        headers: authHeader,
      });
      assert.equal(verifyChain.status, 200);
      assert.equal(verifyChain.json.valid, true);
      assert.equal(verifyChain.json.checked, auditList.json.total);

      // Export CSV
      const csvRes = await httpRequest(port, {
        reqPath: '/api/audit/export?format=csv',
        headers: authHeader,
      });
      assert.equal(csvRes.status, 200);
      assert.match(csvRes.headers['content-type'], /text\/csv/i);
      assert.ok(csvRes.text.includes('LICENSE_INSTALLED'));
    } finally {
      await new Promise((resolve) => server.close(resolve));
      db.close();
    }
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
