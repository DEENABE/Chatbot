import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import 'dotenv/config';
import { localServiceUrl } from './lib/localServiceUrl.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const seconds = (value, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) && n >= 1 && n <= 3600 ? Math.round(n * 1000) : fallback * 1000;
};
const parseBool = (value, fallback = false) => {
  if (value === undefined || value === null || value === '') return fallback;
  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return fallback;
};
const parseCsv = (value) =>
  String(value || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

function parseOriginList(raw) {
  const out = [];
  for (const item of parseCsv(raw)) {
    let url;
    try {
      url = new URL(item);
    } catch {
      throw new Error(`Invalid URL in ALLOWED_ORIGINS: "${item}".`);
    }
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== '/'
    ) {
      throw new Error(`ALLOWED_ORIGINS entry must be a bare HTTP(S) origin: "${item}".`);
    }
    out.push(url.origin);
  }
  return [...new Set(out)];
}

function parseTrustProxy(raw, deployMode) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return false;
  }
  const s = String(raw).trim().toLowerCase();
  if (s === 'false' || s === '0' || s === 'off' || s === 'no') return false;
  if (deployMode !== 'lan') {
    throw new Error('TRUST_PROXY can only be enabled when DEPLOY_MODE=lan.');
  }
  if (s === 'true') return 1;
  if (/^\d+$/.test(s)) {
    const hops = Number(s);
    if (hops < 0 || hops > 10) throw new Error('TRUST_PROXY hop count must be between 0 and 10.');
    return hops;
  }
  // Named Express trust proxy presets (e.g. 'loopback', 'linklocal', 'uniquelocal') or CIDR
  return String(raw).trim();
}

const appDataPath = path.resolve(process.env.APP_DATA_PATH || root);

// ── Network / Deployment Mode (local loopback default vs office LAN server) ──
const deployMode = String(process.env.DEPLOY_MODE || 'local').trim().toLowerCase();
if (!['local', 'lan'].includes(deployMode)) {
  throw new Error('DEPLOY_MODE must be either "local" or "lan".');
}

const defaultHost = deployMode === 'lan' ? '0.0.0.0' : '127.0.0.1';
const host = String(process.env.HOST || defaultHost).trim();
if (deployMode === 'local') {
  if (!['127.0.0.1', 'localhost', '::1'].includes(host)) {
    throw new Error(
      'HOST must be loopback (127.0.0.1, localhost, or ::1) when DEPLOY_MODE=local. Set DEPLOY_MODE=lan for office LAN hosting.',
    );
  }
} else {
  const validIp = net.isIP(host) !== 0;
  const validHostname = /^[a-zA-Z0-9.-]{1,253}$/.test(host);
  if (!validIp && !validHostname) {
    throw new Error(`Invalid HOST "${host}" for DEPLOY_MODE=lan.`);
  }
}

const allowLanServices = deployMode === 'lan' && parseBool(process.env.ALLOW_LAN_SERVICES, false);
// Require explicit ALLOWED_ORIGINS/ALLOWED_HOSTS or explicit ALLOW_PRIVATE_LAN_HOSTS=true opt-in in LAN mode.
const allowPrivateLanHosts =
  deployMode === 'lan' && parseBool(process.env.ALLOW_PRIVATE_LAN_HOSTS, false);
const allowedOrigins = deployMode === 'lan' ? parseOriginList(process.env.ALLOWED_ORIGINS) : [];
const allowedHosts =
  deployMode === 'lan'
    ? [...new Set(parseCsv(process.env.ALLOWED_HOSTS).map((h) => h.toLowerCase()))]
    : [];
const trustProxy = parseTrustProxy(process.env.TRUST_PROXY, deployMode);
const httpsOnly = deployMode === 'lan' && parseBool(process.env.HTTPS_ONLY, false);

const ollamaUrl = localServiceUrl(process.env.OLLAMA_URL || 'http://127.0.0.1:11434', 'OLLAMA_URL', {
  allowPrivateLan: allowLanServices,
});
const translationUrl = localServiceUrl(
  process.env.INDICTRANS_SERVICE_URL || 'http://127.0.0.1:8100',
  'INDICTRANS_SERVICE_URL',
  { allowPrivateLan: allowLanServices },
);
const frontendOrigin =
  deployMode === 'lan'
    ? (() => {
        const raw = process.env.FRONTEND_ORIGIN || 'http://localhost:5173';
        const parsed = parseOriginList(raw);
        return parsed[0];
      })()
    : localServiceUrl(process.env.FRONTEND_ORIGIN || 'http://localhost:5173', 'FRONTEND_ORIGIN');

// ── Offline Enterprise Licensing Configuration ──
const licenseEnforcement = String(process.env.LICENSE_ENFORCEMENT || 'off').trim().toLowerCase();
if (!['off', 'warn', 'strict'].includes(licenseEnforcement)) {
  throw new Error('LICENSE_ENFORCEMENT must be one of "off", "warn", or "strict".');
}
const licenseFilePath = process.env.LICENSE_FILE
  ? path.resolve(process.env.LICENSE_FILE)
  : path.join(appDataPath, 'storage', 'chanakya.lic');
const licensePublicKeyFile = process.env.LICENSE_PUBLIC_KEY_FILE
  ? path.resolve(process.env.LICENSE_PUBLIC_KEY_FILE)
  : '';
