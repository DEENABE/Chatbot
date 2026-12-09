/**
 * @module routes/orchestration
 * @description Diagnostics for the Adaptive Multi-Model Orchestrator (authenticated, read-only, no prompt content
 * stored or returned). Intended for a developer/debug panel; normal chat never needs it.
 *
 *   GET  /api/orchestration/config      effective configuration (flags, limits, model preferences)
 *   GET  /api/orchestration/registry    capability registry over the installed Ollama models
 *   GET  /api/orchestration/models      routing model registry (roles → installed models, loaded status, validation)
 *   POST /api/orchestration/analyze     dry run: analysis + workflow + model routing + plan shape (no model call)
 *   GET  /api/orchestration/telemetry   recent execution records and a per-workflow summary
 */
import { Router } from 'express';
import { requireAuth, requireAdmin } from '../middleware/auth.js';
import {
  describeRegistry,
  explainOrchestration,
  getCapabilityRegistry,
  getOrchestrationConfig,
  orchestrationTelemetry,
} from '../orchestration/index.js';
import { getModelRegistry } from '../orchestration/modelRegistry.js';
import { embeddingIndexStatus } from '../services/vectorService.js';
import { getTaskPolicies, resolveWeights } from '../orchestration/routingPolicy.js';

export const orchestrationRouter = Router();
orchestrationRouter.use(requireAuth);
orchestrationRouter.use((_request, response, next) => {
  response.setHeader('Cache-Control', 'no-store');
  next();
});

const route = (fn) => (request, response, next) => Promise.resolve().then(() => fn(request, response)).catch(next);

orchestrationRouter.get(
  '/config',
  route(async (_request, response) => {
    const cfg = getOrchestrationConfig();
    response.json({
      enabled: cfg.enabled,
      multiModel: cfg.multiModel,
      maxParallelModels: cfg.maxParallelModels,
      maxWorkflowSteps: cfg.maxWorkflowSteps,
      maxRetry: cfg.maxRetry,
      maxVerificationLoops: cfg.maxVerificationLoops,
      thresholds: cfg.thresholds,
      modelBudget: cfg.modelBudget,
      models: cfg.models,
      timeouts: cfg.timeouts,
      analyzer: cfg.analyzer,
      planner: cfg.planner,
      web: { provider: cfg.web.provider, configured: Boolean(cfg.web.url) },
      routing: {
        enabled: cfg.routing.enabled,
        thresholds: cfg.routing.thresholds,
        weights: resolveWeights(cfg.routing.weights),
        classifier: cfg.routing.classifier,
        smartVerification: cfg.routing.smartVerification,
        modelsPerMode: cfg.routing.modelsPerMode,
        roles: Object.fromEntries(Object.entries(cfg.routing.roles).map(([k, r]) => [k, { tags: r.tags, label: r.label, timeoutMs: r.timeoutMs, numCtx: r.numCtx }])),
        embeddings: Object.fromEntries(Object.entries(cfg.routing.embeddings).map(([k, e]) => [k, { tag: e.tag, label: e.label }])),
        taskPolicies: getTaskPolicies(cfg.routing.policyOverrides),
        specialistKeepAlive: cfg.routing.specialistKeepAlive,
        unloadSpecialists: cfg.routing.unloadSpecialists,
        maxLargeConcurrent: cfg.routing.maxLargeConcurrent,
      },
    });
  }),
);

orchestrationRouter.get(
  '/registry',
  route(async (request, response) => {
    const registry = await getCapabilityRegistry({ refresh: request.query.refresh === '1' });
    response.json({ memoryBudgetBytes: registry.memoryBudgetBytes, models: describeRegistry(registry) });
  }),
);

orchestrationRouter.get(
  '/models',
  route(async (request, response) => {
    const [registry, embeddingIndex] = await Promise.all([
      getModelRegistry({ refresh: request.query.refresh === '1' }),
      embeddingIndexStatus(request.userId).catch(() => null),
    ]);
    response.json({ ...registry, embeddingIndex });
  }),
);

orchestrationRouter.post(
  '/analyze',
  route(async (request, response) => {
    const query = typeof request.body?.query === 'string' ? request.body.query.trim() : '';
    if (!query || query.length > 20_000) return response.status(400).json({ error: 'query (1-20000 characters) is required.' });
    const context = {
      hasAttachments: request.body?.hasAttachments === true,
      documentCount: Number.isInteger(request.body?.documentCount) ? Math.max(0, Math.min(request.body.documentCount, 100)) : 0,
      wantsKnowledge: request.body?.wantsKnowledge === true,
    };
    const result = await explainOrchestration(query, context);
    const { registry, ...rest } = result;
    response.json(rest);
  }),
);

orchestrationRouter.get(
  '/telemetry',
  requireAdmin,
  route(async (request, response) => {
    const limit = Math.max(1, Math.min(Number(request.query.limit) || 50, 500));
    response.json({ summary: orchestrationTelemetry.summary(), records: orchestrationTelemetry.recent(limit) });
  }),
);
