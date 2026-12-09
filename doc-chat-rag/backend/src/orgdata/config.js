import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config as appConfig } from '../config.js';
import { normalizeClient, closeAllConnections } from './drivers.js';
import { assertReadOnlySql } from './sqlParams.js';
import { configError } from './errors.js';

/**
 * Organization data is switched on by one JSON file (default `<APP_DATA_PATH>/orgdata.json`, or the
 * path in ORG_DATA_CONFIG). It names the databases, the login lookup, the role mapping and one
 * fixed, parameterized query per kind of record. See orgdata.example.json and docs/ORG_DATA.md.
 *
 * Secrets never go in the file: every password or connection string is read from the environment
 * variable the file names (passwordEnv, connectionStringEnv), so the file can be reviewed and
 * versioned without exposing credentials.
 *
 * The file is re-read when it changes, so an administrator can adjust a query without restarting.
 */

export const PASSWORD_SCHEMES = [
  'bcrypt',
  'scrypt',
  'pbkdf2-sha256',
  'pbkdf2-sha512',
  'pbkdf2-sha1',
  'sha256',
  'sha512',
  'sha1',
  'md5',
  'plaintext',
  'sql',
];
const WEAK_SCHEMES = new Set(['sha1', 'md5', 'plaintext']);
const PERIODS = ['thisMonth', 'lastMonth', 'thisYear', 'financialYear', 'all', 'none'];
export const SCOPES = ['self', 'team', 'department', 'all', 'none'];

const clamp = (value, min, max, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
};
const isObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
const lower = (value) => String(value ?? '').trim().toLowerCase();

function normalizeConnection(name, raw) {
  if (!isObject(raw)) throw configError(`connections.${name} must be an object.`);
  for (const secret of ['password', 'connectionString'])
    if (raw[secret] !== undefined)
      throw configError(
        `connections.${name}.${secret} is not allowed in the file. Put it in an environment variable and name that variable in "${secret}Env".`,
      );
  const dialect = normalizeClient(raw.client);
  if (!raw.connectionStringEnv && !raw.host && !raw.connectString)
    throw configError(`connections.${name} needs "host" (or "connectionStringEnv").`);
  const pool = isObject(raw.pool) ? raw.pool : {};
  const cfg = {
    ...raw,
    name,
    dialect,
    timeoutMs: clamp(raw.timeoutMs, 1000, 60000, 8000),
    connectTimeoutMs: clamp(raw.connectTimeoutMs, 1000, 60000, 8000),
    pool: {
      min: clamp(pool.min, 0, 50, 0),
      max: clamp(pool.max, 1, 100, 10),
      idleMs: clamp(pool.idleMs, 1000, 3_600_000, 30000),
    },
  };
  cfg.fingerprint = crypto
    .createHash('sha1')
    .update(JSON.stringify({ ...cfg, fingerprint: undefined }))
    .digest('hex')
    .slice(0, 12);
  return cfg;
}

function requireConnection(connections, name, where) {
  if (!connections[name]) throw configError(`${where} uses connection "${name}", which is not defined.`);
  return name;
}

function normalizeAccess(raw, where) {
  if (raw === undefined) return null;
  if (!isObject(raw)) throw configError(`${where}.access must map role names to a scope.`);
  const access = {};
  for (const [role, rule] of Object.entries(raw)) {
    const scopes = (Array.isArray(rule) ? rule : [rule]).map(lower);
    for (const scope of scopes)
      if (!SCOPES.includes(scope))
        throw configError(`${where}.access.${role}: "${scope}" is not one of ${SCOPES.join(', ')}.`);
    access[lower(role)] = scopes.filter((s) => s !== 'none');
  }
  return access;
}

