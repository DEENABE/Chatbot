import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { config } from '../config.js';

/**
 * OPS-02 backup layout, shared by the backup service and the startup restore step. This module
 * must not import the database or any app service: the restore runs before the database opens.
 *
 * storage/
 *   backups/<id>/manifest.json      files + SHA-256 of one snapshot
 *   backups/<id>/db.sqlite          consistent copy (SQLite online backup API)
 *   backups/<id>/<dir>/...          copies of the app-owned folders below
 *   restore-pending.json            a restore asked for; applied at the next backend start
 *   restore-result.json             what the last restore did
 */
export const storageRoot = () => path.dirname(config.dbFile);
export const backupsRoot = () => path.join(storageRoot(), 'backups');
export const pendingRestoreFile = () => path.join(storageRoot(), 'restore-pending.json');
export const restoreResultFile = () => path.join(storageRoot(), 'restore-result.json');

export const DATABASE_FILE = 'db.sqlite';
/** App data that a restore must bring back. Caches, runtimes, OCR language data and logs are not data. */
export const BACKUP_DIRS = Object.freeze([
  'users', // per-user LanceDB vector stores
  'lancedb',
  'docintel', // read-only original copies
  'file-agent', // generated files
  'uploads',
  'agent-blackboards',
  'agent-checkpoints',
  'coding',
  'intent-router',
]);
export const MANIFEST_FORMAT = 1;

const ID = /^(?:pre-restore-)?\d{8}-\d{6}-[a-f0-9]{6}$/;
export const validBackupId = (id) => typeof id === 'string' && ID.test(id);

export function backupDir(id) {
  if (!validBackupId(id)) throw Object.assign(new Error('Invalid backup id.'), { status: 400 });
  return path.join(backupsRoot(), id);
}

export function newBackupId(prefix = '', now = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
  return `${prefix}${stamp}-${crypto.randomBytes(3).toString('hex')}`;
}

export function hashFileSync(file) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(1 << 20);
    for (let read; (read = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0;)
      hash.update(buffer.subarray(0, read));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

/** Regular files under `root`, as forward-slash paths relative to it. Symlinks are never followed. */
export function listFiles(root) {
  const out = [];
  const walk = (dir, rel) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) walk(full, relPath);
      else if (entry.isFile()) out.push(relPath);
    }
  };
  if (fs.existsSync(root)) walk(root, '');
  return out.sort();
}

export function buildManifest(dir, extra = {}) {
  const files = listFiles(dir)
    .filter((f) => f !== 'manifest.json')
    .map((f) => {
      const full = path.join(dir, ...f.split('/'));
      return { path: f, size: fs.statSync(full).size, sha256: hashFileSync(full) };
    });
  return {
    format: MANIFEST_FORMAT,
    ...extra,
    files,
    totalBytes: files.reduce((sum, f) => sum + f.size, 0),
  };
}

export function readManifest(dir) {
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  if (manifest?.format !== MANIFEST_FORMAT || !Array.isArray(manifest.files))
    throw new Error('Not a Chanakya backup.');
  return manifest;
}

/** Re-hashes every file; a restore only proceeds when nothing is missing, changed or added. */
export function verifySnapshot(dir) {
  const problems = [];
  let manifest;
  try {
    manifest = readManifest(dir);
  } catch (error) {
    return { ok: false, problems: [`Manifest unreadable: ${error.message}`] };
  }
  const listed = new Set();
  for (const f of manifest.files) {
    if (typeof f.path !== 'string' || f.path.split('/').includes('..') || path.isAbsolute(f.path)) {
      problems.push(`Unsafe path in manifest: ${f.path}`);
      continue;
    }
    listed.add(f.path);
    const full = path.join(dir, ...f.path.split('/'));
    if (!fs.existsSync(full)) problems.push(`Missing: ${f.path}`);
    else if (fs.statSync(full).size !== f.size || hashFileSync(full) !== f.sha256)
      problems.push(`Changed: ${f.path}`);
  }
  for (const f of listFiles(dir))
    if (f !== 'manifest.json' && !listed.has(f)) problems.push(`Not in manifest: ${f}`);
  if (!listed.has(DATABASE_FILE)) problems.push('The snapshot has no database.');
  return { ok: problems.length === 0, problems: problems.slice(0, 20), manifest };
}
