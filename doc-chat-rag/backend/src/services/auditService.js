import crypto from 'node:crypto';
import { db as defaultDb } from './db.js';
import { canonicalizeJson } from './licenseService.js';

/**
 * Global Enterprise Compliance Audit Log (`audit_logs` in SQLite).
 *
 * Security & privacy design:
 *   - Records WHO did WHAT, WHEN, FROM WHERE, and OUTCOME across auth, documents,
 *     exports, backups, licensing, admin actions, and system lifecycle.
 *   - NEVER stores passwords, session tokens, private keys, raw document contents,
 *     or user prompt bodies (`sanitizeMetadata` strips sensitive keys automatically).
 *   - Tamper-evident SHA-256 hash chain (`prev_hash` -> `entry_hash`) inside a
 *     synchronous SQLite transaction so auditors can cryptographically verify
 *     that logs were not modified or silently deleted.
 */

export const GENESIS_HASH = 'GENESIS';
export const AUDIT_CATEGORIES = Object.freeze([
  'auth',
  'document',
  'backup',
  'license',
  'admin',
  'export',
  'audit',
  'system',
  'translate',
]);
export const AUDIT_OUTCOMES = Object.freeze(['success', 'failure', 'denied']);

const SENSITIVE_KEY_PATTERN =
  /pass(word|phrase)?|secret|token|authorization|cookie|privatekey|apikey|prompt|rawcontent|filecontent|bytes|buffer/i;
const MAX_STRING_LEN = 300;
const MAX_METADATA_KEYS = 30;

export function sanitizeMetadata(input, depth = 0) {
  if (input === null || input === undefined) return {};
  if (typeof input !== 'object' || Array.isArray(input)) {
    return { value: sanitizeValue(input, depth + 1) };
  }
  const out = {};
  const entries = Object.entries(input).slice(0, MAX_METADATA_KEYS);
  for (const [key, value] of entries) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      out[key] = '[REDACTED]';
      continue;
    }
    if (value === undefined) continue;
    out[key] = sanitizeValue(value, depth + 1);
  }
  return out;
}

function sanitizeValue(value, depth) {
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') {
    return value.length > MAX_STRING_LEN ? `${value.slice(0, MAX_STRING_LEN)}...` : value;
  }
  if (depth >= 3) return '[TRUNCATED]';
  if (Array.isArray(value)) {
    return value.slice(0, 25).map((item) => sanitizeValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    return sanitizeMetadata(value, depth + 1);
  }
  return String(value).slice(0, MAX_STRING_LEN);
}

function cleanText(value, maxLen = 200) {
  if (value === null || value === undefined) return null;
  const s = String(value).replace(/[\r\n\0]+/g, ' ').trim();
  return s ? s.slice(0, maxLen) : null;
}

