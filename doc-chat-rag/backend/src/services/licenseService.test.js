import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  canonicalizeJson,
  generateKeyPair,
  getMachineFingerprint,
  installLicense,
  removeLicense,
  signLicensePayload,
  verifyLicenseDocument,
} from './licenseService.js';

const FUTURE = '2028-01-01T00:00:00.000Z';
const ISSUED = '2026-01-01T00:00:00.000Z';

test('canonicalizeJson produces identical output regardless of key order', () => {
  const a = canonicalizeJson({ b: 2, a: { y: 1, x: [3, { z: 1, a: 0 }] } });
  const b = canonicalizeJson({ a: { x: [3, { a: 0, z: 1 }], y: 1 }, b: 2 });
  assert.equal(a, b);
});

test('getMachineFingerprint returns deterministic CHK-XXXX formatted fingerprint', () => {
  const fp1 = getMachineFingerprint();
  const fp2 = getMachineFingerprint();
  assert.equal(fp1, fp2);
  assert.match(fp1, /^CHK-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/);
});

test('Ed25519 sign + verify succeeds for JSON and Base64 formats and catches tampering', () => {
  const { publicKeyPem, privateKeyPem } = generateKeyPair();
  const otherKeys = generateKeyPair();

  const signed = signLicensePayload(
    {
      licenseId: 'LIC-TEST-001',
      customer: 'Acme Legal LLP',
      tier: 'enterprise',
      maxUsers: 25,
      modules: ['chat', 'rag', 'docintel', 'memory', 'translator'],
      deployModes: ['local', 'lan'],
      issuedAt: ISSUED,
      expiresAt: FUTURE,
      graceDays: 7,
    },
    privateKeyPem,
  );

  // Verify raw object
  const resObj = verifyLicenseDocument(signed, {
    publicKeyPem,
    now: '2026-11-28T00:00:00.000Z',
    deployMode: 'lan',
    requiredModule: 'translator',
    activeUsers: 12,
  });
  assert.equal(resObj.valid, true);
  assert.equal(resObj.status, 'active');
  assert.equal(resObj.customer, 'Acme Legal LLP');
  assert.equal(resObj.seatsExceeded, false);

  // Verify single-line Base64 copy/paste format
  const base64Key = Buffer.from(JSON.stringify(signed), 'utf8').toString('base64');
  const resB64 = verifyLicenseDocument(base64Key, {
    publicKeyPem,
    now: '2026-11-28T00:00:00.000Z',
  });
  assert.equal(resB64.valid, true);

  // Tampering with payload must fail signature verification
  const tampered = {
    ...signed,
    payload: { ...signed.payload, maxUsers: 9999 },
  };
  const resTampered = verifyLicenseDocument(tampered, {
    publicKeyPem,
    now: '2026-11-28T00:00:00.000Z',
  });
  assert.equal(resTampered.valid, false);
  assert.equal(resTampered.status, 'invalid_signature');

  // Wrong public key must fail
  const resWrongKey = verifyLicenseDocument(signed, {
    publicKeyPem: otherKeys.publicKeyPem,
    now: '2026-11-28T00:00:00.000Z',
  });
  assert.equal(resWrongKey.valid, false);
  assert.equal(resWrongKey.status, 'invalid_signature');
});

test('enforces expiry, grace period, machine lock, deploy mode, module, and seats', () => {
  const { publicKeyPem, privateKeyPem } = generateKeyPair();
  const signed = signLicensePayload(
    {
      customer: 'Beta Audits',
      tier: 'pro',
      maxUsers: 5,
      modules: ['chat', 'rag'],
      deployModes: ['local'],
      machineId: 'CHK-1111-2222-3333-4444',
      issuedAt: '2026-01-01T00:00:00.000Z',
      expiresAt: '2026-06-01T00:00:00.000Z',
      graceDays: 7,
    },
    privateKeyPem,
  );

  // Wrong machine rejected
  const wrongMachine = verifyLicenseDocument(signed, {
    publicKeyPem,
    now: '2026-03-01T00:00:00.000Z',
    machineId: 'CHK-AAAA-BBBB-CCCC-DDDD',
  });
  assert.equal(wrongMachine.valid, false);
  assert.equal(wrongMachine.status, 'machine_mismatch');

  // LAN mode rejected on local-only pro license
  const lanDenied = verifyLicenseDocument(signed, {
    publicKeyPem,
    now: '2026-03-01T00:00:00.000Z',
    machineId: 'CHK-1111-2222-3333-4444',
    deployMode: 'lan',
  });
  assert.equal(lanDenied.valid, false);
  assert.equal(lanDenied.status, 'deploy_mode_not_licensed');

  // Unlicensed module rejected
  const modDenied = verifyLicenseDocument(signed, {
    publicKeyPem,
    now: '2026-03-01T00:00:00.000Z',
    machineId: 'CHK-1111-2222-3333-4444',
    deployMode: 'local',
    requiredModule: 'translator',
  });
  assert.equal(modDenied.valid, false);
  assert.equal(modDenied.status, 'module_not_licensed');

  // Grace period allowed with warning
  const inGrace = verifyLicenseDocument(signed, {
    publicKeyPem,
    now: '2026-06-04T00:00:00.000Z',
    machineId: 'CHK-1111-2222-3333-4444',
    deployMode: 'local',
    requiredModule: 'rag',
  });
  assert.equal(inGrace.valid, true);
  assert.equal(inGrace.status, 'grace');
  assert.equal(inGrace.inGracePeriod, true);
  assert.ok(inGrace.warning);

  // Past grace period rejected as expired
  const expired = verifyLicenseDocument(signed, {
    publicKeyPem,
    now: '2026-06-15T00:00:00.000Z',
    machineId: 'CHK-1111-2222-3333-4444',
  });
  assert.equal(expired.valid, false);
  assert.equal(expired.status, 'expired');

  // Seat overage flagged
  const overSeats = verifyLicenseDocument(signed, {
    publicKeyPem,
    now: '2026-03-01T00:00:00.000Z',
    machineId: 'CHK-1111-2222-3333-4444',
    activeUsers: 6,
  });
  assert.equal(overSeats.valid, true);
  assert.equal(overSeats.seatsExceeded, true);
});

test('installLicense rejects invalid files before touching disk and atomically installs valid files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chanakya-lic-test-'));
  const filePath = path.join(dir, 'chanakya.lic');
  try {
    const { publicKeyPem, privateKeyPem } = generateKeyPair();
    assert.throws(
      () => installLicense('{"payload":{},"signature":"bad"}', { publicKeyPem, filePath }),
      /signature|malformed/i,
    );
    assert.equal(fs.existsSync(filePath), false);

    const validSigned = signLicensePayload(
      {
        customer: 'Install Test Co',
        tier: 'office',
        maxUsers: 10,
        deployModes: ['local', 'lan'],
        issuedAt: new Date(Date.now() - 60_000).toISOString(),
        expiresAt: new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString(),
      },
      privateKeyPem,
    );
    installLicense(JSON.stringify(validSigned), { publicKeyPem, filePath });
    assert.equal(fs.existsSync(filePath), true);
    assert.equal(removeLicense(filePath), true);
    assert.equal(fs.existsSync(filePath), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
