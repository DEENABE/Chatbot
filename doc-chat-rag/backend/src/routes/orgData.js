import { Router } from 'express';
import { requireAdmin, requireAuth } from '../middleware/auth.js';
import { getOrgDataConfig, getOrgDataConfigError } from '../orgdata/config.js';
import { pingConnection } from '../orgdata/drivers.js';
import { OrgDataError } from '../orgdata/errors.js';
import { parsePeriod } from '../orgdata/dateRange.js';
import { datasetsFor, fetchDataset, getOrgViewer } from '../orgdata/service.js';

/**
 *   GET  /api/org-data/status            who the signed-in person is to the organization and which records they may open
 *   GET  /api/org-data/datasets/:id      one record type; ?from=YYYY-MM-DD&to=YYYY-MM-DD&employeeId=
 *   POST /api/org-data/test-connections  (admin) opens every configured database and times a trivial query
 */
export const orgDataRouter = Router();

orgDataRouter.use(requireAuth, (_request, response, next) => {
  response.setHeader('Cache-Control', 'no-store'); // personal records are never kept by a browser cache
  next();
});

const route = (handler) => async (request, response, next) => {
  try {
    await handler(request, response);
  } catch (error) {
    if (error instanceof OrgDataError)
      return response.status(error.status).json({ error: error.message, code: error.code });
    next(error);
  }
};

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

orgDataRouter.get(
  '/status',
  route(async (request, response) => {
    const cfg = getOrgDataConfig();
    if (!cfg) return response.json({ enabled: false, configError: getOrgDataConfigError() ? 'invalid' : null });
    const viewer = await getOrgViewer(request.userId);
    response.json({
      enabled: true,
      linked: !!viewer,
      employee: viewer
        ? {
            employeeId: viewer.employeeId,
            name: viewer.name,
            department: viewer.department,
            designation: viewer.designation,
            role: viewer.appRole,
          }
        : null,
      datasets: viewer ? datasetsFor(viewer) : [],
    });
  }),
);

orgDataRouter.get(
  '/datasets/:id',
  route(async (request, response) => {
    const { from, to, employeeId } = request.query;
    for (const [name, value] of [['from', from], ['to', to]])
      if (value !== undefined && (typeof value !== 'string' || !ISO_DATE.test(value)))
        throw new OrgDataError(`"${name}" must be a date like 2026-04-01.`, { status: 400 });
    if (employeeId !== undefined && typeof employeeId !== 'string')
      throw new OrgDataError('"employeeId" must be text.', { status: 400 });
    const period = from || to ? parsePeriod(`${from || '1900-01-01'} to ${to || 'today'}`) : null;
    response.json(
      await fetchDataset({
        userId: request.userId,
        datasetId: String(request.params.id),
        targetEmployeeId: employeeId || null,
        period,
      }),
    );
  }),
);

orgDataRouter.post(
  '/test-connections',
  requireAdmin,
  route(async (_request, response) => {
    const cfg = getOrgDataConfig();
    if (!cfg)
      return response.json({ enabled: false, error: getOrgDataConfigError(), connections: [] });
    const connections = await Promise.all(
      Object.values(cfg.connections).map(async (connection) => {
        try {
          return { name: connection.name, type: connection.dialect, ok: true, ms: await pingConnection(connection) };
        } catch (error) {
          return { name: connection.name, type: connection.dialect, ok: false, error: error.message };
        }
      }),
    );
    response.json({ enabled: true, connections });
  }),
);
