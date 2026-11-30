/**
 * Local operator utility to grant (or revoke) Admin role on a user account in SQLite.
 * Usage:
 *   node scripts/set-admin.mjs <username>           # promote existing user to Admin
 *   node scripts/set-admin.mjs <username> --revoke  # demote back to User
 */
import { db } from '../src/services/db.js';
import { ADMIN_ROLE, USER_ROLE } from '../src/services/authService.js';
import { recordAuditEvent } from '../src/services/auditService.js';

const args = process.argv.slice(2);
const username = String(args.find((a) => !a.startsWith('--')) || '')
  .trim()
  .toLowerCase();
const revoke = args.includes('--revoke');

if (!username) {
  console.error('Usage: node scripts/set-admin.mjs <username> [--revoke]');
  process.exit(1);
}

const existing = db.prepare('SELECT id, username, role FROM users WHERE username = ?').get(username);
if (!existing) {
  console.error(`User "${username}" not found. Register the account in the app first.`);
  process.exit(1);
}

const nextRole = revoke ? USER_ROLE : ADMIN_ROLE;
const nextPermissions = revoke ? JSON.stringify(['read', 'write']) : JSON.stringify(['read', 'write', 'admin']);
db.prepare('UPDATE users SET role = ?, permissions = ? WHERE id = ?').run(
  nextRole,
  nextPermissions,
  existing.id,
);

recordAuditEvent({
  category: 'admin',
  action: 'USER_ROLE_CHANGED',
  outcome: 'success',
  actorUsername: 'cli-operator',
  actorRole: 'System',
  targetType: 'user',
  targetId: existing.id,
  metadata: {
    targetUsername: existing.username,
    previousRole: existing.role,
    nextRole,
  },
});

console.log(`Updated @${existing.username}: role is now "${nextRole}".`);
