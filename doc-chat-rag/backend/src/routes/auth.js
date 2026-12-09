import { Router } from 'express';
import multer from 'multer';
import {
  registerUser,
  loginUser,
  getUserById,
  getUserProfileStats,
  updateUserProfile,
  changePassword,
  deleteAccount,
  requestPasswordReset,
  resetPasswordWithToken,
  AuthError,
} from '../services/authService.js';
import { createSession, revokeSession } from '../services/sessionService.js';
import {
  ipAuthLimiter,
  loginLimiter,
  progressiveLoginDelay,
  resetRequestLimiter,
  resetConfirmLimiter,
  registerLimiter,
} from '../middleware/rateLimiter.js';
import { requireAuth } from '../middleware/auth.js';
import { requireSeatAvailable } from '../middleware/license.js';
import { getOrgDataConfig } from '../orgdata/config.js';
import { auditFromRequest } from '../services/auditService.js';
import { optionalString } from '../lib/validate.js';
import {
  AVATAR_MAX_BYTES,
  AVATAR_TYPES,
  deleteAvatar,
  getAvatar,
  saveAvatar,
} from '../services/avatarService.js';

export const authRouter = Router();

// Memory storage: the picture goes straight into SQLite and is never written to disk as a file.
const avatarUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: AVATAR_MAX_BYTES, files: 1, fields: 0 },
  fileFilter: (_request, file, done) => done(null, AVATAR_TYPES.includes(file.mimetype)),
});

// Upper bounds only (Step 2: oversized strings) — presence/format/min-length
// stays owned entirely by authService, which already tests it thoroughly.
// A username/displayName with no cap at all would otherwise be stored and
// echoed back at whatever size a client sends, bounded only by the 10mb
// JSON body limit.
const MAX_USERNAME = 64;
const MAX_DISPLAY_NAME = 120;
const MAX_EMAIL = 254; // RFC 5321 total-address limit
const MAX_DEPARTMENT = 120;

// authService throws AuthError specifically for its deliberate failures
// (bad password, duplicate username, wrong credentials) — hand-authored
// messages that are safe to show the client. Every route below used to
// catch and echo `error.message` unconditionally, deliberate or not: a
// genuinely unexpected failure (a DB I/O error, a corrupted database
// file, a bug) would have leaked its raw internal message to the client
// and been reported under a client-side status (400/401) instead of a
// server-side one. This is the same distinction app.js's generic error
// handler already makes for every other route via ValidationError's
// `.status` — auth routes just never routed through it, since AuthError
// carries no status (login needs 401, the rest need 400 — the route
// already knows which, per call site).
function respondToAuthError(request, response, error, expectedStatus) {
  if (!(error instanceof AuthError)) {
    console.error(`[${request.id || '-'}] auth error:`, error);
    return response.status(500).json({ error: 'Unexpected local server error.' });
  }
  response.status(error.status || expectedStatus).json({ error: error.message });
}

// What the sign-in screen should offer: with organization sign-in on, people sign in with their
// employee ID and company password and the Register form is hidden (accounts are created on first sign-in).
authRouter.get('/options', (_request, response) => {
  const org = getOrgDataConfig();
  response.json({
    organizationSignIn: !!org,
    selfRegistration: !org?.disableSelfRegistration,
    loginHint: org?.loginHint || null,
  });
});

// Register user — auto-issues a session, same as login, so the client can go
// straight into the app without a separate round trip.
authRouter.post(
  '/register',
  ipAuthLimiter,
  registerLimiter,
  requireSeatAvailable,
  async (request, response) => {
    try {
      const { password } = request.body || {};
      const username = optionalString(request.body?.username, 'Username', {
        min: 0,
        max: MAX_USERNAME,
      });
      const displayName = optionalString(request.body?.displayName, 'Display name', {
        min: 0,
        max: MAX_DISPLAY_NAME,
      });
      const department =
        request.body?.department === ''
          ? ''
          : optionalString(request.body?.department, 'Department', {
              min: 0,
              max: MAX_DEPARTMENT,
            });
      const user = await registerUser(username, displayName, password, department);
      const { token, expiresAt } = createSession(user.id);
      auditFromRequest(request, {
        category: 'auth',
        action: 'REGISTER_SUCCESS',
        outcome: 'success',
        actorUserId: user.id,
        actorUsername: user.username,
        actorRole: user.role,
        targetType: 'user',
        targetId: user.id,
        metadata: { department: user.department || null },
      });
      response.status(201).json({ user, token, expiresAt });
    } catch (error) {
      auditFromRequest(request, {
        category: 'auth',
        action: 'REGISTER_FAILED',
        outcome: 'failure',
        targetType: 'user',
        metadata: { reason: error instanceof AuthError ? error.message : 'internal_error' },
      });
      respondToAuthError(request, response, error, 400);
    }
  },
);

