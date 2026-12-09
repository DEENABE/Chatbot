/**
 * Organization sign-in (orgdata/): links a chatbot account to its employee record and keeps an
 * audit trail of every organization record read. Additive only: existing local accounts keep
 * working unchanged with authSource 'local'.
 */
export function migrateOrgData(db) {
  const columns = new Set(db.prepare('PRAGMA table_info(users)').all().map((c) => c.name));
  const add = (name, ddl) => {
    if (!columns.has(name)) db.exec(`ALTER TABLE users ADD COLUMN ${ddl}`);
  };
  add('authSource', "authSource TEXT NOT NULL DEFAULT 'local'");
  add('employeeId', 'employeeId TEXT');
  add('orgRole', 'orgRole TEXT');
  add('designation', 'designation TEXT');
  add('orgSyncedAt', 'orgSyncedAt TEXT');
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_employee_id ON users(employeeId) WHERE employeeId IS NOT NULL;

    -- No foreign key to users: the trail of who read which record outlives a deleted chatbot account.
    CREATE TABLE IF NOT EXISTS org_data_audit (
      id TEXT PRIMARY KEY,
      userId TEXT,
      employeeId TEXT,
      targetEmployeeId TEXT,
      dataset TEXT NOT NULL,
      decision TEXT NOT NULL,
      scope TEXT,
      rowCount INTEGER,
      reason TEXT,
      periodFrom TEXT,
      periodTo TEXT,
      createdAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_org_data_audit_user ON org_data_audit(userId, createdAt);
    CREATE INDEX IF NOT EXISTS idx_org_data_audit_target ON org_data_audit(targetEmployeeId, createdAt);
  `);
}
