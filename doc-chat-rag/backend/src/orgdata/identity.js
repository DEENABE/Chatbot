import crypto from 'node:crypto';
import { db } from '../services/db.js';

/**
 * The link between a chatbot account and an employee record. Organization accounts are created on
 * first successful sign-in ("just-in-time"), so nobody registers: name, department, designation
 * and role are copied from the organization database and refreshed on every sign-in.
 */

/** Columns the lookup row may use for each field, so most HR schemas work with plain aliases. */
const FIELD_ALIASES = {
  employeeId: ['employee_id', 'employeeid', 'emp_id', 'empid', 'emp_no', 'empno', 'employee_no', 'employee_code', 'emp_code', 'staff_id', 'batch_no', 'batch_number', 'batchno'],
  username: ['username', 'user_name', 'login', 'login_name', 'login_id', 'userid', 'user_id'],
  name: ['name', 'full_name', 'fullname', 'display_name', 'employee_name', 'emp_name'],
  department: ['department', 'dept', 'dept_name', 'department_name'],
  role: ['role', 'role_name', 'role_code', 'user_role', 'access_role', 'app_role'],
  designation: ['designation', 'job_title', 'title', 'position'],
  email: ['email', 'email_id', 'mail', 'official_email'],
  passwordHash: ['password_hash', 'pwd_hash', 'passwordhash', 'hash', 'password'],
  passwordSalt: ['password_salt', 'pwd_salt', 'salt'],
  active: ['active', 'is_active', 'isactive', 'status', 'enabled', 'employment_status'],
};

function lowerKeys(row) {
  const out = {};
  for (const [key, value] of Object.entries(row || {})) out[key.toLowerCase()] = value;
  return out;
}

export function pickField(row, field) {
  const lower = row && !row.__lowered ? lowerKeys(row) : row;
  for (const alias of FIELD_ALIASES[field]) if (alias in lower) return lower[alias];
  return undefined;
}

const clean = (value, max = 120) => {
  if (value == null) return null;
  const text = String(value).trim();
  return text ? text.slice(0, max) : null;
};

/** The person's profile from a lookup row (field names matched case-insensitively). */
export function profileFromRow(row) {
  const lowered = { ...lowerKeys(row), __lowered: true };
  const get = (field) => pickField(lowered, field);
  return {
    employeeId: clean(get('employeeId'), 40),
    username: clean(get('username'), 64),
    name: clean(get('name')),
    department: clean(get('department')),
    role: clean(get('role'), 60),
    designation: clean(get('designation')),
    email: clean(get('email'), 254),
    active: get('active'),
    passwordHash: get('passwordHash'),
    passwordSalt: get('passwordSalt'),
  };
}

const INACTIVE = new Set(['0', 'n', 'no', 'false', 'inactive', 'i', 'disabled', 'resigned', 'terminated', 'relieved', 'left', 'exited', 'separated', 'suspended', 'blocked', 'locked']);

/** An employee is active unless the row says otherwise; no status column means active. */
export function isActive(value) {
  if (value === undefined || value === null) return true;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (Buffer.isBuffer(value)) return value.some((b) => b !== 0);
  return !INACTIVE.has(String(value).trim().toLowerCase());
}

const USER_COLUMNS =
  'id, username, displayName, email, department, role, authSource, employeeId, orgRole, designation, orgSyncedAt';

export function getOrgLink(userId) {
  return db.prepare(`SELECT ${USER_COLUMNS} FROM users WHERE id = ?`).get(userId) || null;
}

export function findUserByEmployeeId(employeeId) {
  return (
    db
      .prepare(`SELECT ${USER_COLUMNS} FROM users WHERE employeeId = ? COLLATE NOCASE`)
      .get(employeeId) || null
  );
}

/** Refreshes name, department, role and designation from the organization. */
export function syncOrgUser(userId, profile, { chatbotRole }) {
  db.prepare(
    `UPDATE users
        SET displayName = COALESCE(?, displayName),
            email = COALESCE(?, email),
            department = ?,
            designation = ?,
            orgRole = ?,
            role = ?,
            orgSyncedAt = ?
      WHERE id = ?`,
  ).run(
    profile.name,
    profile.email,
    profile.department,
    profile.designation,
    profile.role,
    chatbotRole,
    new Date().toISOString(),
    userId,
  );
}

function freeUsername(preferred, employeeId) {
  const taken = (name) => !!db.prepare('SELECT 1 FROM users WHERE username = ?').get(name);
  const candidates = [preferred, String(employeeId).toLowerCase(), `emp-${String(employeeId).toLowerCase()}`];
  for (const candidate of candidates) if (candidate && !taken(candidate)) return candidate;
  return `emp-${String(employeeId).toLowerCase()}-${crypto.randomBytes(3).toString('hex')}`;
}

/**
 * Finds the chatbot account linked to this employee, creating it on first sign-in, and refreshes
 * its profile. Returns the chatbot user id.
 */
export function upsertOrgUser(profile, { login, chatbotRole }) {
  const run = db.transaction(() => {
    const existing = findUserByEmployeeId(profile.employeeId);
    if (existing) {
      syncOrgUser(existing.id, profile, { chatbotRole });
      return existing.id;
    }
    const id = crypto.randomUUID();
    const preferred = String(profile.username || login || profile.employeeId).toLowerCase().trim();
    // The organization password is never stored. The local hash is random and matches nothing,
    // so the account can only be entered through organization sign-in.
    db.prepare(
      `INSERT INTO users (id, username, displayName, email, department, role, permissions, passwordHash, salt,
                          createdAt, authSource, employeeId, orgRole, designation, orgSyncedAt)
       VALUES (@id, @username, @displayName, @email, @department, @role, @permissions, @passwordHash, @salt,
               @createdAt, 'org', @employeeId, @orgRole, @designation, @orgSyncedAt)`,
    ).run({
      id,
      username: freeUsername(preferred, profile.employeeId),
      displayName: profile.name || preferred,
      email: profile.email,
      department: profile.department,
      role: chatbotRole,
      permissions: JSON.stringify(['read', 'write']),
      passwordHash: crypto.randomBytes(64).toString('hex'),
      salt: crypto.randomBytes(16).toString('hex'),
      createdAt: new Date().toISOString(),
      employeeId: profile.employeeId,
      orgRole: profile.role,
      designation: profile.designation,
      orgSyncedAt: new Date().toISOString(),
    });
    return id;
  });
  return run();
}

export function recordAudit(entry) {
  try {
    db.prepare(
      `INSERT INTO org_data_audit (id, userId, employeeId, targetEmployeeId, dataset, decision, scope, rowCount, reason,
                                   periodFrom, periodTo, createdAt)
       VALUES (@id, @userId, @employeeId, @targetEmployeeId, @dataset, @decision, @scope, @rowCount, @reason,
               @periodFrom, @periodTo, @createdAt)`,
    ).run({
      id: crypto.randomUUID(),
      userId: entry.userId ?? null,
      employeeId: entry.employeeId ?? null,
      targetEmployeeId: entry.targetEmployeeId ?? null,
      dataset: entry.dataset,
      decision: entry.decision,
      scope: entry.scope ?? null,
      rowCount: entry.rowCount ?? null,
      reason: entry.reason ?? null,
      periodFrom: entry.periodFrom ?? null,
      periodTo: entry.periodTo ?? null,
      createdAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error('[orgdata] audit write failed:', error.message);
  }
}
