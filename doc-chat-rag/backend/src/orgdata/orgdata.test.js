import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
// Static imports here must not reach ../config.js: it fixes the data folder when first imported,
// and the end-to-end test below must run against a temporary database, never the real one.
import { compileNamedSql, assertReadOnlySql } from './sqlParams.js';
import { parsePeriod, defaultPeriod } from './dateRange.js';
import { authorize, mapOrgRole } from './policy.js';
import { TtlCache } from './cache.js';
import { verifyPassword } from './passwords.js';

const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'chanakya-orgdata-test-'));
process.env.APP_DATA_PATH = fixtureRoot;
const { config: appConfig } = await import('../config.js');
assert.ok(
  path.resolve(appConfig.dbFile).startsWith(path.resolve(fixtureRoot) + path.sep),
  'the test database must live in the temporary folder',
);
const { normalizeOrgDataConfig } = await import('./config.js');

const NOW = new Date(2026, 11, 4, 10, 30); // Friday 4 Dec 2026, 10:30 local

// ── SQL parameters ─────────────────────────────────────────────────────

test('one named-parameter query compiles for all four databases', () => {
  const sql =
    "SELECT * FROM t WHERE emp = :employeeId AND d BETWEEN :fromDate AND :toDate AND note <> ':notAParam' -- :comment\n AND x = :employeeId";
  const params = { employeeId: 'E1', fromDate: '2026-04-01', toDate: '2026-12-04', unused: 1 };

  const pg = compileNamedSql(sql, params, 'postgres');
  assert.match(pg.text, /emp = \$1 AND d BETWEEN \$2 AND \$3/);
  assert.match(pg.text, /x = \$1$/); // a repeated name reuses its number
  assert.deepEqual(pg.values, ['E1', '2026-04-01', '2026-12-04']);

  const my = compileNamedSql(sql, params, 'mysql');
  assert.equal((my.text.match(/\?/g) || []).length, 4);
  assert.deepEqual(my.values, ['E1', '2026-04-01', '2026-12-04', 'E1']);

  const ms = compileNamedSql(sql, params, 'mssql');
  assert.match(ms.text, /emp = @employeeId/);
  assert.deepEqual(ms.values, { employeeId: 'E1', fromDate: '2026-04-01', toDate: '2026-12-04' });

  const ora = compileNamedSql(sql, params, 'oracle');
  assert.match(ora.text, /emp = :employeeId/);

  for (const compiled of [pg, my, ms, ora]) {
    assert.match(compiled.text, /':notAParam'/, 'string literals are left alone');
    assert.match(compiled.text, /-- :comment/, 'comments are left alone');
  }
});

test('PostgreSQL casts survive and a missing parameter is refused', () => {
  assert.equal(
    compileNamedSql('SELECT :fromDate::date AS d', { fromDate: '2026-01-01' }, 'postgres').text,
    'SELECT $1::date AS d',
  );
  assert.throws(() => compileNamedSql('SELECT :missing', {}, 'mysql'), /:missing/);
  assert.throws(() => compileNamedSql('SELECT :x', { x: undefined }, 'mysql'), /:x/);
});

test('only single read statements are accepted', () => {
  assert.ok(assertReadOnlySql('SELECT update_date, created_at FROM t WHERE x = :x'));
  assert.ok(assertReadOnlySql('WITH a AS (SELECT 1 AS n) SELECT n FROM a;'));
  assert.ok(assertReadOnlySql("SELECT 'drop table x' AS s"), 'keywords inside strings are fine');
  assert.throws(() => assertReadOnlySql('UPDATE t SET a = 1'), /SELECT or WITH/);
  assert.throws(() => assertReadOnlySql('SELECT 1; DELETE FROM t'), /single statement/);
  assert.throws(() => assertReadOnlySql('SELECT * INTO backup FROM t'), /changes data/);
  assert.throws(() => assertReadOnlySql('WITH d AS (DELETE FROM t RETURNING *) SELECT * FROM d'), /changes data/);
  assert.throws(() => assertReadOnlySql('SELECT * FROM t FOR UPDATE'), /changes data/);
  assert.throws(() => assertReadOnlySql('EXEC dbo.GetPayslip @id = 1'), /allowProcedure/);
  assert.ok(assertReadOnlySql('EXEC dbo.GetPayslip :id', { allowProcedure: true }));
});