function normalizeDataset(id, raw, connections) {
  const where = `datasets.${id}`;
  if (!isObject(raw)) throw configError(`${where} must be an object.`);
  if (!/^[a-z][a-z0-9_]{0,39}$/.test(id))
    throw configError(`${where}: dataset names use lowercase letters, digits and _.`);
  if (raw.enabled === false) return null;
  const connection = requireConnection(connections, raw.connection, where);
  if (typeof raw.sql !== 'string') throw configError(`${where}.sql is required.`);
  assertReadOnlySql(raw.sql, { allowProcedure: raw.allowProcedure === true, where: `${where}.sql` });
  if (raw.summarySql !== undefined)
    assertReadOnlySql(raw.summarySql, {
      allowProcedure: raw.allowProcedure === true,
      where: `${where}.summarySql`,
    });
  const sensitive = raw.sensitive === true || id === 'medical';
  const maxRows = clamp(raw.maxRows, 1, 5000, 500);
  const usesPeriod = /:(?:fromDate|toDate|year|month)\b/.test(`${raw.sql} ${raw.summarySql || ''}`);
  // A dated record with no period asked for shows the current month rather than years of rows.
  const defaultPeriod = raw.defaultPeriod ?? (usesPeriod ? 'thisMonth' : 'none');
  if (!PERIODS.includes(defaultPeriod))
    throw configError(`${where}.defaultPeriod must be one of ${PERIODS.join(', ')}.`);
  return {
    id,
    label: typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : id,
    connection,
    sql: raw.sql,
    summarySql: raw.summarySql,
    allowProcedure: raw.allowProcedure === true,
    keywords: Array.isArray(raw.keywords) ? raw.keywords.map(lower).filter(Boolean) : null,
    usesPeriod,
    defaultPeriod,
    sensitive,
    // Sensitive records are not kept in memory between requests unless the config asks for it.
    cacheSeconds: clamp(raw.cacheSeconds, 0, 86400, sensitive ? 0 : 60),
    maxRows,
    displayRows: Math.min(maxRows, clamp(raw.displayRows, 1, 500, 50)),
    access: normalizeAccess(raw.access, where),
  };
}

export function normalizeOrgDataConfig(raw) {
  if (!isObject(raw)) throw configError('the file must contain a JSON object.');
  if (raw.enabled === false) return null;
  if (!isObject(raw.connections) || !Object.keys(raw.connections).length)
    throw configError('"connections" must define at least one database.');
  const connections = {};
  for (const [name, value] of Object.entries(raw.connections)) {
    if (!/^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(name))
      throw configError(`connection name "${name}" may use letters, digits, _ and -.`);
    connections[name] = normalizeConnection(name, value);
  }

  const authRaw = raw.auth;
  if (!isObject(authRaw)) throw configError('"auth" is required (how employees sign in).');
  const connection = requireConnection(connections, authRaw.connection, 'auth');
  if (typeof authRaw.lookupSql !== 'string') throw configError('auth.lookupSql is required.');
  assertReadOnlySql(authRaw.lookupSql, { where: 'auth.lookupSql' });
  if (!/:login\b/.test(authRaw.lookupSql))
    throw configError('auth.lookupSql must use :login (what the person typed as username).');
  if (authRaw.profileSql !== undefined) {
    assertReadOnlySql(authRaw.profileSql, { where: 'auth.profileSql' });
    if (!/:employeeId\b/.test(authRaw.profileSql))
      throw configError('auth.profileSql must use :employeeId.');
  }
  const password = isObject(authRaw.password) ? { ...authRaw.password } : {};
  password.scheme = lower(password.scheme || 'bcrypt');
  if (!PASSWORD_SCHEMES.includes(password.scheme))
    throw configError(`auth.password.scheme must be one of ${PASSWORD_SCHEMES.join(', ')}.`);
  if (password.scheme === 'sql' && !/:password\b/.test(authRaw.lookupSql))
    throw configError('auth.password.scheme "sql" needs auth.lookupSql to check :password itself.');
  if (password.scheme === 'plaintext' && password.allowPlaintext !== true)
    throw configError(
      'auth.password.scheme "plaintext" also needs "allowPlaintext": true. Storing plain passwords is unsafe; prefer bcrypt.',
    );
  if (WEAK_SCHEMES.has(password.scheme))
    console.warn(
      `[orgdata] auth.password.scheme "${password.scheme}" is weak. Ask the HR system owner to move to bcrypt or PBKDF2.`,
    );
  password.encoding = password.encoding === 'base64' ? 'base64' : 'hex';
  password.saltPosition = password.saltPosition === 'suffix' ? 'suffix' : 'prefix';
  password.iterations = clamp(password.iterations, 1, 10_000_000, 100000);
  password.keyLength = clamp(password.keyLength, 8, 512, password.scheme === 'scrypt' ? 64 : 32);

  const rolesRaw = isObject(raw.roles) ? raw.roles : {};
  const roleMap = {};
  for (const [orgRole, appRole] of Object.entries(isObject(rolesRaw.map) ? rolesRaw.map : {}))
    roleMap[lower(orgRole)] = lower(appRole);

  const relations = {};
  for (const [kind, value] of Object.entries(isObject(raw.relations) ? raw.relations : {})) {
    if (!['team', 'department'].includes(kind))
      throw configError(`relations.${kind}: only "team" and "department" are supported.`);
    requireConnection(connections, value?.connection, `relations.${kind}`);
    assertReadOnlySql(value.sql, { where: `relations.${kind}.sql` });
    relations[kind] = { connection: value.connection, sql: value.sql };
  }

  const datasets = {};
  for (const [id, value] of Object.entries(isObject(raw.datasets) ? raw.datasets : {})) {
    const dataset = normalizeDataset(id, value, connections);
    if (!dataset) continue;
    for (const scopes of Object.values(dataset.access || {}))
      for (const scope of scopes)
        if ((scope === 'team' || scope === 'department') && !relations[scope])
          throw configError(`datasets.${id} grants "${scope}" access but relations.${scope} is not defined.`);
    datasets[id] = dataset;
  }

  return {
    enabled: true,
    disableSelfRegistration: raw.disableSelfRegistration !== false,
    loginHint:
      typeof raw.loginHint === 'string' && raw.loginHint.trim()
        ? raw.loginHint.trim().slice(0, 120)
        : 'Sign in with your employee ID and company password.',
    connections,
    auth: {
      connection,
      lookupSql: authRaw.lookupSql,
      profileSql: authRaw.profileSql,
      password,
      // Role and active status are re-read from the organization this often, so a resignation or a
      // role change takes effect without waiting for the 7-day session to expire.
      recheckMinutes: clamp(authRaw.recheckMinutes, 1, 1440, 30),
    },
    roles: {
      map: roleMap,
      default: lower(rolesRaw.default || 'employee'),
      chatbotAdminRoles: (Array.isArray(rolesRaw.chatbotAdminRoles) ? rolesRaw.chatbotAdminRoles : []).map(
        lower,
      ),
    },
    relations,
    datasets,
  };
}

