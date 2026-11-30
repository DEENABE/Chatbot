import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from '../config.js';
import { db } from './db.js';

/**
 * Offline Ed25519 enterprise licensing engine.
 *
 * Designed for 100% air-gapped / on-premise deployments:
 *   - Vendor holds an Ed25519 PRIVATE key (never shipped to customers).
 *   - Customer deployment holds only the Ed25519 PUBLIC key (via LICENSE_PUBLIC_KEY
 *     or LICENSE_PUBLIC_KEY_FILE) and a signed `chanakya.lic` JSON/Base64 file.
 *   - Verifies cryptographic authenticity, expiration (+ grace window), seat limit,
 *     licensed modules, allowed deployment modes (`local` / `lan`), and optional
 *     node-lock machine fingerprint — completely offline with zero network calls.
 */

export const LICENSE_FORMAT = 'chanakya-license-v1';
export const LICENSE_MODULES = Object.freeze(['chat', 'rag', 'docintel', 'memory', 'translator']);
export const LICENSE_DEPLOY_MODES = Object.freeze(['local', 'lan']);
export const LICENSE_TIERS = Object.freeze(['trial', 'starter', 'pro', 'office', 'enterprise']);

const MAX_CLOCK_SKEW_MS = 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Deterministic canonical JSON (deep-sorted object keys) for Ed25519 signing/verifying. */
export function canonicalizeJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(',')}]`;
  }
  const keys = Object.keys(value)
    .filter((key) => value[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalizeJson(value[key])}`).join(',')}}`;
}

/**
 * Generates a deterministic, privacy-preserving hardware/OS fingerprint for optional
 * node-locked enterprise licenses (formatted as `CHK-XXXX-XXXX-XXXX-XXXX`).
 */
export function getMachineFingerprint() {
  const macs = [];
  try {
    const interfaces = os.networkInterfaces() || {};
    for (const entries of Object.values(interfaces)) {
      for (const entry of entries || []) {
        if (entry && !entry.internal && entry.mac && entry.mac !== '00:00:00:00:00:00') {
          macs.push(entry.mac.toLowerCase());
        }
      }
    }
  } catch {
    // Restricted container/sandbox environments may limit network interface enumeration.
  }
  const uniqueMacs = [...new Set(macs)].sort();
  const cpuModel = os.cpus?.()?.[0]?.model || 'unknown-cpu';
  const seed = canonicalizeJson({
    platform: os.platform(),
    arch: os.arch(),
    hostname: String(os.hostname() || '').toLowerCase(),
    cpuModel: cpuModel.trim().toLowerCase(),
    macs: uniqueMacs,
  });
  const digest = crypto.createHash('sha256').update(seed).digest('hex').slice(0, 16).toUpperCase();
  return `CHK-${digest.slice(0, 4)}-${digest.slice(4, 8)}-${digest.slice(8, 12)}-${digest.slice(12, 16)}`;
}

/** Generates a new vendor Ed25519 keypair in PEM format. */
export function generateKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return { publicKeyPem: publicKey, privateKeyPem: privateKey };
}

/** Normalizes inline PEM env strings (supports literal `\n` escapes or Base64-encoded PEM). */
export function normalizePem(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.includes('-----BEGIN ')) {
    return trimmed.replace(/\\n/g, '\n');
  }
  try {
    const decoded = Buffer.from(trimmed, 'base64').toString('utf8').trim();
    if (decoded.includes('-----BEGIN ')) return decoded;
  } catch {
    // Not base64 PEM
  }
  return trimmed;
}

/** Validates and normalizes a license payload before signing. */
export function normalizeLicensePayload(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('License payload must be an object.');
  }
  const customer = String(input.customer || '').trim();
  if (!customer || customer.length > 200) {
    throw new Error('License customer name is required (1-200 chars).');
  }
  const licenseId = String(input.licenseId || `LIC-${new Date().getUTCFullYear()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`).trim();
  const tier = String(input.tier || 'office').trim().toLowerCase();
  if (!LICENSE_TIERS.includes(tier)) {
    throw new Error(`Invalid tier "${tier}". Must be one of: ${LICENSE_TIERS.join(', ')}.`);
  }

  const maxUsers = Number.isInteger(input.maxUsers) ? input.maxUsers : Number(input.maxUsers ?? 10);
  if (!Number.isInteger(maxUsers) || maxUsers < 0 || maxUsers > 1_000_000) {
    throw new Error('maxUsers must be a non-negative integer (0 = unlimited).');
  }

  const rawModules = Array.isArray(input.modules) && input.modules.length ? input.modules : [...LICENSE_MODULES];
  const modules = [...new Set(rawModules.map((m) => String(m).trim().toLowerCase()))];
  for (const mod of modules) {
    if (!LICENSE_MODULES.includes(mod)) {
      throw new Error(`Unknown module "${mod}". Allowed: ${LICENSE_MODULES.join(', ')}.`);
    }
  }

  const rawModes =
    Array.isArray(input.deployModes) && input.deployModes.length
      ? input.deployModes
      : tier === 'starter' || tier === 'pro'
        ? ['local']
        : ['local', 'lan'];
  const deployModes = [...new Set(rawModes.map((m) => String(m).trim().toLowerCase()))];
  for (const mode of deployModes) {
    if (!LICENSE_DEPLOY_MODES.includes(mode)) {
      throw new Error(`Unknown deployMode "${mode}". Allowed: ${LICENSE_DEPLOY_MODES.join(', ')}.`);
    }
  }

  const issuedAtDate = input.issuedAt ? new Date(input.issuedAt) : new Date();
  if (!Number.isFinite(issuedAtDate.getTime())) {
    throw new Error('issuedAt must be a valid ISO-8601 date.');
  }
  const expiresAtDate = new Date(input.expiresAt);
  if (!input.expiresAt || !Number.isFinite(expiresAtDate.getTime())) {
    throw new Error('expiresAt must be a valid ISO-8601 date.');
  }
  if (expiresAtDate.getTime() <= issuedAtDate.getTime()) {
    throw new Error('expiresAt must be later than issuedAt.');
  }

  const graceDays = Number.isInteger(input.graceDays) ? input.graceDays : Number(input.graceDays ?? 7);
  if (!Number.isInteger(graceDays) || graceDays < 0 || graceDays > 90) {
    throw new Error('graceDays must be an integer between 0 and 90.');
  }

  const machineId = input.machineId ? String(input.machineId).trim().toUpperCase() : null;
  const notes = input.notes ? String(input.notes).trim().slice(0, 500) : undefined;

  return {
    version: 1,
    licenseId,
    customer,
    tier,
    maxUsers,
    modules,
    deployModes,
    machineId,
    issuedAt: issuedAtDate.toISOString(),
    expiresAt: expiresAtDate.toISOString(),
    graceDays,
    ...(notes ? { notes } : {}),
  };
}

/** Signs a normalized license payload using the vendor Ed25519 private key. */
export function signLicensePayload(inputPayload, privateKeyPem) {
  const payload = normalizeLicensePayload(inputPayload);
  const key = crypto.createPrivateKey(normalizePem(privateKeyPem));
  const canonical = canonicalizeJson(payload);
  const signature = crypto.sign(null, Buffer.from(canonical, 'utf8'), key).toString('base64');
  return {
    format: LICENSE_FORMAT,
    payload,
    signature,
  };
}

/** Parses a license document from raw JSON string, Base64-encoded JSON string, or object. */
export function parseLicenseDocument(raw) {
  if (!raw) return null;
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    return raw;
  }
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{')) {
    return JSON.parse(trimmed);
  }
  // Support compact single-line Base64 license keys for easy copy/paste in UI
  const decoded = Buffer.from(trimmed.replace(/\s+/g, ''), 'base64').toString('utf8');
  return JSON.parse(decoded);
}

/**
 * Pure, deterministic offline verifier for a signed license document.
 * Suitable for both runtime enforcement and unit testing.
 */
export function verifyLicenseDocument(
  rawLicense,
  {
    publicKeyPem,
    now = new Date(),
    machineId = getMachineFingerprint(),
    deployMode = null,
    requiredModule = null,
    activeUsers = null,
  } = {},
) {
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  const baseResult = {
    valid: false,
    status: 'invalid',
    reason: '',
    licenseId: null,
    customer: null,
    tier: null,
    maxUsers: null,
    activeUsers,
    seatsExceeded: false,
    modules: [],
    deployModes: [],
    machineLocked: false,
    machineId,
    issuedAt: null,
    expiresAt: null,
    graceDays: 0,
    inGracePeriod: false,
    daysRemaining: null,
    warning: null,
  };

  if (!rawLicense) {
    return { ...baseResult, status: 'missing', reason: 'No license file installed.' };
  }

  let doc;
  try {
    doc = parseLicenseDocument(rawLicense);
  } catch {
    return { ...baseResult, status: 'malformed', reason: 'License file is not valid JSON or Base64.' };
  }

  if (
    !doc ||
    typeof doc !== 'object' ||
    !doc.payload ||
    typeof doc.payload !== 'object' ||
    typeof doc.signature !== 'string' ||
    !doc.signature.trim()
  ) {
    return { ...baseResult, status: 'malformed', reason: 'License file is missing payload or signature.' };
  }

  const normalizedKeyPem = normalizePem(publicKeyPem);
  if (!normalizedKeyPem) {
    return {
      ...baseResult,
      status: 'unconfigured_key',
      reason: 'License public key is not configured on this server.',
    };
  }

  let verified = false;
  try {
    const keyObj = crypto.createPublicKey(normalizedKeyPem);
    const canonical = canonicalizeJson(doc.payload);
    const sigBuf = Buffer.from(doc.signature.trim(), 'base64');
    verified = crypto.verify(null, Buffer.from(canonical, 'utf8'), keyObj, sigBuf);
  } catch {
    verified = false;
  }

  if (!verified) {
    return {
      ...baseResult,
      status: 'invalid_signature',
      reason: 'License signature verification failed (file tampered or wrong public key).',
    };
  }

  let payload;
  try {
    payload = normalizeLicensePayload(doc.payload);
  } catch (error) {
    return { ...baseResult, status: 'malformed', reason: error.message };
  }

  const issuedMs = new Date(payload.issuedAt).getTime();
  const expiresMs = new Date(payload.expiresAt).getTime();
  const graceEndMs = expiresMs + payload.graceDays * DAY_MS;
  const daysRemaining = Math.ceil((expiresMs - nowMs) / DAY_MS);

  const populated = {
    ...baseResult,
    licenseId: payload.licenseId,
    customer: payload.customer,
    tier: payload.tier,
    maxUsers: payload.maxUsers,
    modules: payload.modules,
    deployModes: payload.deployModes,
    machineLocked: Boolean(payload.machineId),
    issuedAt: payload.issuedAt,
    expiresAt: payload.expiresAt,
    graceDays: payload.graceDays,
    daysRemaining,
  };

  if (issuedMs > nowMs + MAX_CLOCK_SKEW_MS) {
    return {
      ...populated,
      status: 'clock_skew',
      reason: 'License issue date is in the future. Verify system clock.',
    };
  }

  if (payload.machineId && payload.machineId !== String(machineId || '').toUpperCase()) {
    return {
      ...populated,
      status: 'machine_mismatch',
      reason: `License is locked to machine ${payload.machineId}, but this host is ${machineId}.`,
    };
  }

  let inGracePeriod = false;
  let warning = null;
  if (nowMs > graceEndMs) {
    return {
      ...populated,
      status: 'expired',
      reason: `License expired on ${payload.expiresAt.slice(0, 10)}. Contact your vendor to renew.`,
    };
  }
  if (nowMs > expiresMs) {
    inGracePeriod = true;
    const graceDaysLeft = Math.max(1, Math.ceil((graceEndMs - nowMs) / DAY_MS));
    warning = `License expired on ${payload.expiresAt.slice(0, 10)}; running in grace period (${graceDaysLeft} day(s) remaining).`;
  } else if (daysRemaining <= 14) {
    warning = `License expires in ${Math.max(0, daysRemaining)} day(s) (${payload.expiresAt.slice(0, 10)}).`;
  }

  if (deployMode && !payload.deployModes.includes(deployMode)) {
    return {
      ...populated,
      inGracePeriod,
      status: 'deploy_mode_not_licensed',
      reason: `Current deployment mode "${deployMode}" is not enabled on this "${payload.tier}" license.`,
    };
  }

  if (requiredModule && !payload.modules.includes(requiredModule)) {
    return {
      ...populated,
      inGracePeriod,
      status: 'module_not_licensed',
      reason: `The "${requiredModule}" module is not enabled on this "${payload.tier}" license.`,
    };
  }

  const seatsExceeded =
    payload.maxUsers > 0 && typeof activeUsers === 'number' && activeUsers > payload.maxUsers;
  if (seatsExceeded) {
    warning = `Registered users (${activeUsers}) exceed licensed seat limit (${payload.maxUsers}).`;
  }

  return {
    ...populated,
    valid: true,
    status: inGracePeriod ? 'grace' : 'active',
    reason: inGracePeriod ? warning : 'License valid.',
    inGracePeriod,
    seatsExceeded,
    warning,
  };
}

// ── Runtime cache & disk persistence ──────────────────────────────────────

let cachedFileStatKey = null;
let cachedRawLicense = null;
let cachedPublicKeyKey = null;
let cachedPublicKeyPem = '';
let cachedMachineFingerprint = null;

function getCachedMachineFingerprint() {
  if (!cachedMachineFingerprint) cachedMachineFingerprint = getMachineFingerprint();
  return cachedMachineFingerprint;
}

export function clearLicenseCache() {
  cachedFileStatKey = null;
  cachedRawLicense = null;
  cachedPublicKeyKey = null;
  cachedPublicKeyPem = '';
}

export function loadConfiguredPublicKey() {
  const inline = config.license.publicKeyPem;
  const keyFile = config.license.publicKeyFile;
  if (inline) return normalizePem(inline);
  if (!keyFile) return '';
  try {
    const stat = fs.statSync(keyFile);
    const cacheKey = `${keyFile}:${stat.mtimeMs}:${stat.size}`;
    if (cacheKey === cachedPublicKeyKey) return cachedPublicKeyPem;
    cachedPublicKeyPem = normalizePem(fs.readFileSync(keyFile, 'utf8'));
    cachedPublicKeyKey = cacheKey;
    return cachedPublicKeyPem;
  } catch {
    return '';
  }
}

function readStoredLicenseRaw(filePath = config.license.filePath) {
  try {
    const stat = fs.statSync(filePath);
    const statKey = `${filePath}:${stat.mtimeMs}:${stat.size}`;
    if (statKey === cachedFileStatKey) return cachedRawLicense;
    cachedRawLicense = fs.readFileSync(filePath, 'utf8');
    cachedFileStatKey = statKey;
    return cachedRawLicense;
  } catch {
    cachedFileStatKey = null;
    cachedRawLicense = null;
    return null;
  }
}

export function countRegisteredUsers() {
  try {
    return Number(db.prepare('SELECT COUNT(*) AS count FROM users').get()?.count || 0);
  } catch {
    return 0;
  }
}

/**
 * Evaluates live license status for the running server instance.
 */
export function getLicenseStatus({
  refresh = false,
  requiredModule = null,
  deployMode = config.network.deployMode,
} = {}) {
  if (refresh) clearLicenseCache();
  const enforcement = config.license.enforcement; // 'off' | 'warn' | 'strict'
  const publicKeyPem = loadConfiguredPublicKey();
  const raw = readStoredLicenseRaw();
  const activeUsers = countRegisteredUsers();
  const machineId = getCachedMachineFingerprint();

  const evaluated = verifyLicenseDocument(raw, {
    publicKeyPem,
    machineId,
    deployMode,
    requiredModule,
    activeUsers,
  });

  return {
    ...evaluated,
    enforcement,
    enforced: enforcement === 'strict',
    publicKeyConfigured: Boolean(publicKeyPem),
    deployMode,
    filePathConfigured: path.basename(config.license.filePath),
  };
}

/** Sanitized summary safe for unauthenticated `/api/health`. */
export function getPublicLicenseSummary() {
  const status = getLicenseStatus();
  return {
    enforcement: status.enforcement,
    status: status.status,
    valid: status.enforcement === 'off' ? true : status.valid,
    tier: status.tier,
    inGracePeriod: status.inGracePeriod,
  };
}

/** Checks if registering one additional user account is permitted by the active license. */
export function checkSeatAvailability() {
  const status = getLicenseStatus();
  if (status.enforcement !== 'strict') {
    return { allowed: true, status };
  }
  // Allow creating the very first bootstrap account on a fresh server so an operator
  // can sign in and install `chanakya.lic` via Settings -> License (AI modules stay locked).
  if (!status.valid && status.status === 'missing' && status.activeUsers === 0) {
    return { allowed: true, bootstrap: true, status };
  }
  if (!status.valid) {
    return { allowed: false, reason: status.reason || 'A valid license is required.', status };
  }
  if (status.maxUsers > 0 && status.activeUsers >= status.maxUsers) {
    return {
      allowed: false,
      reason: `Licensed seat limit reached (${status.activeUsers}/${status.maxUsers} users). Upgrade your license to add more accounts.`,
      status,
    };
  }
  return { allowed: true, status };
}

/**
 * Cryptographically verifies and atomically installs a signed license file to disk.
 * Rejects tampered, expired, or machine-mismatched licenses before writing anything.
 */
export function installLicense(rawLicense, { publicKeyPem = loadConfiguredPublicKey(), filePath = config.license.filePath } = {}) {
  if (!publicKeyPem) {
    const error = new Error(
      'Server has no LICENSE_PUBLIC_KEY or LICENSE_PUBLIC_KEY_FILE configured. Configure the vendor public key before installing a license.',
    );
    error.status = 400;
    throw error;
  }
  const machineId = getCachedMachineFingerprint();
  const activeUsers = countRegisteredUsers();
  const verification = verifyLicenseDocument(rawLicense, {
    publicKeyPem,
    machineId,
    deployMode: config.network.deployMode,
    activeUsers,
  });
  if (!verification.valid) {
    const error = new Error(verification.reason || 'License verification failed.');
    error.status = 400;
    error.code = verification.status;
    throw error;
  }

  const parsed = parseLicenseDocument(rawLicense);
  const serialized = `${JSON.stringify(parsed, null, 2)}\n`;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tempPath, serialized, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tempPath, filePath);
  clearLicenseCache();
  return getLicenseStatus({ refresh: true });
}

/** Removes the stored license file from disk. */
export function removeLicense(filePath = config.license.filePath) {
  try {
    fs.unlinkSync(filePath);
    clearLicenseCache();
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') {
      clearLicenseCache();
      return false;
    }
    throw error;
  }
}
