import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { requireAuth } from '../middleware/auth.js';
import { db } from '../services/db.js';
import { AuthError, confirmPassword } from '../services/authService.js';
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
  return admins.length === 0 || admins.some((a) => a.id === userId);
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
    handle((request, response) =>
      response.json({
        backups: listBackups(),
        inProgress: backupInProgress(),
        pendingRestore: pendingRestore(),
        lastRestore: lastRestore(),
        canRestore: canRestore(request.userId),
      }),
    ),
  );

  router.post(
    '/',
    handle(async (request, response) => {
      const backup = await createBackup({ userId: request.userId, note: request.body?.note });
      response.status(201).json({ backup });
    }),
  );

  router.delete(
    '/restore',
    handle((_request, response) => response.json({ cancelled: cancelRestore() })),
  );

  router.post(
    '/:id/verify',
    handle((request, response) => {
      const result = verifyBackup(request.params.id);
      if (!result) return response.status(404).json({ error: 'Backup not found.' });
      response.json(result);
    }),
  );

  router.post(
    '/:id/restore',
    handle(async (request, response) => {
      if (!canRestore(request.userId))
        return response.status(403).json({ error: 'Only an Admin account can restore a backup.' });
      await confirmPassword(request.userId, request.body?.password);
      const pending = requestRestore(request.params.id, { userId: request.userId });
      if (!pending) return response.status(404).json({ error: 'Backup not found.' });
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
      if (!deleteBackup(request.params.id))
        return response.status(404).json({ error: 'Backup not found.' });
      response.json({ deleted: true });
    }),
  );
  return router;
}

export const backupRouter = createBackupRouter();