// Login user — layered rate limiting: a broad per-IP ceiling shared across
// all auth endpoints, then a tighter per-account (ip+username) limiter that
// only counts failures, then a progressive delay once failures start
// piling up within the window. scryptSync's own cost is no longer the only
// thing slowing a guessing script down.
authRouter.post(
  '/login',
  ipAuthLimiter,
  loginLimiter,
  progressiveLoginDelay,
  async (request, response) => {
    let attemptedUsername = null;
    try {
      const { password } = request.body || {};
      const username = optionalString(request.body?.username, 'Username', {
        min: 0,
        max: MAX_USERNAME,
      });
      attemptedUsername = username ? username.toLowerCase().trim() : null;
      const user = await loginUser(username, password);
      const { token, expiresAt } = createSession(user.id);
      auditFromRequest(request, {
        category: 'auth',
        action: 'LOGIN_SUCCESS',
        outcome: 'success',
        actorUserId: user.id,
        actorUsername: user.username,
        actorRole: user.role,
        targetType: 'user',
        targetId: user.id,
      });
      response.json({ user, token, expiresAt });
    } catch (error) {
      auditFromRequest(request, {
        category: 'auth',
        action: 'LOGIN_FAILED',
        outcome: 'failure',
        actorUsername: attemptedUsername,
        targetType: 'user',
      });
      respondToAuthError(request, response, error, 401);
    }
  },
);

// Log out — revokes only the session making this call, not every device.
authRouter.post('/logout', requireAuth, (request, response) => {
  revokeSession(request.sessionToken);
  auditFromRequest(request, {
    category: 'auth',
    action: 'LOGOUT',
    outcome: 'success',
    targetType: 'session',
  });
  response.json({ ok: true });
});

// Get current user profile
authRouter.get('/me', requireAuth, async (request, response, next) => {
  try {
    const user = await getUserById(request.userId);
    if (!user) {
      return response.status(401).json({ error: 'User not found.' });
    }
    response.json({ user });
  } catch (error) {
    next(error);
  }
});

// Live per-user workspace stats & refreshed profile snapshot
authRouter.get('/profile-stats', requireAuth, async (request, response, next) => {
  try {
    const summary = await getUserProfileStats(request.userId);
    if (!summary) {
      return response.status(401).json({ error: 'User not found.' });
    }
    response.json(summary);
  } catch (error) {
    next(error);
  }
});

// Profile picture: PNG/JPEG/WebP up to 2 MB, checked by its file signature.
authRouter.get('/avatar', requireAuth, (request, response) => {
  const avatar = getAvatar(request.userId);
  if (!avatar) return response.status(404).json({ error: 'No profile picture.' });
  response.setHeader('Content-Type', avatar.mimeType);
  response.setHeader('Cache-Control', 'private, no-cache');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.send(avatar.bytes);
});

authRouter.put('/avatar', requireAuth, avatarUpload.single('avatar'), (request, response, next) => {
  try {
    if (!request.file)
      return response.status(400).json({ error: 'Choose a PNG, JPEG or WebP image.' });
    const { updatedAt } = saveAvatar(request.userId, request.file.buffer, request.file.mimetype);
    response.json({ avatarUpdatedAt: updatedAt });
  } catch (error) {
    next(error);
  }
});

authRouter.delete('/avatar', requireAuth, (request, response) => {
  deleteAvatar(request.userId);
  response.json({ avatarUpdatedAt: null });
});

// Change password (authenticated — requires current password). Changing it
// revokes every session for the account (see authService), so this route
// re-issues a fresh token for the device that just made the change —
// otherwise the caller would immediately lock itself out too.
authRouter.post('/change-password', requireAuth, async (request, response) => {
  try {
    const { currentPassword, newPassword } = request.body || {};
    await changePassword(request.userId, currentPassword, newPassword);
    const { token, expiresAt } = createSession(request.userId);
    auditFromRequest(request, {
      category: 'auth',
      action: 'PASSWORD_CHANGED',
      outcome: 'success',
      targetType: 'user',
      targetId: request.userId,
    });
    response.json({ ok: true, token, expiresAt });
  } catch (error) {
    auditFromRequest(request, {
      category: 'auth',
      action: 'PASSWORD_CHANGE_FAILED',
      outcome: 'failure',
      targetType: 'user',
      targetId: request.userId,
    });
    respondToAuthError(request, response, error, 400);
  }
});

