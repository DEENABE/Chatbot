import crypto from 'node:crypto';
import { compileNamedSql } from './sqlParams.js';
import { OrgDataError, configError } from './errors.js';

/**
 * One kept-open connection pool per configured database. Opening a connection (TCP, TLS, login) is
 * the slowest part of a small query, often slower than the query itself, so pools are opened once
 * and reused by every request.
 *
 * Drivers are loaded only when a connection of that type is configured, so an organization on SQL
 * Server alone never needs the Oracle driver installed.
 */

const CLIENT_ALIASES = {
  mssql: 'mssql',
  sqlserver: 'mssql',
  'sql-server': 'mssql',
  'sql server': 'mssql',
  mysql: 'mysql',
  mariadb: 'mysql',
  postgres: 'postgres',
  postgresql: 'postgres',
  pg: 'postgres',
  oracle: 'oracle',
  oracledb: 'oracle',
};

export function normalizeClient(client) {
  const dialect = CLIENT_ALIASES[String(client || '').trim().toLowerCase()];
  if (!dialect)
    throw configError(
      `unknown database type "${client}". Use one of: mssql, mysql, postgres, oracle.`,
    );
  return dialect;
}

const PACKAGES = { mssql: 'mssql', mysql: 'mysql2', postgres: 'pg', oracle: 'oracledb' };

async function loadDriver(dialect) {
  const name = PACKAGES[dialect];
  try {
    const mod = await import(dialect === 'mysql' ? 'mysql2/promise' : name);
    return mod.default ?? mod;
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND' || error?.code === 'MODULE_NOT_FOUND')
      throw new OrgDataError(
        `The ${name} database driver is not installed. Run "npm install ${name}" in the backend folder.`,
        { status: 503, code: 'ORG_DRIVER_MISSING' },
      );
    throw error;
  }
}

/** Reads a credential from the environment variable the config names (never from the config file itself). */
function credential(cfg, key, { required = false } = {}) {
  const envName = cfg[`${key}Env`];
  if (envName) {
    const value = process.env[envName];
    if (value === undefined || value === '')
      throw new OrgDataError(
        `Environment variable ${envName} (connection "${cfg.name}") is not set.`,
        { status: 503, code: 'ORG_CONFIG' },
      );
    return value;
  }
  if (key === 'user' && cfg.user) return cfg.user;
  if (required) throw configError(`connection "${cfg.name}" needs ${key}Env.`);
  return undefined;
}

const preparedName = (text) =>
  `orgdata_${crypto.createHash('sha1').update(text).digest('hex').slice(0, 20)}`;

const FACTORIES = {
  async mssql(cfg, lib) {
    const connectionString = credential(cfg, 'connectionString');
    const pool = new lib.ConnectionPool(
      connectionString || {
        server: cfg.host,
        port: cfg.port ? Number(cfg.port) : undefined,
        database: cfg.database,
        domain: cfg.domain,
        user: credential(cfg, 'user', { required: true }),
        password: credential(cfg, 'password', { required: true }),
        requestTimeout: cfg.timeoutMs,
        connectionTimeout: cfg.connectTimeoutMs,
        pool: { max: cfg.pool.max, min: cfg.pool.min, idleTimeoutMillis: cfg.pool.idleMs },
        options: {
          encrypt: cfg.encrypt !== false,
          trustServerCertificate: cfg.trustServerCertificate === true,
          instanceName: cfg.port ? undefined : cfg.instanceName,
          readOnlyIntent: true, // routes to a readable secondary when an availability group has one
          appName: 'Chanakya-OrgData',
          // HR systems store local wall-clock times; reading them as UTC would shift 09:30 to 15:00 in India.
          useUTC: cfg.useUTC === true,
        },
      },
    );
    pool.on?.('error', (error) => console.warn(`[orgdata] ${cfg.name} pool error:`, error.message));
    await pool.connect();
    return {
      async query(text, values) {
        const request = pool.request();
        for (const [key, value] of Object.entries(values)) request.input(key, value);
        const result = await request.query(text);
        return result.recordset || [];
      },
      close: () => pool.close(),
    };
  },

  async mysql(cfg, lib) {
    const connectionString = credential(cfg, 'connectionString');
    const pool = lib.createPool(
      connectionString || {
        host: cfg.host,
        port: cfg.port ? Number(cfg.port) : 3306,
        database: cfg.database,
        user: credential(cfg, 'user', { required: true }),
        password: credential(cfg, 'password', { required: true }),
        connectionLimit: cfg.pool.max,
        maxIdle: Math.max(cfg.pool.min, 1),
        idleTimeout: cfg.pool.idleMs,
        waitForConnections: true,
        connectTimeout: cfg.connectTimeoutMs,
        ssl: cfg.ssl || undefined,
        timezone: cfg.timezone || 'local',
        supportBigNumbers: true,
      },
    );
    // Defense in depth on top of a read-only account: every pooled session refuses writes.
    if (cfg.readOnlySession !== false)
      pool.on('connection', (connection) =>
        connection.query('SET SESSION TRANSACTION READ ONLY', () => {}),
      );
    await pool.query('SELECT 1');
    return {
      async query(text, values) {
        const [rows] = await pool.query({ sql: text, timeout: cfg.timeoutMs }, values);
        return Array.isArray(rows) ? rows : [];
      },
      close: () => pool.end(),
    };
  },

  async postgres(cfg, lib) {
    const connectionString = credential(cfg, 'connectionString');
    const pool = new lib.Pool({
      ...(connectionString
        ? { connectionString }
        : {
            host: cfg.host,
            port: cfg.port ? Number(cfg.port) : 5432,
            database: cfg.database,
            user: credential(cfg, 'user', { required: true }),
            password: credential(cfg, 'password', { required: true }),
          }),
      max: cfg.pool.max,
      idleTimeoutMillis: cfg.pool.idleMs,
      connectionTimeoutMillis: cfg.connectTimeoutMs,
      statement_timeout: cfg.timeoutMs,
      query_timeout: cfg.timeoutMs + 1000,
      application_name: 'chanakya-orgdata',
      ssl: cfg.ssl || undefined,
      options: cfg.readOnlySession !== false ? '-c default_transaction_read_only=on' : undefined,
    });
    // An idle client that loses its server emits 'error' on the pool; unhandled, it would end the process.
    pool.on('error', (error) => console.warn(`[orgdata] ${cfg.name} pool error:`, error.message));
    const probe = await pool.connect();
    probe.release();
    return {
      async query(text, values) {
        // Named statement: PostgreSQL plans it once per connection and reuses the plan.
        const result = await pool.query({ name: preparedName(text), text, values });
        return result.rows || [];
      },
      close: () => pool.end(),
    };
  },

  async oracle(cfg, lib) {
    if (lib.CLOB !== undefined) lib.fetchAsString = [lib.CLOB];
    const connectString =
      credential(cfg, 'connectionString') ||
      cfg.connectString ||
      `${cfg.host}:${cfg.port || 1521}/${cfg.serviceName || cfg.database}`;
    const pool = await lib.createPool({
      user: credential(cfg, 'user', { required: true }),
      password: credential(cfg, 'password', { required: true }),
      connectString,
      poolMin: cfg.pool.min,
      poolMax: cfg.pool.max,
      poolIncrement: 1,
      poolTimeout: Math.max(1, Math.round(cfg.pool.idleMs / 1000)),
      stmtCacheSize: 60, // parsed statements are reused across requests
    });
    return {
      async query(text, values, { maxRows }) {
        const connection = await pool.getConnection();
        try {
          connection.callTimeout = cfg.timeoutMs;
          const result = await connection.execute(text, values, {
            outFormat: lib.OUT_FORMAT_OBJECT,
            maxRows,
          });
          return result.rows || [];
        } finally {
          await connection.close();
        }
      },
      close: () => pool.close(0),
    };
  },
};