// ── periods ────────────────────────────────────────────────────────────

test('periods are read from the request in code', () => {
  const p = (text) => parsePeriod(text, { now: NOW });
  assert.deepEqual([p('attendance from april to now').from, p('attendance from april to now').to], ['2026-04-01', '2026-12-04']);
  assert.deepEqual([p('this period to now').from, p('this period to now').to], ['2026-12-01', '2026-12-04']);
  assert.deepEqual([p('last month').from, p('last month').to, p('last month').month], ['2026-11-01', '2026-11-30', 11]);
  assert.equal(p('last month').label, 'Nov 2026');
  assert.deepEqual([p('01/04/2026 to 15/04/2026').from, p('01/04/2026 to 15/04/2026').to], ['2026-04-01', '2026-04-15']);
  assert.deepEqual([p('since january').from, p('since january').to], ['2026-01-01', '2026-12-04']);
  assert.deepEqual([p('last 7 days').from, p('last 7 days').to], ['2026-11-28', '2026-12-04']);
  assert.deepEqual([p('this financial year').from, p('this financial year').to], ['2026-04-01', '2026-12-04']);
  assert.deepEqual([p('payslip for march 2026').from, p('payslip for march 2026').to], ['2026-03-01', '2026-03-31']);
  assert.deepEqual([p('2026-02-03').from, p('2026-02-03').to], ['2026-02-03', '2026-02-03']);
  assert.deepEqual([p('yesterday').from, p('today').from], ['2026-12-03', '2026-12-04']);
  // A month without a year is its latest past occurrence; "april to march" spans the financial year.
  const feb = new Date(2027, 1, 10);
  assert.equal(parsePeriod('april', { now: feb }).from, '2026-04-01');
  assert.deepEqual(
    [parsePeriod('from april to march', { now: new Date(2027, 3, 20) }).from, parsePeriod('from april to march', { now: new Date(2027, 3, 20) }).to],
    ['2026-04-01', '2027-03-31'],
  );
  // "may I see…" is not the month of May; no period at all is null.
  assert.equal(p('may I see my attendance'), null);
  assert.equal(p('show my attendance'), null);
  assert.deepEqual([defaultPeriod('thisMonth', { now: NOW }).from, defaultPeriod('lastMonth', { now: NOW }).to], ['2026-12-01', '2026-11-30']);
});

// ── access policy ──────────────────────────────────────────────────────

test('access is decided by role and relation, never by the request text', async () => {
  const dataset = { label: 'Salary slip', access: { employee: ['self'], manager: ['team'], hr: ['all'] } };
  const viewer = (appRole) => ({ employeeId: 'E1', appRole });
  const never = async () => false;
  assert.equal((await authorize({ viewer: viewer('employee'), targetEmployeeId: 'e1', dataset, checkRelation: never })).scope, 'self');
  const denied = await authorize({ viewer: viewer('employee'), targetEmployeeId: 'E2', dataset, checkRelation: never });
  assert.equal(denied.allowed, false);
  assert.match(denied.reason, /only your own/);
  assert.equal((await authorize({ viewer: viewer('manager'), targetEmployeeId: 'E2', dataset, checkRelation: async (k) => k === 'team' })).scope, 'team');
  assert.equal((await authorize({ viewer: viewer('manager'), targetEmployeeId: 'E3', dataset, checkRelation: never })).allowed, false);
  assert.equal((await authorize({ viewer: viewer('hr'), targetEmployeeId: 'E9', dataset, checkRelation: never })).scope, 'all');
  assert.equal((await authorize({ viewer: viewer('contractor'), targetEmployeeId: 'E1', dataset, checkRelation: never })).allowed, false, 'an unmapped role gets nothing');
  assert.equal((await authorize({ viewer: viewer('anyone'), targetEmployeeId: 'E1', dataset: { label: 'X' }, checkRelation: never })).scope, 'self', 'no access map means self-only');
  const roles = { map: { mgr: 'manager' }, default: 'employee' };
  assert.equal(mapOrgRole('MGR', roles), 'manager');
  assert.equal(mapOrgRole('', roles), 'employee');
});

// ── cache ──────────────────────────────────────────────────────────────

