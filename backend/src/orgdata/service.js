import { getOrgDataConfig } from './config.js';
import { runQuery as driverRunQuery } from './drivers.js';
import { OrgDataError } from './errors.js';
import { TtlCache } from './cache.js';
import { authorize, mapOrgRole, sameEmployee, scopesFor } from './policy.js';
import { verifyPassword } from './passwords.js';
import { defaultPeriod } from './dateRange.js';
import {
  getOrgLink,
  isActive,
  profileFromRow,
  recordAudit,
  syncOrgUser,
  upsertOrgUser,
} from './identity.js';
import { revokeAllSessionsForUser } from '../services/sessionService.js';

const dataCache = new TtlCache({ maxEntries: 2000 });
const relationCache = new TtlCache({ maxEntries: 5000 });
const RELATION_TTL_MS = 5 * 60 * 1000;
const EMPLOYEE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,39}$/;

export function isOrgDataEnabled() {
  return !!getOrgDataConfig();
}

function requireConfig() {
  const cfg = getOrgDataConfig();
  if (!cfg)
    throw new OrgDataError('Organization data is not set up on this server.', {
      status: 404,
      code: 'ORG_DISABLED',
    });
  return cfg;
}

function query(cfg, connectionName, sql, params, opts) {
  return driverRunQuery(cfg.connections[connectionName], sql, params, opts);
}

const chatbotRoleFor = (cfg, profile) =>
  cfg.roles.chatbotAdminRoles.includes(String(profile.role || '').trim().toLowerCase()) ||
  cfg.roles.chatbotAdminRoles.includes(mapOrgRole(profile.role, cfg.roles))
    ? 'Admin'
    : 'User';

/**
 * Signs a person in against the organization database.
 * @returns {Promise<{ status: 'ok', userId: string } | { status: 'invalid' } | { status: 'inactive' }>}
 * Throws OrgDataError when the organization database cannot be reached.
 */
export async function authenticateWithOrganization(login, password) {
  const cfg = requireConfig();
  const typed = String(login || '').trim();
  if (!typed || typed.length > 128 || typeof password !== 'string' || !password)
    return { status: 'invalid' };
  const params = { login: typed };
  if (cfg.auth.password.scheme === 'sql') params.password = password;
  const rows = await query(cfg, cfg.auth.connection, cfg.auth.lookupSql, params, {
    maxRows: 2,
    label: 'sign-in',
  });
  // Two rows means the login is ambiguous (e.g. one person's username is another's employee ID): refuse.
  if (rows.length !== 1) return { status: 'invalid' };
  const profile = profileFromRow(rows[0]);
  if (!profile.employeeId) {
    console.error('[orgdata] auth.lookupSql returned a row without an employee_id column.');
    throw new OrgDataError('Company sign-in is not configured correctly. Contact your administrator.', {
      status: 500,
      code: 'ORG_CONFIG',
    });
  }
  const passwordOk = await verifyPassword(
    password,
    { hash: profile.passwordHash, salt: profile.passwordSalt },
    cfg.auth.password,
  );
  if (!passwordOk) return { status: 'invalid' };
  if (!isActive(profile.active)) return { status: 'inactive' };
  const userId = upsertOrgUser(profile, { login: typed, chatbotRole: chatbotRoleFor(cfg, profile) });
  return { status: 'ok', userId };
}

/** Re-checks a password for an organization account (account deletion, backup restore). */
export async function confirmOrganizationPassword(userId, password) {
  const link = getOrgLink(userId);
  if (!link?.employeeId) return false;
  const cfg = requireConfig();
  const params = { login: link.employeeId };
  if (cfg.auth.password.scheme === 'sql') params.password = password;
  const rows = await query(cfg, cfg.auth.connection, cfg.auth.lookupSql, params, {
    maxRows: 2,
    label: 'sign-in',
  });
  if (rows.length !== 1) return false;
  const profile = profileFromRow(rows[0]);
  if (!sameEmployee(profile.employeeId, link.employeeId) || !isActive(profile.active)) return false;
  return verifyPassword(password, { hash: profile.passwordHash, salt: profile.passwordSalt }, cfg.auth.password);
}

async function lookupProfile(cfg, employeeId) {
  if (cfg.auth.profileSql) {
    const rows = await query(cfg, cfg.auth.connection, cfg.auth.profileSql, { employeeId }, { maxRows: 2, label: 'profile' });
    return rows.length === 1 ? profileFromRow(rows[0]) : null;
  }
  if (cfg.auth.password.scheme === 'sql') return undefined; // the lookup needs a password; nothing to re-check with
  const rows = await query(cfg, cfg.auth.connection, cfg.auth.lookupSql, { login: employeeId }, { maxRows: 2, label: 'profile' });
  const profile = rows.length === 1 ? profileFromRow(rows[0]) : null;
  return profile && sameEmployee(profile.employeeId, employeeId) ? profile : null;
}

/**
 * The signed-in person as the organization sees them, or null for a local (non-organization)
 * account. Role and active status are re-read from the organization every recheckMinutes, so a
 * role change applies within that time and someone who has left loses access (their sessions end).
 */
