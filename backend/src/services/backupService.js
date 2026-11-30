import fs from 'node:fs';
import path from 'node:path';
import { db as defaultDb } from './db.js';
import { holdIngestion as defaultHold } from './documentIngestionService.js';
import { ValidationError } from '../lib/validate.js';
import {
  BACKUP_DIRS,
  DATABASE_FILE,
  backupDir,
  backupsRoot,
  buildManifest,
  newBackupId,
  pendingRestoreFile,
  readManifest,
  restoreResultFile,
  storageRoot,
  validBackupId,
  verifySnapshot,
} from '../lib/backupLayout.js';

/**
 * OPS-02 backups: one consistent snapshot of the SQLite database (online backup API, so the app
 * keeps running) plus the app-owned data folders, with a SHA-256 manifest. A restore is staged and
 * applied at the next backend start (lib/applyPendingRestore.js), never under a live database.
 * Snapshots stay in storage/backups on this machine; nothing here serves their contents.
 */
export const KEEP_BACKUPS = Number(process.env.CHANAKYA_KEEP_BACKUPS || 5);
export const KEEP_PRE_RESTORE = 2;

let running = null;

const summary = (id, manifest) => ({
  id,
  kind: manifest.kind || 'backup',
  createdAt: manifest.createdAt,
  note: manifest.note || '',
  totalBytes: manifest.totalBytes,
  files: manifest.files.length,
});

export function listBackups() {
  const root = backupsRoot();
  if (!fs.existsSync(root)) return [];
  const out = [];
  for (const name of fs.readdirSync(root)) {
    if (!validBackupId(name)) continue; // *.tmp and anything foreign
    try {
      out.push(summary(name, readManifest(path.join(root, name))));
    } catch {
      /* incomplete or damaged: not offered for restore */
    }
  }
  return out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

function prune() {
  const all = listBackups();
  const drop = [
    ...all.filter((b) => b.kind === 'backup').slice(KEEP_BACKUPS),
    ...all.filter((b) => b.kind === 'pre-restore').slice(KEEP_PRE_RESTORE),
  ];
  const pending = pendingRestore();
  for (const b of drop)
    if (b.id !== pending?.backupId) fs.rmSync(backupDir(b.id), { recursive: true, force: true });
  // Leftovers of a backup that crashed half way.
  const root = backupsRoot();
  if (fs.existsSync(root))
    for (const name of fs.readdirSync(root))
      if (name.endsWith('.tmp') && validBackupId(name.slice(0, -4)))
        fs.rmSync(path.join(root, name), { recursive: true, force: true });
}

/** Creates a snapshot. One at a time; uploads wait while it copies. */
export async function createBackup({
  userId = null,
  note = '',
  database = defaultDb,
  hold = defaultHold,
} = {}) {
  if (running) throw new ValidationError('A backup is already being made. Wait for it to finish.');
  running = (async () => {
    const id = newBackupId();
    const staging = path.join(backupsRoot(), `${id}.tmp`);
    fs.mkdirSync(staging, { recursive: true });
    try {
      const release = await hold();
      try {
        await database.backup(path.join(staging, DATABASE_FILE));
        for (const dir of BACKUP_DIRS) {
          const from = path.join(storageRoot(), dir);
          if (fs.existsSync(from)) fs.cpSync(from, path.join(staging, dir), { recursive: true });
        }
      } finally {
        release();
      }
      const manifest = buildManifest(staging, {
        id,
        kind: 'backup',
        createdAt: new Date().toISOString(),
        createdBy: userId,
        note: String(note || '').slice(0, 200),
        dirs: BACKUP_DIRS.filter((d) => fs.existsSync(path.join(staging, d))),
      });
      fs.writeFileSync(path.join(staging, 'manifest.json'), JSON.stringify(manifest, null, 2));
      fs.renameSync(staging, backupDir(id));
      prune();
      return summary(id, manifest);
    } catch (error) {
      fs.rmSync(staging, { recursive: true, force: true });
      throw error;
    }
  })();
  try {
    return await running;
  } finally {
    running = null;
  }
}

export function verifyBackup(id) {
  const dir = backupDir(id);
  if (!fs.existsSync(dir)) return null;
  const { ok, problems } = verifySnapshot(dir);
  return { id, ok, problems };
}

export function deleteBackup(id) {
  const dir = backupDir(id);
  if (!fs.existsSync(dir)) return false;
  if (pendingRestore()?.backupId === id)
    throw new ValidationError('This backup is waiting to be restored. Cancel the restore first.');
  fs.rmSync(dir, { recursive: true, force: true });
  return true;
}

export function pendingRestore() {
  try {
    return JSON.parse(fs.readFileSync(pendingRestoreFile(), 'utf8'));
  } catch {
    return null;
  }
}

export function lastRestore() {
  try {
    return JSON.parse(fs.readFileSync(restoreResultFile(), 'utf8'));
  } catch {
    return null;
  }
}

/** Verifies the snapshot now and stages it; the swap happens at the next backend start. */
export function requestRestore(id, { userId = null } = {}) {
  const check = verifyBackup(id);
  if (!check) return null;
  if (!check.ok)
    throw new ValidationError(
      `This backup failed verification and cannot be restored: ${check.problems[0]}`,
    );
  const request = { backupId: id, requestedBy: userId, requestedAt: new Date().toISOString() };
  fs.writeFileSync(pendingRestoreFile(), JSON.stringify(request, null, 2));
  return request;
}

export function cancelRestore() {
  const had = Boolean(pendingRestore());
  fs.rmSync(pendingRestoreFile(), { force: true });
  return had;
}

export const backupInProgress = () => Boolean(running);