test('cache expires entries and shares lookups already in flight', async () => {
  let clock = 0;
  const cache = new TtlCache({ maxEntries: 2, now: () => clock });
  let loads = 0;
  const loader = () => new Promise((resolve) => setTimeout(() => resolve(++loads), 5));
  const [a, b] = await Promise.all([cache.getOrLoad('k', 1000, loader), cache.getOrLoad('k', 1000, loader)]);
  assert.equal(loads, 1, 'two identical requests at once run one query');
  assert.equal(a.value, b.value);
  assert.equal((await cache.getOrLoad('k', 1000, loader)).cached, true);
  clock = 1001;
  assert.equal((await cache.getOrLoad('k', 1000, loader)).cached, false);
  await cache.getOrLoad('zero', 0, loader);
  assert.equal(cache.get('zero'), undefined, 'ttl 0 is never stored');
});

// ── passwords ──────────────────────────────────────────────────────────

test('organization password hashes are checked in their own format', async () => {
  const salted = crypto.createHash('sha256').update('saltSecret-pass1').digest('hex');
  const sha = { scheme: 'sha256', encoding: 'hex', saltPosition: 'prefix' };
  assert.equal(await verifyPassword('Secret-pass1', { hash: salted, salt: 'salt' }, sha), true);
  assert.equal(await verifyPassword('wrong', { hash: salted, salt: 'salt' }, sha), false);
  // SQL Server HASHBYTES returns bytes, and hex may be upper case with a 0x prefix.
  assert.equal(await verifyPassword('Secret-pass1', { hash: Buffer.from(salted, 'hex'), salt: 'salt' }, sha), true);
  assert.equal(await verifyPassword('Secret-pass1', { hash: `0x${salted.toUpperCase()}`, salt: 'salt' }, sha), true);

  const pbkdf = crypto.pbkdf2Sync('Secret-pass1', 'na', 1000, 32, 'sha256').toString('base64');
  assert.equal(
    await verifyPassword('Secret-pass1', { hash: pbkdf, salt: 'na' }, { scheme: 'pbkdf2-sha256', encoding: 'base64', iterations: 1000, keyLength: 32 }),
    true,
  );
  const scryptHash = crypto.scryptSync('Secret-pass1', 's', 64).toString('hex');
  assert.equal(await verifyPassword('Secret-pass1', { hash: scryptHash, salt: 's' }, { scheme: 'scrypt', encoding: 'hex', keyLength: 64 }), true);
  assert.equal(await verifyPassword('x', { hash: 'x' }, { scheme: 'plaintext', encoding: 'hex' }), false, 'plaintext needs allowPlaintext');
  assert.equal(await verifyPassword('', { hash: salted, salt: 'salt' }, sha), false);
});

test('bcrypt hashes are checked when bcryptjs is installed', async (t) => {
  let bcrypt;
  try {
    bcrypt = (await import('bcryptjs')).default;
  } catch {
    t.skip('bcryptjs not installed');
    return;
  }
  const hash = bcrypt.hashSync('Secret-pass1', 4);
  assert.equal(await verifyPassword('Secret-pass1', { hash }, { scheme: 'bcrypt', encoding: 'hex' }), true);
  assert.equal(await verifyPassword('nope', { hash }, { scheme: 'bcrypt', encoding: 'hex' }), false);
});

// ── config validation ──────────────────────────────────────────────────

test('config refuses secrets in the file, writes in queries and unknown connections', () => {
  const base = () => ({
    connections: { hr: { client: 'sqlserver', host: 'h', user: 'u', passwordEnv: 'P' } },
    auth: { connection: 'hr', lookupSql: 'SELECT * FROM v WHERE login = :login', password: { scheme: 'sha256' } },
    datasets: {},
  });
  assert.equal(normalizeOrgDataConfig(base()).connections.hr.dialect, 'mssql');
  assert.throws(() => normalizeOrgDataConfig({ ...base(), connections: { hr: { client: 'mssql', host: 'h', password: 'x' } } }), /environment variable/);
  assert.throws(() => normalizeOrgDataConfig({ ...base(), connections: { hr: { client: 'db2', host: 'h' } } }), /mssql, mysql, postgres, oracle/);
  assert.throws(() => normalizeOrgDataConfig({ ...base(), datasets: { a: { connection: 'hr', sql: 'DELETE FROM a' } } }), /SELECT or WITH/);
  assert.throws(() => normalizeOrgDataConfig({ ...base(), datasets: { a: { connection: 'nope', sql: 'SELECT 1' } } }), /not defined/);
  assert.throws(
    () => normalizeOrgDataConfig({ ...base(), datasets: { a: { connection: 'hr', sql: 'SELECT 1', access: { manager: 'team' } } } }),
    /relations.team/,
  );
  assert.throws(() => normalizeOrgDataConfig({ ...base(), auth: { ...base().auth, password: { scheme: 'plaintext' } } }), /allowPlaintext/);
  assert.equal(normalizeOrgDataConfig({ ...base(), enabled: false }), null);
  const medical = normalizeOrgDataConfig({ ...base(), datasets: { medical: { connection: 'hr', sql: 'SELECT 1 AS a WHERE :fromDate < :toDate' } } }).datasets.medical;
  assert.equal(medical.sensitive, true);
  assert.equal(medical.cacheSeconds, 0, 'medical records are not cached by default');
});

