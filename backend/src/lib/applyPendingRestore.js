import fs from 'node:fs';
import path from 'node:path';
import {
  BACKUP_DIRS,
  DATABASE_FILE,
  backupDir,
  backupsRoot,
  buildManifest,
  newBackupId,
  pendingRestoreFile,
  restoreResultFile,
  storageRoot,
  validBackupId,
  verifySnapshot,
} from './backupLayout.js';

const DB_FILES = [DATABASE_FILE, `${DATABASE_FILE}-wal`, `${DATABASE_FILE}-shm`];
const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2));

/**
 * OPS-02: applies a restore that was requested while the app was running. Called once at backend
 * start, BEFORE anything opens the database (see lib/restoreOnStartup.js).
 *
 * 1. Re-verify the snapshot's checksums; any problem leaves today's data untouched.
 * 2. Move today's database and data folders into backups/pre-restore-<id> (itself restorable).
 * 3. Copy the snapshot into place. If a step fails, move today's data back.
 */
export function applyPendingRestore({ log = console } = {}) {
  const pendingFile = pendingRestoreFile();
  if (!fs.existsSync(pendingFile)) return null;
  let request;
  try {
    request = JSON.parse(fs.readFileSync(pendingFile, 'utf8'));
  } catch {
    request = {};
  }
  const finish = (result) => {
    writeJson(restoreResultFile(), {
      ...result,
      requestedBy: request.requestedBy || null,
      at: new Date().toISOString(),
    });
    fs.rmSync(pendingFile, { force: true });
    (result.ok ? log.log : log.error).call(log, `[restore] ${result.message}`);
    return result;
  };

  if (!validBackupId(request.backupId))
    return finish({ ok: false, message: 'Restore skipped: the request names no valid backup.' });
  const source = backupDir(request.backupId);
  const check = verifySnapshot(source);
  if (!check.ok)
    return finish({
      ok: false,
      backupId: request.backupId,
      message: `Restore skipped, current data kept: backup ${request.backupId} failed verification (${check.problems[0]}).`,
      problems: check.problems,
    });

  const root = storageRoot();
  const preId = newBackupId('pre-restore-');
  const staging = path.join(backupsRoot(), `${preId}.tmp`);
  fs.mkdirSync(staging, { recursive: true });
  const moved = [];
  try {
    for (const name of [...DB_FILES, ...BACKUP_DIRS]) {
      const from = path.join(root, name);
      if (!fs.existsSync(from)) continue;
      fs.renameSync(from, path.join(staging, name));
      moved.push(name);
    }
  } catch (error) {
    for (const name of moved.reverse())
      fs.renameSync(path.join(staging, name), path.join(root, name));
    fs.rmSync(staging, { recursive: true, force: true });
    return finish({
      ok: false,
      backupId: request.backupId,
      message: `Restore skipped, current data kept: could not set today's data aside (${error.message}).`,
    });
  }

  try {
    fs.copyFileSync(path.join(source, DATABASE_FILE), path.join(root, DATABASE_FILE));
    for (const dir of BACKUP_DIRS) {
      const from = path.join(source, dir);
      if (fs.existsSync(from)) fs.cpSync(from, path.join(root, dir), { recursive: true });
    }
  } catch (error) {
    // Put today's data back exactly as it was.
    for (const name of [DATABASE_FILE, ...BACKUP_DIRS])
      fs.rmSync(path.join(root, name), { recursive: true, force: true });
    for (const name of moved) fs.renameSync(path.join(staging, name), path.join(root, name));
    fs.rmSync(staging, { recursive: true, force: true });
    return finish({
      ok: false,
      backupId: request.backupId,
      message: `Restore failed and was rolled back; current data kept (${error.message}).`,
    });
  }

  // Today's data, set aside, becomes a normal restorable snapshot.
  writeJson(
    path.join(staging, 'manifest.json'),
    buildManifest(staging, {
      id: preId,
      kind: 'pre-restore',
      createdAt: new Date().toISOString(),
      note: `Data as it was before restoring ${request.backupId}`,
    }),
  );
  fs.renameSync(staging, path.join(backupsRoot(), preId));
  return finish({
    ok: true,
    backupId: request.backupId,
    preRestoreId: preId,
    message: `Restored backup ${request.backupId}. The data from before the restore is kept as ${preId}.`,
  });
}