const licensePublicKeyPem = process.env.LICENSE_PUBLIC_KEY || '';

// ── Global Audit Log Configuration ──
const auditRetentionDays = Math.min(
  3650,
  Math.max(7, Number(process.env.AUDIT_RETENTION_DAYS || 365) || 365),
);

export const config = {
  appDataPath,
  port: Number(process.env.PORT || 3001),
  host,
  ollamaUrl,
  defaultModel: process.env.DEFAULT_MODEL || '',
  // EmbeddingGemma by default; nomic-embed-text is the alternative (services/embeddingSpace.js keeps their indexes apart).
  embeddingModel: process.env.EMBEDDING_MODEL || 'embeddinggemma:latest',
  maxFileSize: Number(process.env.MAX_FILE_SIZE_MB || 100) * 1024 * 1024,
  maxArchiveSize: Number(process.env.MAX_ARCHIVE_SIZE_MB || 512) * 1024 * 1024,
  uploadChunkSize: Math.max(
    64 * 1024,
    Math.floor(Number(process.env.UPLOAD_CHUNK_SIZE_MB || 4) * 1024 * 1024),
  ),
  ragTopK: Number(process.env.RAG_TOP_K || 5),
  ollamaKeepAlive: process.env.OLLAMA_KEEP_ALIVE || '5m',
  modelFirstOutputTimeoutMs: seconds(process.env.CHAT_FIRST_TOKEN_TIMEOUT_SECONDS, 900),
  modelIdleTimeoutMs: seconds(process.env.CHAT_IDLE_TIMEOUT_SECONDS, 300),
  frontendOrigin,
  uploadDir: path.join(appDataPath, 'storage', 'uploads'),
  vectorDir: path.join(appDataPath, 'storage', 'lancedb'),
  dbFile: path.join(appDataPath, 'storage', 'db.sqlite'),
  pluginsDir: path.join(appDataPath, 'storage', 'plugins'),
  ocrDir: path.join(appDataPath, 'storage', 'ocr'),
  frontendDist: process.env.FRONTEND_DIST_PATH || path.resolve(root, '..', 'frontend', 'dist'),

  network: {
    deployMode,
    allowLanServices,
    allowPrivateLanHosts,
    allowedOrigins,
    allowedHosts,
    trustProxy,
    httpsOnly,
  },

  license: {
    enforcement: licenseEnforcement,
    filePath: licenseFilePath,
    publicKeyPem: licensePublicKeyPem,
    publicKeyFile: licensePublicKeyFile,
  },

  audit: {
    retentionDays: auditRetentionDays,
  },

  translate: {
    maxChars: Number(process.env.TRANSLATE_MAX_CHARS || 20_000),
    docMaxChars: Number(process.env.TRANSLATE_DOC_MAX_CHARS || 250_000),
    chunkTargetChars: Number(process.env.TRANSLATE_CHUNK_CHARS || 450),
    serviceUrl: translationUrl,
    serviceTimeoutMs: Number(process.env.INDICTRANS_TIMEOUT_MS || 180_000),
    postProcessingEnabled: process.env.TRANSLATION_POST_PROCESSING === 'true',
    postProcessingModel:
      process.env.TRANSLATION_POST_PROCESSING_MODEL || process.env.DEFAULT_MODEL || '',
    postProcessingTimeoutMs: Number(process.env.TRANSLATION_POST_PROCESSING_TIMEOUT_MS || 30_000),
  },

  rateLimits: {
    ipWindowMs: Number(process.env.AUTH_IP_WINDOW_MS || 15 * 60 * 1000),
    ipMaxAttempts: Number(process.env.AUTH_IP_MAX_ATTEMPTS || 30),
    loginWindowMs: Number(process.env.AUTH_LOGIN_WINDOW_MS || 15 * 60 * 1000),
    loginMaxAttempts: Number(process.env.AUTH_LOGIN_MAX_ATTEMPTS || 10),
    resetRequestWindowMs: Number(process.env.AUTH_RESET_REQUEST_WINDOW_MS || 15 * 60 * 1000),
    resetRequestMaxAttempts: Number(process.env.AUTH_RESET_REQUEST_MAX_ATTEMPTS || 5),
    resetConfirmWindowMs: Number(process.env.AUTH_RESET_CONFIRM_WINDOW_MS || 15 * 60 * 1000),
    resetConfirmMaxAttempts: Number(process.env.AUTH_RESET_CONFIRM_MAX_ATTEMPTS || 10),
    registerWindowMs: Number(process.env.AUTH_REGISTER_WINDOW_MS || 60 * 60 * 1000),
    registerMaxAttempts: Number(process.env.AUTH_REGISTER_MAX_ATTEMPTS || 10),
    progressiveDelayThreshold: Number(process.env.AUTH_LOGIN_PROGRESSIVE_DELAY_THRESHOLD || 3),
    progressiveDelayStepMs: Number(process.env.AUTH_LOGIN_PROGRESSIVE_DELAY_STEP_MS || 300),
    progressiveDelayMaxMs: Number(process.env.AUTH_LOGIN_PROGRESSIVE_DELAY_MAX_MS || 3000),
    translateWindowMs: Number(process.env.TRANSLATE_WINDOW_MS || 60 * 1000),
    translateMaxRequests: Number(process.env.TRANSLATE_MAX_REQUESTS || 25),
  },
};
