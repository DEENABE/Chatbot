/**
 * Additive migration for the global compliance audit trail (`audit_logs`).
 * Every row links cryptographically to the previous row via `prev_hash` -> `entry_hash`
 * so tampering or silent deletion can be detected offline via `/api/audit/verify`.
 */
export function migrateAudit(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT NOT NULL UNIQUE,
      timestamp TEXT NOT NULL,
      category TEXT NOT NULL,
      action TEXT NOT NULL,
      outcome TEXT NOT NULL DEFAULT 'success',
      actor_user_id TEXT,
      actor_username TEXT,
      actor_role TEXT,
      target_type TEXT,
      target_id TEXT,
      ip_address TEXT,
      user_agent TEXT,
      request_id TEXT,
      metadata TEXT NOT NULL DEFAULT '{}',
      prev_hash TEXT NOT NULL,
      entry_hash TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_audit_logs_timestamp ON audit_logs(timestamp DESC);
    CREATE INDEX IF NOT EXISTS idx_audit_logs_category_action ON audit_logs(category, action);
    CREATE INDEX IF NOT EXISTS idx_audit_logs_actor ON audit_logs(actor_user_id, timestamp DESC);
    CREATE INDEX IF NOT EXISTS idx_audit_logs_outcome ON audit_logs(outcome, timestamp DESC);
  `);
}
