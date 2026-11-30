import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { requireAuth, requireAdmin } from '../middleware/auth.js';
import { config } from '../config.js';
import {
  auditFromRequest,
  exportAuditLogsCsv,
  getAuditStats,
  pruneAuditLogs,
  queryAuditLogs,
  verifyAuditChain,
} from '../services/auditService.js';

/**
 * Global Enterprise Compliance Audit Trail API (`/api/audit`, Admin-only).
 *
 *   GET  /api/audit         Paginated & filterable audit log entries + summary stats
 *   GET  /api/audit/verify  Verify SHA-256 tamper-evident hash chain across all entries
 *   GET  /api/audit/export  Download compliance report (?format=csv|json)
 *   POST /api/audit/prune   Enforce retention policy (delete logs older than N days, min 7)
 */
export const auditRouter = Router();

auditRouter.use(
  rateLimit({
    windowMs: 60 * 1000,
    max: 60,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many audit log requests.' },
  }),
);
auditRouter.use(requireAuth, requireAdmin);

function extractFilters(query = {}) {
  return {
    category: query.category || undefined,
    action: query.action || undefined,
    outcome: query.outcome || undefined,
    actorUserId: query.actorUserId || undefined,
    targetType: query.targetType || undefined,
    from: query.from || undefined,
    to: query.to || undefined,
    search: query.search || undefined,
    limit: query.limit !== undefined ? Number(query.limit) : 50,
    offset: query.offset !== undefined ? Number(query.offset) : 0,
  };
}

auditRouter.get('/', (request, response) => {
  const filters = extractFilters(request.query);
  const page = queryAuditLogs(filters);
  const stats = getAuditStats();
  response.json({
    ...page,
    stats,
    retentionDays: config.audit.retentionDays,
  });
});

auditRouter.get('/verify', (_request, response) => {
  const result = verifyAuditChain();
  response.json(result);
});

auditRouter.get('/export', (request, response) => {
  const format = String(request.query.format || 'csv').trim().toLowerCase() === 'json' ? 'json' : 'csv';
  const filters = extractFilters({ ...request.query, limit: request.query.limit || 5000, offset: 0 });
  const stamp = new Date().toISOString().slice(0, 10);

  if (format === 'json') {
    const page = queryAuditLogs({ ...filters, limit: Math.min(500, filters.limit) });
    const verification = verifyAuditChain();
    auditFromRequest(request, {
      category: 'audit',
      action: 'AUDIT_LOG_EXPORTED',
      outcome: 'success',
      targetType: 'audit_logs',
      metadata: { format: 'json', exportedRows: page.entries.length },
    });
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    response.setHeader('Content-Disposition', `attachment; filename="chanakya-audit-${stamp}.json"`);
    return response.send(
      JSON.stringify(
        {
          exportedAt: new Date().toISOString(),
          integrity: verification,
          totalMatched: page.total,
          entries: page.entries,
        },
        null,
        2,
      ),
    );
  }

  const { csv, count } = exportAuditLogsCsv(filters);
  auditFromRequest(request, {
    category: 'audit',
    action: 'AUDIT_LOG_EXPORTED',
    outcome: 'success',
    targetType: 'audit_logs',
    metadata: { format: 'csv', exportedRows: count },
  });
  response.setHeader('Content-Type', 'text/csv; charset=utf-8');
  response.setHeader('Content-Disposition', `attachment; filename="chanakya-audit-${stamp}.csv"`);
  return response.send(csv);
});

auditRouter.post('/prune', (request, response) => {
  const days = Number(request.body?.retentionDays ?? config.audit.retentionDays);
  if (!Number.isInteger(days) || days < 7 || days > 3650) {
    return response
      .status(400)
      .json({ error: 'retentionDays must be a whole number between 7 and 3650.' });
  }
  const result = pruneAuditLogs(days, {
    userId: request.userId,
    ipAddress: request.ip,
    requestId: request.id,
  });
  response.json(result);
});