// ── end to end: sign-in, chat answer, access, audit ───────────────────

const sha = (salt, password) => crypto.createHash('sha256').update(salt + password).digest('hex');
const EMPLOYEES = [
  { emp_code: 'E1001', login_name: 'asha', full_name: 'Asha Kumar', dept_name: 'Engineering', role_code: 'EMP', designation: 'Engineer', status: 'Active', manager: 'M2001' },
  { emp_code: 'E1002', login_name: 'ravi', full_name: 'Ravi Iyer', dept_name: 'Engineering', role_code: 'EMP', designation: 'Engineer', status: 'Active', manager: 'M2001' },
  { emp_code: 'E1003', login_name: 'lata', full_name: 'Lata Shah', dept_name: 'Finance', role_code: 'EMP', designation: 'Analyst', status: 'Active', manager: 'M2009' },
  { emp_code: 'M2001', login_name: 'meena', full_name: 'Meena Rao', dept_name: 'Engineering', role_code: 'MGR', designation: 'Manager', status: 'Active', manager: null },
  { emp_code: 'X3001', login_name: 'gone', full_name: 'Former Person', dept_name: 'Sales', role_code: 'EMP', designation: 'Rep', status: 'Resigned', manager: null },
].map((e) => ({ ...e, pwd_salt: `salt-${e.emp_code}`, pwd_hash: sha(`salt-${e.emp_code}`, 'Company-pass1') }));

function fakeDatabase(calls) {
  return (cfg) => ({
    async query(text, values) {
      calls.push({ connection: cfg.name, dialect: cfg.dialect, text, values });
      const named = Array.isArray(values) ? null : values;
      const first = Array.isArray(values) ? values[0] : null;
      const table = text.match(/\bFROM\s+(\w+)/i)?.[1];
      const byCode = (code) => EMPLOYEES.find((e) => e.emp_code.toLowerCase() === String(code).toLowerCase());
      switch (table) {
        case 'login_view': {
          const login = String(named.login).toLowerCase();
          return EMPLOYEES.filter((e) => e.login_name === login || e.emp_code.toLowerCase() === login);
        }
        case 'profile_view':
          return EMPLOYEES.filter((e) => e.emp_code === named.employeeId).map(({ pwd_hash, pwd_salt, ...rest }) => rest);
        case 'team_view':
          return byCode(named.targetEmployeeId)?.manager === named.viewerEmployeeId ? [{ ok: 1 }] : [];
        case 'attendance':
          return [
            { att_date: new Date(2026, 3, 1), in_time: new Date(1970, 0, 1, 9, 12), status: 'P' },
            { att_date: new Date(2026, 3, 2), in_time: new Date(1970, 0, 1, 9, 45), status: 'P' },
          ];
        case 'attendance_totals':
          return [{ present_days: 2, absent_days: 0 }];
        case 'payslips':
          return [{ pay_month: 'Nov 2026', gross_pay: '85000.00', net_pay: 71234.5, pf_account_no: '100200300' }];
        case 'employee_personal':
          return [{ name: byCode(named.employeeId).full_name, date_of_birth: new Date(1995, 4, 17), blood_group: 'O+', personal_mobile: '90000 00000', current_address: 'Chennai' }];
        case 'medical_records':
          return first === 'E1001' ? [{ visit_date: new Date(2026, 5, 1), record_type: 'Annual check-up', fitness_status: 'Fit' }] : [];
        default:
          throw new Error(`fake database has no table ${table}`);
      }
    },
    close: async () => {},
  });
}