// Delete account — irreversible, so it's gated the same way as
// change-password (requires the current password, not just a valid
// session) rather than a bare DELETE that only proves "has a live token".
authRouter.delete('/account', requireAuth, async (request, response) => {
  try {
    const { password } = request.body || {};
    const existing = await getUserById(request.userId);
    await deleteAccount(request.userId, password);
    revokeSession(request.sessionToken);
    auditFromRequest(request, {
      category: 'auth',
      action: 'ACCOUNT_DELETED',
      outcome: 'success',
      actorUserId: request.userId,
      actorUsername: existing?.username || null,
      actorRole: existing?.role || null,
      targetType: 'user',
      targetId: request.userId,
    });
    response.json({ ok: true });
  } catch (error) {
    auditFromRequest(request, {
      category: 'auth',
      action: 'ACCOUNT_DELETE_FAILED',
      outcome: 'failure',
      targetType: 'user',
      targetId: request.userId,
    });
    respondToAuthError(request, response, error, 400);
  }
});

// Forgot password — request a reset code. Always the exact same response
// regardless of whether the account exists, so this endpoint can't be used
// to enumerate accounts by content or (see authService.js) by making the
// dominant CPU-bound cost differ between the two cases.
authRouter.post(
  '/forgot-password',
  ipAuthLimiter,
  resetRequestLimiter,
  async (request, response) => {
    try {
      const { username } = request.body || {};
      await requestPasswordReset(username);
      auditFromRequest(request, {
        category: 'auth',
        action: 'PASSWORD_RESET_REQUESTED',
        outcome: 'success',
        targetType: 'user',
      });
    } catch (error) {
      // Never let an internal failure here distinguish itself in the
      // response — log server-side (no sensitive values), respond the same.
      console.error('[auth] forgot-password request failed:', error.message);
    }
    response.json({
      ok: true,
      message: 'If that account exists, a reset code has been generated on this device.',
    });
  },
);

// Reset password using a reset code from /forgot-password. No auth
// required (the caller is, by definition, logged out) — identity comes
// entirely from the token itself, never from a client-supplied username.
authRouter.post(
  '/reset-password',
  ipAuthLimiter,
  resetConfirmLimiter,
  async (request, response) => {
    try {
      const { token, newPassword } = request.body || {};
      await resetPasswordWithToken(token, newPassword);
      auditFromRequest(request, {
        category: 'auth',
        action: 'PASSWORD_RESET_SUCCESS',
        outcome: 'success',
        targetType: 'user',
      });
      response.json({ ok: true });
    } catch (error) {
      auditFromRequest(request, {
        category: 'auth',
        action: 'PASSWORD_RESET_FAILED',
        outcome: 'failure',
        targetType: 'user',
      });
      respondToAuthError(request, response, error, 400);
    }
  },
);

// Update profile settings. `role` (and any other privileged field) is
// deliberately never read from the request body here — a self-service
// profile edit must never be able to promote its own account (Step 9/13/18:
// mass assignment / vertical privilege escalation). See authService for the
// matching allowlist enforced again at the DB-write layer.
authRouter.patch('/profile', requireAuth, async (request, response, next) => {
  try {
    const displayName =
      request.body?.displayName === ''
        ? ''
        : optionalString(request.body?.displayName, 'Display name', {
            min: 0,
            max: MAX_DISPLAY_NAME,
          });
    const email =
      request.body?.email === ''
        ? ''
        : optionalString(request.body?.email, 'Email', {
            min: 0,
            max: MAX_EMAIL,
          });
    const department =
      request.body?.department === ''
        ? ''
        : optionalString(request.body?.department, 'Department', {
            min: 0,
            max: MAX_DEPARTMENT,
          });
    const user = await updateUserProfile(request.userId, {
      displayName,
      email,
      department,
    });
    auditFromRequest(request, {
      category: 'auth',
      action: 'PROFILE_UPDATED',
      outcome: 'success',
      targetType: 'user',
      targetId: request.userId,
    });
    response.json({ user });
  } catch (error) {
    next(error);
  }
});