export async function getOrgViewer(userId, { now = Date.now() } = {}) {
  const cfg = requireConfig();
  let link = getOrgLink(userId);
  if (!link?.employeeId) return null;
  const syncedAt = link.orgSyncedAt ? Date.parse(link.orgSyncedAt) : 0;
  if (!(now - syncedAt < cfg.auth.recheckMinutes * 60_000)) {
    let profile;
    try {
      profile = await lookupProfile(cfg, link.employeeId);
    } catch (error) {
      // The directory being briefly unreachable must not lock everyone out; the last known role stands.
      console.warn('[orgdata] could not re-check employee status:', error.message);
      profile = undefined;
    }
    if (profile === null || (profile && !isActive(profile.active))) {
      revokeAllSessionsForUser(userId);
      throw new OrgDataError('Your employee account is no longer active, so you have been signed out.', {
        status: 401,
        code: 'ORG_INACTIVE',
      });
    }
    if (profile) {
      syncOrgUser(userId, profile, { chatbotRole: chatbotRoleFor(cfg, profile) });
      link = getOrgLink(userId);
    }
  }
  return {
    userId,
    employeeId: link.employeeId,
    name: link.displayName,
    department: link.department,
    designation: link.designation,
    orgRole: link.orgRole,
    appRole: mapOrgRole(link.orgRole, cfg.roles),
  };
}

async function checkRelation(cfg, kind, viewer, targetEmployeeId) {
  const relation = cfg.relations[kind];
  if (!relation) return false;
  const key = `${kind}:${viewer.employeeId}:${targetEmployeeId}`.toLowerCase();
  const { value } = await relationCache.getOrLoad(key, RELATION_TTL_MS, async () => {
    const rows = await query(
      cfg,
      relation.connection,
      relation.sql,
      { viewerEmployeeId: viewer.employeeId, targetEmployeeId },
      { maxRows: 1, label: `${kind} check` },
    );
    return rows.length > 0;
  });
  return value;
}

/** Datasets this person may open, with the widest scope their role has for each. */
export function datasetsFor(viewer) {
  const cfg = requireConfig();
  return Object.values(cfg.datasets)
    .map((d) => ({ id: d.id, label: d.label, sensitive: d.sensitive, scopes: scopesFor(d, viewer.appRole) }))
    .filter((d) => d.scopes.length);
}

/**
 * Reads one kind of record for the signed-in person (or, where their role allows, another
 * employee). Access is decided before the cache or the database is touched, and every read or
 * refusal is written to the audit trail.
 */
export async function fetchDataset({ userId, datasetId, targetEmployeeId = null, period = null, viewer = null }) {
  const cfg = requireConfig();
  const dataset = cfg.datasets[datasetId];
  if (!dataset)
    throw new OrgDataError(`There is no "${datasetId}" record type.`, { status: 404, code: 'ORG_UNKNOWN_DATASET' });
  viewer ||= await getOrgViewer(userId);
  if (!viewer)
    throw new OrgDataError(
      'Your chatbot account is not linked to an employee record. Sign in with your employee ID and company password.',
      { status: 403, code: 'ORG_NOT_LINKED' },
    );
  const target = targetEmployeeId == null ? viewer.employeeId : String(targetEmployeeId).trim();
  if (!EMPLOYEE_ID_RE.test(target))
    throw new OrgDataError('That employee ID is not valid.', { status: 400, code: 'ORG_BAD_EMPLOYEE' });
  const range = period || defaultPeriod(dataset.defaultPeriod);
  const auditBase = {
    userId,
    employeeId: viewer.employeeId,
    targetEmployeeId: target,
    dataset: dataset.id,
    periodFrom: dataset.usesPeriod ? range.from : null,
    periodTo: dataset.usesPeriod ? range.to : null,
  };

  const decision = await authorize({
    viewer,
    targetEmployeeId: target,
    dataset,
    checkRelation: (kind) => checkRelation(cfg, kind, viewer, target),
  });
  if (!decision.allowed) {
    recordAudit({ ...auditBase, decision: 'denied', reason: decision.reason });
    throw new OrgDataError(decision.reason, { status: 403, code: 'ORG_FORBIDDEN' });
  }

  const params = {
    employeeId: target,
    viewerEmployeeId: viewer.employeeId,
    fromDate: range.from,
    toDate: range.to,
    year: range.year,
    month: range.month,
  };
  const key = JSON.stringify([dataset.id, target.toLowerCase(), range.from, range.to]);
  const started = Date.now();
  const { value, cached } = await dataCache.getOrLoad(key, dataset.cacheSeconds * 1000, async () => {
    // The records and their summary are independent queries: run them at the same time.
    const [rows, summaryRows] = await Promise.all([
      query(cfg, dataset.connection, dataset.sql, params, { maxRows: dataset.maxRows + 1, label: dataset.label }),
      dataset.summarySql
        ? query(cfg, dataset.connection, dataset.summarySql, params, { maxRows: 1, label: `${dataset.label} summary` })
        : Promise.resolve([]),
    ]);
    return {
      rows: rows.slice(0, dataset.maxRows),
      truncated: rows.length > dataset.maxRows,
      summary: summaryRows[0] || null,
      fetchedAt: new Date().toISOString(),
    };
  });
  recordAudit({ ...auditBase, decision: 'allowed', scope: decision.scope, rowCount: value.rows.length });
  return {
    dataset: dataset.id,
    label: dataset.label,
    sensitive: dataset.sensitive,
    employeeId: target,
    self: decision.scope === 'self',
    scope: decision.scope,
    period: dataset.usesPeriod ? range : null,
    rows: value.rows,
    truncated: value.truncated,
    summary: value.summary,
    displayRows: dataset.displayRows,
    fetchedAt: value.fetchedAt,
    cached,
    cacheAgeSeconds: cached ? dataCache.age(key) : 0,
    ms: Date.now() - started,
  };
}

/** Tests: forget cached records and relation checks. */
export function clearOrgDataCaches() {
  dataCache.clear();
  relationCache.clear();
}