const testConfig = () => ({
  disableSelfRegistration: true,
  connections: {
    hrms: { client: 'mssql', host: 'hrms.test', user: 'ro', passwordEnv: 'ORGDATA_TEST_PASSWORD' },
    attendance: { client: 'mysql', host: 'att.test', user: 'ro', passwordEnv: 'ORGDATA_TEST_PASSWORD' },
    payroll: { client: 'oracle', host: 'pay.test', user: 'ro', passwordEnv: 'ORGDATA_TEST_PASSWORD' },
    health: { client: 'postgres', host: 'ohc.test', user: 'ro', passwordEnv: 'ORGDATA_TEST_PASSWORD' },
  },
  auth: {
    connection: 'hrms',
    lookupSql: 'SELECT * FROM login_view WHERE login_name = :login OR emp_code = :login',
    profileSql: 'SELECT * FROM profile_view WHERE emp_code = :employeeId',
    password: { scheme: 'sha256', saltPosition: 'prefix' },
  },
  roles: { map: { EMP: 'employee', MGR: 'manager', HR: 'hr' } },
  relations: { team: { connection: 'hrms', sql: 'SELECT 1 AS ok FROM team_view WHERE t = :targetEmployeeId AND m = :viewerEmployeeId' } },
  datasets: {
    attendance: {
      label: 'Attendance',
      connection: 'attendance',
      sql: 'SELECT att_date, in_time, status FROM attendance WHERE emp_code = :employeeId AND att_date BETWEEN :fromDate AND :toDate',
      summarySql: 'SELECT COUNT(*) AS present_days FROM attendance_totals WHERE emp_code = :employeeId AND att_date BETWEEN :fromDate AND :toDate',
      access: { employee: 'self', manager: 'team', hr: 'all' },
    },
    payslip: {
      label: 'Salary slip',
      connection: 'payroll',
      sql: "SELECT * FROM payslips WHERE emp_code = :employeeId AND pay_month BETWEEN TO_DATE(:fromDate, 'YYYY-MM-DD') AND TO_DATE(:toDate, 'YYYY-MM-DD')",
      defaultPeriod: 'lastMonth',
      access: { employee: 'self', manager: 'self', hr: 'all' },
    },
    hr_profile: { label: 'HR information', connection: 'hrms', sql: 'SELECT * FROM profile_view WHERE emp_code = :employeeId', access: { employee: 'self', manager: 'team' } },
    biodata: { label: 'Bio data', connection: 'hrms', sql: 'SELECT * FROM employee_personal WHERE emp_code = :employeeId', access: { employee: 'self', manager: 'self' } },
    medical: {
      label: 'Medical records',
      connection: 'health',
      sql: 'SELECT * FROM medical_records WHERE emp_code = :employeeId AND visit_date BETWEEN :fromDate AND :toDate',
      defaultPeriod: 'all',
      access: { employee: 'self', manager: 'self' },
    },
  },
});

