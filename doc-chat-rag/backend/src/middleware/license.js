import { checkSeatAvailability, getLicenseStatus } from '../services/licenseService.js';
import { auditFromRequest } from '../services/auditService.js';

/**
 * Express middleware enforcing offline Ed25519 licensing for feature routes.
 *
 * Behavior by LICENSE_ENFORCEMENT mode:
 *   - `off`    : Pass-through (no blocking; default for local dev/tests).
 *   - `warn`   : Attaches `request.license` and sets `X-License-Warning` if invalid/expiring,
 *                without blocking requests.
 *   - `strict` : Requires a valid, non-expired license permitting the current deployMode
 *                and requested module; rejects unauthorized calls with HTTP 402/403.
 */
export function requireLicense(moduleName = null) {
  return (request, response, next) => {
    const status = getLicenseStatus({ requiredModule: moduleName });
    request.license = status;

    if (status.enforcement === 'off') {
      return next();
    }

    if (status.warning) {
      response.setHeader('X-License-Warning', status.warning);
    }

    if (status.enforcement === 'warn') {
      if (!status.valid) {
        response.setHeader('X-License-Warning', status.reason || 'Unlicensed instance');
      }
      return next();
    }

    // Strict enforcement
    if (!status.valid) {
      const httpStatus =
        status.status === 'module_not_licensed' || status.status === 'deploy_mode_not_licensed'
          ? 403
          : 402;
      auditFromRequest(request, {
        category: 'license',
        action: 'LICENSE_ACCESS_DENIED',
        outcome: 'denied',
        targetType: 'license',
        targetId: status.licenseId || null,
        metadata: {
          status: status.status,
          module: moduleName,
          deployMode: status.deployMode,
        },
      });
      return response.status(httpStatus).json({
        error: status.reason || 'A valid license is required to use this feature.',
        licenseStatus: status.status,
        module: moduleName || undefined,
      });
    }

    next();
  };
}

/**
 * Enforces `maxUsers` seat limit on `/api/auth/register` when `LICENSE_ENFORCEMENT=strict`.
 */
export function requireSeatAvailable(request, response, next) {
  const seat = checkSeatAvailability();
  if (!seat.allowed) {
    auditFromRequest(request, {
      category: 'license',
      action: 'LICENSE_SEAT_LIMIT_REACHED',
      outcome: 'denied',
      targetType: 'license',
      targetId: seat.status?.licenseId || null,
      metadata: {
        activeUsers: seat.status?.activeUsers,
        maxUsers: seat.status?.maxUsers,
      },
    });
    return response.status(403).json({
      error: seat.reason,
      licenseStatus: seat.status?.status || 'seats_exceeded',
    });
  }
  next();
}