export function computeAuditHash(prevHash, record) {
  const canonical = canonicalizeJson({
    prev_hash: prevHash,
    event_id: record.event_id,
    timestamp: record.timestamp,
    category: record.category,
    action: record.action,
    outcome: record.outcome,
    actor_user_id: record.actor_user_id ?? null,
    actor_username: record.actor_username ?? null,
    actor_role: record.actor_role ?? null,
    target_type: record.target_type ?? null,
    target_id: record.target_id ?? null,
    ip_address: record.ip_address ?? null,
    request_id: record.request_id ?? null,
    metadata: record.metadata,
  });
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function lookupActor(database, userId) {
  if (!userId) return { username: null, role: null };
  try {
    const row = database.prepare('SELECT username, role FROM users WHERE id = ?').get(userId);
    return row ? { username: row.username || null, role: row.role || null } : { username: null, role: null };
  } catch {
    return { username: null, role: null };
  }
}

/**
 * Appends a tamper-evident audit entry into SQLite.
 * Never throws into caller control flow unless `throwOnError: true` is passed.
 */
export function recordAuditEvent(event = {}, database = defaultDb, { throwOnError = false } = {}) {
  try {
    const category = cleanText(event.category || 'system', 40)?.toLowerCase() || 'system';
    const action = cleanText(event.action || 'UNKNOWN_EVENT', 80)?.toUpperCase() || 'UNKNOWN_EVENT';
    const rawOutcome = String(event.outcome || 'success').trim().toLowerCase();
    const outcome = AUDIT_OUTCOMES.includes(rawOutcome) ? rawOutcome : 'success';

    const actorUserId = cleanText(event.actorUserId, 80);
    let actorUsername = cleanText(event.actorUsername, 80);
    let actorRole = cleanText(event.actorRole, 40);
    if (actorUserId && (!actorUsername || !actorRole)) {
      const looked = lookupActor(database, actorUserId);
      if (!actorUsername) actorUsername = looked.username;
      if (!actorRole) actorRole = looked.role;
    }

    const sanitizedMeta = sanitizeMetadata(event.metadata || {});
    const record = {
      event_id: crypto.randomUUID(),
      timestamp: event.timestamp ? new Date(event.timestamp).toISOString() : new Date().toISOString(),
      category,
      action,
      outcome,
      actor_user_id: actorUserId,
      actor_username: actorUsername,
      actor_role: actorRole,
      target_type: cleanText(event.targetType, 60),
      target_id: cleanText(event.targetId, 120),
      ip_address: cleanText(event.ipAddress, 80),
      user_agent: cleanText(event.userAgent, 200),
      request_id: cleanText(event.requestId, 80),
      metadata: JSON.stringify(sanitizedMeta),
    };

    const insertTx = database.transaction((rec) => {
      const latest = database
        .prepare('SELECT entry_hash FROM audit_logs ORDER BY id DESC LIMIT 1')
        .get();
      const prevHash = latest?.entry_hash || GENESIS_HASH;
      const entryHash = computeAuditHash(prevHash, rec);
      const info = database
        .prepare(
          `INSERT INTO audit_logs (
            event_id, timestamp, category, action, outcome,
            actor_user_id, actor_username, actor_role,
            target_type, target_id, ip_address, user_agent, request_id,
            metadata, prev_hash, entry_hash
          ) VALUES (
            @event_id, @timestamp, @category, @action, @outcome,
            @actor_user_id, @actor_username, @actor_role,
            @target_type, @target_id, @ip_address, @user_agent, @request_id,
            @metadata, @prev_hash, @entry_hash
          )`,
        )
        .run({ ...rec, prev_hash: prevHash, entry_hash: entryHash });
      return {
        id: Number(info.lastInsertRowid),
        ...rec,
        metadata: sanitizedMeta,
        prev_hash: prevHash,
        entry_hash: entryHash,
      };
    });

    return insertTx(record);
  } catch (error) {
    console.error('[audit] Failed to persist audit event:', error.message);
    if (throwOnError) throw error;
    return null;
  }
}

/** Convenience helper extracting IP, User-Agent, Request-ID, and actor from an Express request. */
export function auditFromRequest(request, details = {}, database = defaultDb) {
  return recordAuditEvent(
    {
      ...details,
      actorUserId: details.actorUserId ?? request?.userId ?? null,
      ipAddress: details.ipAddress ?? request?.ip ?? request?.socket?.remoteAddress ?? null,
      userAgent: details.userAgent ?? request?.get?.('user-agent') ?? request?.headers?.['user-agent'] ?? null,
      requestId: details.requestId ?? request?.id ?? null,
    },
    database,
  );
}

function buildWhereClause(filters = {}) {
  const clauses = [];
  const params = {};

  if (filters.category) {
    clauses.push('category = @category');
    params.category = String(filters.category).trim().toLowerCase();
  }
  if (filters.action) {
    clauses.push('action = @action');
    params.action = String(filters.action).trim().toUpperCase();
  }
  if (filters.outcome) {
    clauses.push('outcome = @outcome');
    params.outcome = String(filters.outcome).trim().toLowerCase();
  }
  if (filters.actorUserId) {
    clauses.push('actor_user_id = @actorUserId');
    params.actorUserId = String(filters.actorUserId).trim();
  }
  if (filters.targetType) {
    clauses.push('target_type = @targetType');
    params.targetType = String(filters.targetType).trim();
  }
  if (filters.from) {
    const d = new Date(filters.from);
    if (Number.isFinite(d.getTime())) {
      clauses.push('timestamp >= @from');
      params.from = d.toISOString();
    }
  }
  if (filters.to) {
    const d = new Date(filters.to);
    if (Number.isFinite(d.getTime())) {
      clauses.push('timestamp <= @to');
      params.to = d.toISOString();
    }
  }
  if (filters.search && String(filters.search).trim()) {
    clauses.push(
      '(action LIKE @search OR actor_username LIKE @search OR target_id LIKE @search OR ip_address LIKE @search OR metadata LIKE @search)',
    );
    params.search = `%${String(filters.search).trim().slice(0, 120)}%`;
  }

  return {
    whereSql: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '',
    params,
  };
}

function mapRow(row) {
  let metadata = {};
  try {
    metadata = JSON.parse(row.metadata || '{}');
  } catch {
    metadata = {};
  }
  return {
    id: row.id,
    eventId: row.event_id,
    timestamp: row.timestamp,
    category: row.category,
    action: row.action,
    outcome: row.outcome,
    actorUserId: row.actor_user_id,
    actorUsername: row.actor_username,
    actorRole: row.actor_role,
    targetType: row.target_type,
    targetId: row.target_id,
    ipAddress: row.ip_address,
    userAgent: row.user_agent,
    requestId: row.request_id,
    metadata,
    prevHash: row.prev_hash,
    entryHash: row.entry_hash,
  };
}

/** Paginated, filterable query for the Admin Audit UI and compliance exports. */
export function queryAuditLogs(filters = {}, database = defaultDb) {
  const limit = Math.min(500, Math.max(1, Number(filters.limit || 50) || 50));
  const offset = Math.max(0, Number(filters.offset || 0) || 0);
  const { whereSql, params } = buildWhereClause(filters);

  const total = Number(
    database.prepare(`SELECT COUNT(*) AS count FROM audit_logs ${whereSql}`).get(params)?.count || 0,
  );
  const rows = database
    .prepare(
      `SELECT * FROM audit_logs ${whereSql} ORDER BY id DESC LIMIT @limit OFFSET @offset`,
    )
    .all({ ...params, limit, offset });

  return {
    entries: rows.map(mapRow),
    total,
    limit,
    offset,
  };
}

/** High-level compliance summary counters for the Audit Dashboard. */
export function getAuditStats(database = defaultDb) {
  const total = Number(database.prepare('SELECT COUNT(*) AS count FROM audit_logs').get()?.count || 0);
  const byCategory = {};
  for (const row of database
    .prepare('SELECT category, COUNT(*) AS count FROM audit_logs GROUP BY category')
    .all()) {
    byCategory[row.category] = Number(row.count);
  }
  const byOutcome = {};
  for (const row of database
    .prepare('SELECT outcome, COUNT(*) AS count FROM audit_logs GROUP BY outcome')
    .all()) {
    byOutcome[row.outcome] = Number(row.count);
  }
  const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const failedLogins24h = Number(
    database
      .prepare(
        "SELECT COUNT(*) AS count FROM audit_logs WHERE category = 'auth' AND action = 'LOGIN_FAILED' AND timestamp >= ?",
      )
      .get(since24h)?.count || 0,
  );
  const denied24h = Number(
    database
      .prepare("SELECT COUNT(*) AS count FROM audit_logs WHERE outcome = 'denied' AND timestamp >= ?")
      .get(since24h)?.count || 0,
  );
  const latest = database
    .prepare('SELECT timestamp FROM audit_logs ORDER BY id DESC LIMIT 1')
    .get();

  return {
    total,
    byCategory,
    byOutcome,
    failedLogins24h,
    denied24h,
    lastEventAt: latest?.timestamp || null,
  };
}

/**
 * Cryptographically verifies the SHA-256 hash chain across audit log rows.
 * Detects modified fields, forged hashes, or mid-chain deleted rows.
 */
export function verifyAuditChain(database = defaultDb) {
  const rows = database.prepare('SELECT * FROM audit_logs ORDER BY id ASC').all();
  if (rows.length === 0) {
    return {
      valid: true,
      checked: 0,
      partialHistory: false,
      brokenAtId: null,
      reason: 'Audit log is empty.',
    };
  }

  const partialHistory = rows[0].id > 1 && rows[0].prev_hash !== GENESIS_HASH;
  if (partialHistory) {
    const hasRecordedPrune = rows.some(
      (r) => r.category === 'audit' && r.action === 'AUDIT_LOG_PRUNED',
    );
    if (!hasRecordedPrune) {
      return {
        valid: false,
        checked: 1,
        partialHistory: true,
        brokenAtId: rows[0].id,
        reason: `Leading audit entries before row #${rows[0].id} are missing without a recorded prune event (possible log truncation).`,
      };
    }
  }
  let expectedPrevHash = partialHistory ? rows[0].prev_hash : GENESIS_HASH;

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (row.prev_hash !== expectedPrevHash) {
      return {
        valid: false,
        checked: i + 1,
        partialHistory,
        brokenAtId: row.id,
        reason: `Chain link broken at audit row #${row.id} (possible deletion or tampering).`,
      };
    }
    const recomputed = computeAuditHash(row.prev_hash, row);
    if (recomputed !== row.entry_hash) {
      return {
        valid: false,
        checked: i + 1,
        partialHistory,
        brokenAtId: row.id,
        reason: `Hash mismatch at audit row #${row.id} (record contents were modified).`,
      };
    }
    expectedPrevHash = row.entry_hash;
  }

  return {
    valid: true,
    checked: rows.length,
    partialHistory,
    brokenAtId: null,
    reason: partialHistory
      ? `Verified ${rows.length} surviving audit entries (older entries were previously pruned).`
      : `All ${rows.length} audit entries verified with intact SHA-256 hash chain.`,
  };
}