test('organization sign-in creates the account, and chat answers HR requests from live records', async (t) => {
  process.env.ORGDATA_TEST_PASSWORD = 'not-used-by-the-fake';
  const { db } = await import('../services/db.js');
  const { setOrgDataConfigForTests } = await import('./config.js');
  const { registerDriverFactoryForTests, closeAllConnections } = await import('./drivers.js');
  const auth = await import('../services/authService.js');
  const { answerOrgDataQuestion, detectOrgDataRequest, formatValue } = await import('./chatAnswer.js');
  const { fetchDataset, getOrgViewer, clearOrgDataCaches } = await import('./service.js');
  const { createSession, verifySession } = await import('../services/sessionService.js');

  const calls = [];
  for (const dialect of ['mssql', 'mysql', 'postgres', 'oracle']) registerDriverFactoryForTests(dialect, fakeDatabase(calls));
  t.after(async () => {
    for (const dialect of ['mssql', 'mysql', 'postgres', 'oracle']) registerDriverFactoryForTests(dialect, null);
    setOrgDataConfigForTests(undefined);
    await closeAllConnections();
    db.close();
    await fs.rm(fixtureRoot, { recursive: true, force: true });
  });

  // A local administrator registered before company sign-in was switched on keeps signing in locally.
  setOrgDataConfigForTests(null);
  const admin = await auth.registerUser('localadmin', 'Local Admin', 'Local-admin-pass1');
  const cfg = setOrgDataConfigForTests(testConfig());

  await t.test('self-registration is closed and the local account still works', async () => {
    await assert.rejects(auth.registerUser('newperson', 'New', 'Whatever-pass1'), /employee ID and company password/);
    assert.equal((await auth.loginUser('localadmin', 'Local-admin-pass1')).id, admin.id);
    await assert.rejects(auth.loginUser('localadmin', 'Company-pass1'), /Invalid username or password/);
  });

  let asha;
  await t.test('first sign-in creates the account with name, department and role from the organization', async () => {
    asha = await auth.loginUser('asha', 'Company-pass1');
    assert.equal(asha.employeeId, 'E1001');
    assert.equal(asha.displayName, 'Asha Kumar');
    assert.equal(asha.department, 'Engineering');
    assert.equal(asha.designation, 'Engineer');
    assert.equal(asha.orgRole, 'EMP');
    assert.equal(asha.authSource, 'org');
    assert.equal(asha.role, 'User');
    // Signing in with the employee ID reaches the same account.
    assert.equal((await auth.loginUser('E1001', 'Company-pass1')).id, asha.id);
    await assert.rejects(auth.loginUser('asha', 'wrong-pass'), /Invalid username or password/);
    await assert.rejects(auth.loginUser('nobody', 'Company-pass1'), /Invalid username or password/);
    await assert.rejects(auth.loginUser('gone', 'Company-pass1'), /not active/);
    await assert.rejects(auth.changePassword(asha.id, 'Company-pass1', 'New-pass-123'), /managed by your organization/);
    await auth.confirmPassword(asha.id, 'Company-pass1');
    await assert.rejects(auth.confirmPassword(asha.id, 'nope'), /incorrect/);
    const stored = db.prepare('SELECT passwordHash FROM users WHERE id = ?').get(asha.id);
    assert.notEqual(stored.passwordHash, sha('salt-E1001', 'Company-pass1'), 'the company password is never stored');
  });

  await t.test('one chat message reads every record type at once, from four different databases', async () => {
    calls.length = 0;
    const answer = await answerOrgDataQuestion({
      userId: asha.id,
      message: 'list my attendace record from april to now, salary silp, hr informatio, bio data, medical record',
      now: NOW,
    });
    assert.deepEqual(answer.datasets.sort(), ['attendance', 'biodata', 'hr_profile', 'medical', 'payslip']);
    assert.match(answer.text, /Here you go, \*\*Asha Kumar\*\* \(E1001 · Engineer · Engineering\)/);
    assert.match(answer.text, /### Attendance · 1 Apr 2026 – 4 Dec 2026/);
    assert.match(answer.text, /\| Att date \| In time \| Status \|/);
    assert.match(answer.text, /\| 2026-04-01 \| 09:12 \| P \|/);
    assert.match(answer.text, /- \*\*Present days:\*\* 2/);
    assert.match(answer.text, /### Medical records[\s\S]*Confidential/);
    assert.match(answer.text, /85,000/, 'amounts get separators');
    assert.match(answer.text, /100200300/, 'account numbers do not');
    assert.match(answer.text, /- \*\*Blood group:\*\* O\+/, 'a single wide record is shown as a list');
    // Each query went to its own database type with that driver's placeholders and bound values.
    const attendance = calls.find((c) => /FROM attendance /.test(c.text));
    assert.equal(attendance.dialect, 'mysql');
    assert.match(attendance.text, /emp_code = \? AND att_date BETWEEN \? AND \?/);
    assert.deepEqual(attendance.values, ['E1001', '2026-04-01', '2026-12-04']);
    const payslip = calls.find((c) => /FROM payslips/.test(c.text));
    assert.equal(payslip.dialect, 'oracle');
    assert.deepEqual(payslip.values, { employeeId: 'E1001', fromDate: '2026-04-01', toDate: '2026-12-04' });
    assert.equal(calls.find((c) => /FROM medical_records/.test(c.text)).dialect, 'postgres');
    assert.match(calls.find((c) => /FROM profile_view/.test(c.text)).text, /@employeeId/);
  });

  await t.test('general questions go to the model; Tamil and typo requests do not', () => {
    const detect = (m) => detectOrgDataRequest(m, cfg, { now: NOW });
    assert.equal(detect('what is a salary slip?'), null);
    assert.equal(detect('explain attendance management systems'), null);
    assert.equal(detect('show salary trends in IT companies'), null);
    assert.equal(detect('tell me a joke'), null);
    assert.deepEqual(detect('en attendance kaattu last month').datasetIds, ['attendance']);
    assert.equal(detect('en attendance kaattu last month').period.from, '2026-11-01');
    assert.deepEqual(detect('show payslip for march 2026').datasetIds, ['payslip']);
    assert.deepEqual(detect('how to check my salary').datasetIds, ['payslip']);
    assert.equal(detect('attendance for emp 1050 last week').targetEmployeeId, '1050');
    assert.equal(detect('attendance of E1002').targetEmployeeId, 'E1002');
    assert.equal(formatValue(new Date(2026, 0, 5)), '2026-01-05');
  });

  await t.test('another employee’s record needs a role that allows it, and every read is audited', async () => {
    clearOrgDataCaches();
    await assert.rejects(fetchDataset({ userId: asha.id, datasetId: 'payslip', targetEmployeeId: 'E1002' }), /only your own/);
    const chat = await answerOrgDataQuestion({ userId: asha.id, message: 'show attendance of E1002', now: NOW });
    assert.match(chat.text, /only your own attendance/);

    const meena = await auth.loginUser('meena', 'Company-pass1');
    const team = await fetchDataset({ userId: meena.id, datasetId: 'attendance', targetEmployeeId: 'E1002' });
    assert.equal(team.scope, 'team');
    assert.equal(team.self, false);
    await assert.rejects(fetchDataset({ userId: meena.id, datasetId: 'attendance', targetEmployeeId: 'E1003' }), /your own and your team/);
    await assert.rejects(fetchDataset({ userId: meena.id, datasetId: 'payslip', targetEmployeeId: 'E1002' }), /only your own/);
    await assert.rejects(fetchDataset({ userId: meena.id, datasetId: 'payslip', targetEmployeeId: "E1' OR 1=1 --" }), /not valid/);
    await assert.rejects(fetchDataset({ userId: admin.id, datasetId: 'payslip' }), /not linked/);

    const audit = db.prepare('SELECT decision, COUNT(*) AS n FROM org_data_audit GROUP BY decision').all();
    const count = Object.fromEntries(audit.map((r) => [r.decision, r.n]));
    assert.ok(count.allowed >= 6, `allowed reads audited (${count.allowed})`);
    assert.ok(count.denied >= 4, `refusals audited (${count.denied})`);
  });

  await t.test('cached records are reused for the same period; medical records are not cached', async () => {
    clearOrgDataCaches();
    calls.length = 0;
    const period = parsePeriod('last month', { now: NOW });
    await fetchDataset({ userId: asha.id, datasetId: 'attendance', period });
    const again = await fetchDataset({ userId: asha.id, datasetId: 'attendance', period });
    assert.equal(again.cached, true);
    assert.equal(calls.filter((c) => /FROM attendance /.test(c.text)).length, 1);
    await fetchDataset({ userId: asha.id, datasetId: 'medical' });
    await fetchDataset({ userId: asha.id, datasetId: 'medical' });
    assert.equal(calls.filter((c) => /FROM medical_records/.test(c.text)).length, 2);
  });

  await t.test('someone who has left loses access at the next re-check and is signed out', async () => {
    const ravi = await auth.loginUser('ravi', 'Company-pass1');
    const { token } = createSession(ravi.id);
    assert.ok(verifySession(token));
    const employee = EMPLOYEES.find((e) => e.emp_code === 'E1002');
    employee.status = 'Resigned';
    employee.role_code = 'EMP';
    t.after(() => {
      employee.status = 'Active';
    });
    // Within the re-check window the last known status stands; after it, the organization is asked again.
    assert.ok(await getOrgViewer(ravi.id));
    await assert.rejects(getOrgViewer(ravi.id, { now: Date.now() + 31 * 60_000 }), /no longer active/);
    assert.equal(verifySession(token), null);
  });
});
