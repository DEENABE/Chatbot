import { Router } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { askLimiter } from '../middleware/rateLimiter.js';
import { isValidUuid } from '../lib/validateUuid.js';
import { outputStore, planStore } from '../fileagent/runtime.js';
import { applyPlan, undoPlan, OrganizeError } from '../fileagent/organize.js';
import { auditFromRequest } from '../services/auditService.js';

/** Downloads for generated files and Apply/Undo for folder plans shown in chat. */
export const fileAgentRouter = Router();
fileAgentRouter.use(requireAuth);

const route = (fn) => async (req, res, next) => {
  try {
    if (req.params?.id !== undefined && !isValidUuid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid identifier.' });
    }
    await fn(req, res);
  } catch (error) {
    if (error instanceof OrganizeError) return res.status(error.status).json({ error: error.message });
    next(error);
  }
};

fileAgentRouter.get(
  '/outputs/:id',
  route(async (req, res) => {
    const output = await outputStore.get(req.userId, req.params.id);
    if (!output) return res.status(404).json({ error: 'This file is no longer available. Ask again to regenerate it.' });
    res.setHeader('Content-Type', output.mime || 'application/octet-stream');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${output.name.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '')}"; filename*=UTF-8''${encodeURIComponent(output.name)}`,
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');
    auditFromRequest(req, {
      category: 'export',
      action: 'OUTPUT_DOWNLOADED',
      outcome: 'success',
      targetType: 'output',
      targetId: req.params.id,
      metadata: { name: output.name, mime: output.mime || null },
    });
    res.sendFile(output.path);
  }),
);

const summary = (plan) => ({
  id: plan.id,
  status: plan.status,
  root: plan.root,
  moves: plan.moves.length,
  applied: plan.applied.length,
  failed: plan.failed,
  undo: plan.undo || null,
});

fileAgentRouter.get(
  '/plans/:id',
  route(async (req, res) => res.json(summary(await planStore.load(req.userId, req.params.id)))),
);
fileAgentRouter.post(
  '/plans/:id/apply',
  askLimiter,
  route(async (req, res) => {
    const applied = summary(await applyPlan(planStore, req.userId, req.params.id));
    auditFromRequest(req, {
      category: 'document',
      action: 'FILE_PLAN_APPLIED',
      outcome: 'success',
      targetType: 'file_plan',
      targetId: req.params.id,
      metadata: { moves: applied.moves, applied: applied.applied },
    });
    res.json(applied);
  }),
);
fileAgentRouter.post(
  '/plans/:id/undo',
  askLimiter,
  route(async (req, res) => {
    const undone = summary(await undoPlan(planStore, req.userId, req.params.id));
    auditFromRequest(req, {
      category: 'document',
      action: 'FILE_PLAN_UNDONE',
      outcome: 'success',
      targetType: 'file_plan',
      targetId: req.params.id,
    });
    res.json(undone);
  }),
);