const testFactories = new Map();

/** Tests replace a database type with an in-memory fake: `factory(cfg) -> { query(text, values, opts), close() }`. */
export function registerDriverFactoryForTests(dialect, factory) {
  if (factory) testFactories.set(dialect, factory);
  else testFactories.delete(dialect);
}

const pools = new Map();

async function openConnection(cfg) {
  const fake = testFactories.get(cfg.dialect);
  if (fake) return fake(cfg);
  const lib = await loadDriver(cfg.dialect);
  return FACTORIES[cfg.dialect](cfg, lib);
}

function connectionFor(cfg) {
  const key = `${cfg.name}:${cfg.fingerprint}`;
  if (!pools.has(key)) {
    const opening = openConnection(cfg).catch((error) => {
      pools.delete(key); // the next request retries instead of reusing a failed open forever
      throw error;
    });
    pools.set(key, opening);
  }
  return pools.get(key);
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new OrgDataError(`The ${label} database did not answer in time.`, {
            status: 504,
            code: 'ORG_TIMEOUT',
          }),
        ),
      ms,
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Runs one read query on a configured connection and returns plain row objects.
 * Driver errors are logged in full on the server and replaced with a plain message for the person.
 */
export async function runQuery(cfg, sql, params, { maxRows = 500, label = 'query' } = {}) {
  const { text, values } = compileNamedSql(sql, params, cfg.dialect);
  let connection;
  try {
    connection = await withTimeout(
      connectionFor(cfg),
      cfg.connectTimeoutMs + 2000,
      cfg.name,
    );
  } catch (error) {
    if (error instanceof OrgDataError) throw error;
    console.error(`[orgdata] could not connect to "${cfg.name}" (${cfg.dialect}):`, error.message);
    throw new OrgDataError(`Could not reach the ${cfg.name} database. Try again in a minute.`, {
      status: 503,
      code: 'ORG_UNREACHABLE',
    });
  }
  try {
    const rows = await withTimeout(
      connection.query(text, values, { maxRows }),
      cfg.timeoutMs + 1000,
      cfg.name,
    );
    return rows.slice(0, maxRows);
  } catch (error) {
    if (error instanceof OrgDataError) throw error;
    console.error(`[orgdata] ${label} failed on "${cfg.name}" (${cfg.dialect}):`, error.message);
    throw new OrgDataError(
      `The ${label} lookup failed on the ${cfg.name} database. Ask your administrator to check the server log.`,
      { status: 502, code: 'ORG_QUERY_FAILED' },
    );
  }
}

/** Opens (or reuses) the pool and runs the cheapest possible statement; used by the admin connection test. */
export async function pingConnection(cfg) {
  const started = Date.now();
  const sql = cfg.dialect === 'oracle' ? 'SELECT 1 AS ok FROM DUAL' : 'SELECT 1 AS ok';
  await runQuery(cfg, sql, {}, { maxRows: 1, label: 'connection test' });
  return Date.now() - started;
}

export async function closeAllConnections() {
  const open = [...pools.values()];
  pools.clear();
  await Promise.allSettled(
    open.map(async (opening) => {
      const connection = await opening;
      await connection.close();
    }),
  );
}
