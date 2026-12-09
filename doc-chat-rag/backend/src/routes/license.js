import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { requireAuth } from '../middleware/auth.js';
import { config } from '../config.js';
import { db } from '../services/db.js';
import {
  getLicenseStatus,
  installLicense,
  removeLicense,
} from '../services/licenseService.js';
import { auditFromRequest } from '../services/auditService.js';

/**
 * Offline Enterprise License management API (`/api/license`).
 *
 *   GET    /api/license          Authenticated: live license status, seat usage, machine ID, deploy mode
 *   POST   /api/license/install  Admin (or initial user before any Admin exists): verify & install signed `.lic`
 *   DELETE /api/license          Admin (or initial user before any Admin exists): remove installed `.lic`
 */
const canManageLicense = (userId) => {
  const admins = db.prepare("SELECT id FROM users WHERE role = 'Admin'").all();
  if (admins.some((a) => a.id === userId)) return true;
  if (admins.length > 0) return false;
  if (config.network?.deployMode === 'lan') {
    const totalUsers = Number(db.prepare('SELECT COUNT(*) AS count FROM users').get()?.count || 0);
    return totalUsers <= 1;
  }
  return true;
};

export const licenseRouter = Router();

licenseRouter.use(
  rateLimit({
    windowMs: 60 * 1000,
    max: 60,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many license requests.' },
  }),
);
licenseRouter.use(requireAuth);

licenseRouter.get('/', (request, response) => {
  const status = getLicenseStatus();
  response.json({
    ...status,
    canManage: canManageLicense(request.userId),
  });
});

licenseRouter.post('/install', (request, response) => {
  if (!canManageLicense(request.userId)) {
    auditFromRequest(request, {
      category: 'license',
      action: 'LICENSE_INSTALL_DENIED',
      outcome: 'denied',
      targetType: 'license',
      metadata: { reason: 'admin_required' },
    });
    return response.status(403).json({ error: 'Admin privileges required to install a license.' });
  }

  const raw = request.body?.license ?? request.body;
  if (!raw || (typeof raw === 'string' && !raw.trim())) {
    return response.status(400).json({ error: 'Provide a signed license JSON or Base64 key.' });
  }

  try {
    const installed = installLicense(raw);
    auditFromRequest(request, {
      category: 'license',
      action: 'LICENSE_INSTALLED',
      outcome: 'success',
      targetType: 'license',
      targetId: installed.licenseId,
      metadata: {
        customer: installed.customer,
        tier: installed.tier,
        maxUsers: installed.maxUsers,
        modules: installed.modules,
        deployModes: installed.deployModes,
        expiresAt: installed.expiresAt,
        machineLocked: installed.machineLocked,
      },
    });
    response.status(201).json({
      ...installed,
      canManage: true,
    });
  } catch (error) {
    auditFromRequest(request, {
      category: 'license',
      action: 'LICENSE_INSTALL_REJECTED',
      outcome: 'failure',
      targetType: 'license',
      metadata: {
        code: error.code || 'invalid',
        reason: error.message,
      },
    });
    const status = Number.isInteger(error.status) ? error.status : 400;
    response.status(status).json({ error: error.message || 'Invalid license file.' });
  }
});

licenseRouter.delete('/', (request, response) => {
  if (!canManageLicense(request.userId)) {
    auditFromRequest(request, {
      category: 'license',
      action: 'LICENSE_REMOVE_DENIED',
      outcome: 'denied',
      targetType: 'license',
      metadata: { reason: 'admin_required' },
    });
    return response.status(403).json({ error: 'Admin privileges required to remove a license.' });
  }
  const previous = getLicenseStatus();
  const removed = removeLicense();
  auditFromRequest(request, {
    category: 'license',
    action: 'LICENSE_REMOVED',
    outcome: 'success',
    targetType: 'license',
    targetId: previous.licenseId || null,
    metadata: { removed },
  });
  response.json({
    removed,
    license: getLicenseStatus({ refresh: true }),
  });
});