/** RFC 4180 CSV cell escaping with spreadsheet formula-injection neutralization. */
function csvCell(value) {
  let str = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/** Generates a compliance-ready CSV export (up to 10,000 matching entries). */
export function exportAuditLogsCsv(filters = {}, database = defaultDb) {
  const { whereSql, params } = buildWhereClause(filters);
  const maxRows = Math.min(10_000, Math.max(1, Number(filters.limit || 5000) || 5000));
  const rows = database
    .prepare(`SELECT * FROM audit_logs ${whereSql} ORDER BY id DESC LIMIT @maxRows`)
    .all({ ...params, maxRows });

  const headers = [
    'id',
    'event_id',
    'timestamp',
    'category',
    'action',
    'outcome',
    'actor_user_id',
    'actor_username',
    'actor_role',
    'target_type',
    'target_id',
    'ip_address',
    'request_id',
    'metadata',
    'entry_hash',
  ];
  const lines = [headers.join(',')];
  for (const row of rows) {
    lines.push(headers.map((col) => csvCell(row[col])).join(','));
  }
  return {
    csv: `${lines.join('\r\n')}\r\n`,
    count: rows.length,
  };
}

/** Deletes audit entries older than `retentionDays` and logs a meta-event. */
export function pruneAuditLogs(retentionDays, actor = {}, database = defaultDb) {
  const days = Math.max(7, Math.min(3650, Number(retentionDays) || 365));
  const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  const info = database.prepare('DELETE FROM audit_logs WHERE timestamp < ?').run(cutoff);
  const deleted = Number(info.changes || 0);
  recordAuditEvent(
    {
      category: 'audit',
      action: 'AUDIT_LOG_PRUNED',
      outcome: 'success',
      actorUserId: actor.userId || null,
      ipAddress: actor.ipAddress || null,
      requestId: actor.requestId || null,
      targetType: 'audit_logs',
      metadata: { retentionDays: days, cutoff, deletedRows: deleted },
    },
    database,
  );
  return { deleted, cutoff, retentionDays: days };
}