export const orgDataConfigPath = () =>
  process.env.ORG_DATA_CONFIG
    ? path.resolve(process.env.ORG_DATA_CONFIG)
    : path.join(appConfig.appDataPath, 'orgdata.json');

let loaded = { key: null, value: null, error: null };
let override; // undefined: read the file; null or object: tests

function onConfigChanged() {
  closeAllConnections().catch(() => {});
}

/** The active, validated config, or null when organization data is off, missing or invalid (see getOrgDataConfigError). */
export function getOrgDataConfig() {
  if (override !== undefined) return override;
  const file = orgDataConfigPath();
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    if (loaded.key !== null) onConfigChanged();
    loaded = { key: null, value: null, error: null };
    return null;
  }
  const key = `${file}:${stat.mtimeMs}:${stat.size}`;
  if (loaded.key === key) return loaded.value;
  if (loaded.key !== null) onConfigChanged();
  try {
    const value = normalizeOrgDataConfig(JSON.parse(fs.readFileSync(file, 'utf8')));
    loaded = { key, value, error: null };
    if (value)
      console.log(
        `[orgdata] loaded ${file}: ${Object.keys(value.connections).length} connection(s), datasets ${Object.keys(value.datasets).join(', ') || 'none'}`,
      );
  } catch (error) {
    loaded = { key, value: null, error: error.message };
    console.error(`[orgdata] ${file} was not loaded:`, error.message);
  }
  return loaded.value;
}

export function getOrgDataConfigError() {
  if (override !== undefined) return null;
  getOrgDataConfig();
  return loaded.error;
}

/** Tests: pass a raw config object (validated like the file), null to switch off, or undefined to go back to the file. */
export function setOrgDataConfigForTests(raw) {
  override = raw === undefined ? undefined : raw === null ? null : normalizeOrgDataConfig(raw);
  return override;
}
