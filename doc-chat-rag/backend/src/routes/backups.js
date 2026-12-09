import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { requireAuth } from '../middleware/auth.js';
import { config } from '../config.js';
import { db } from '../services/db.js';
import { AuthError, confirmPassword } from '../services/authService.js';
import { auditFromRequest } from '../services/auditService.js';
import { ValidationError } from '../lib/validate.js';
import {
  backupInProgress,
  cancelRestore,
  createBackup,
  deleteBackup,
  lastRestore,
  listBackups,
  pendingRestore,
  requestRestore,
  verifyBackup,
} from '../services/backupService.js';

/**
 * OPS-02 backups (Settings → Backups).
 *   GET    /api/backups                 snapshots, a pending restore, the last restore result
 *   POST   /api/backups                 make a snapshot now
 *   POST   /api/backups/:id/verify      re-check every file's SHA-256
 *   POST   /api/backups/:id/restore     { password }: staged, applied at the next backend start
 *   DELETE /api/backups/restore         cancel a staged restore
 *   DELETE /api/backups/:id
 *
 * A restore replaces every account's data on this installation, so it needs the caller's password
 * and an Admin account, or, while this installation has no Admin, any signed-in account.
 */
const canRestore = (userId) => {
  const admins = db.prepare("SELECT id FROM users WHERE role = 'Admin'").all();
  if (admins.some((a) => a.id === userId)) return true;
  if (admins.length > 0) return false;
  if (config.network?.deployMode === 'lan') {
    const totalUsers = Number(db.prepare('SELECT COUNT(*) AS count FROM users').get()?.count || 0);
    return totalUsers <= 1;
  }
  return true;
};

export function createBackupRouter() {
  const router = Router();
  router.use(
    rateLimit({
      windowMs: 60 * 1000,
      max: 30,
      standardHeaders: true,
      legacyHeaders: false,
      message: { error: 'Too many backup requests.' },
    }),
  );
  router.use(requireAuth);
  const handle = (fn) => async (request, response) => {
    try {
      await fn(request, response);
    } catch (error) {
      if (error instanceof ValidationError || error?.status === 400)
        return response.status(400).json({ error: error.message });
      if (error instanceof AuthError) return response.status(401).json({ error: error.message });
      console.error('[backups]', error);
      return response
        .status(500)
        .json({ error: 'The backup action failed. Check the backend log.' });
    }
  };

  router.get(
    '/',
    handle((request, response) => {
      const allowed = canRestore(request.userId);
      response.json({
        backups: allowed ? listBackups() : [],
        inProgress: allowed ? backupInProgress() : false,
        pendingRestore: allowed ? pendingRestore() : null,
        lastRestore: allowed ? lastRestore() : null,
        canRestore: allowed,
      });
    }),
  );

  router.post(
    '/',
    handle(async (request, response) => {
      if (!canRestore(request.userId)) {
        auditFromRequest(request, {
          category: 'backup',
          action: 'BACKUP_CREATE_DENIED',
          outcome: 'denied',
          targetType: 'backup',
        });
        return response.status(403).json({ error: 'Only an Admin account can create a backup.' });
      }
      const backup = await createBackup({ userId: request.userId, note: request.body?.note });
      auditFromRequest(request, {
        category: 'backup',
        action: 'BACKUP_CREATED',
        outcome: 'success',
        targetType: 'backup',
        targetId: backup?.id || null,
        metadata: { totalBytes: backup?.totalBytes ?? null },
      });
      response.status(201).json({ backup });
    }),
  );

  router.delete(
    '/restore',
    handle((request, response) => {
      if (!canRestore(request.userId)) {
        auditFromRequest(request, {
          category: 'backup',
          action: 'BACKUP_RESTORE_CANCEL_DENIED',
          outcome: 'denied',
          targetType: 'backup',
        });
        return response.status(403).json({ error: 'Only an Admin account can cancel a backup restore.' });
      }
      const cancelled = cancelRestore();
      auditFromRequest(request, {
        category: 'backup',
        action: 'BACKUP_RESTORE_CANCELLED',
        outcome: 'success',
        targetType: 'backup',
        metadata: { cancelled },
      });
      return response.json({ cancelled });
    }),
  );

  const isSafeBackupId = (id) => typeof id === 'string' && /^[a-zA-Z0-9._-]{1,120}$/.test(id) && !id.includes('..');

  router.post(
    '/:id/verify',
    handle((request, response) => {
      if (!canRestore(request.userId)) {
        auditFromRequest(request, {
          category: 'backup',
          action: 'BACKUP_VERIFY_DENIED',
          outcome: 'denied',
          targetType: 'backup',
          targetId: request.params.id,
        });
        return response.status(403).json({ error: 'Only an Admin account can verify backups.' });
      }
      if (!isSafeBackupId(request.params.id))
        return response.status(400).json({ error: 'Invalid backup identifier.' });
      const result = verifyBackup(request.params.id);
      if (!result) return response.status(404).json({ error: 'Backup not found.' });
      auditFromRequest(request, {
        category: 'backup',
        action: 'BACKUP_VERIFIED',
        outcome: result.ok ? 'success' : 'failure',
        targetType: 'backup',
        targetId: request.params.id,
        metadata: { ok: Boolean(result.ok) },
      });
      response.json(result);
    }),
  );

  router.post(
    '/:id/restore',
    handle(async (request, response) => {
      if (!isSafeBackupId(request.params.id))
        return response.status(400).json({ error: 'Invalid backup identifier.' });
      if (!canRestore(request.userId)) {
        auditFromRequest(request, {
          category: 'backup',
          action: 'BACKUP_RESTORE_DENIED',
          outcome: 'denied',
          targetType: 'backup',
          targetId: request.params.id,
        });
        return response.status(403).json({ error: 'Only an Admin account can restore a backup.' });
      }
      await confirmPassword(request.userId, request.body?.password);
      const pending = requestRestore(request.params.id, { userId: request.userId });
      if (!pending) return response.status(404).json({ error: 'Backup not found.' });
      auditFromRequest(request, {
        category: 'backup',
        action: 'BACKUP_RESTORE_STAGED',
        outcome: 'success',
        targetType: 'backup',
        targetId: request.params.id,
      });
      response.json({
        pendingRestore: pending,
        message:
          'Restart Chanakya to finish restoring. Your current data is kept as a separate backup.',
      });
    }),
  );

  router.delete(
    '/:id',
    handle((request, response) => {
      if (!isSafeBackupId(request.params.id))
        return response.status(400).json({ error: 'Invalid backup identifier.' });
      if (!canRestore(request.userId)) {
        auditFromRequest(request, {
          category: 'backup',
          action: 'BACKUP_DELETE_DENIED',
          outcome: 'denied',
          targetType: 'backup',
          targetId: request.params.id,
        });
        return response.status(403).json({ error: 'Only an Admin account can delete a backup.' });
      }
      if (!deleteBackup(request.params.id))
        return response.status(404).json({ error: 'Backup not found.' });
      auditFromRequest(request, {
        category: 'backup',
        action: 'BACKUP_DELETED',
        outcome: 'success',
        targetType: 'backup',
        targetId: request.params.id,
      });
      response.json({ deleted: true });
    }),
  );
  return router;
}

export const backupRouter = createBackupRouter();
