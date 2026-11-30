/**
 * @module routes/routing
 * Hybrid intent router API (mounted at /api/routing). Labels only: nothing here executes a request.
 *
 *   GET  /status                 router mode, active model version + metrics, thresholds, fallback settings
 *   GET  /intents                the intent registry (enabled intents, sub-intents, target agents)
 *   POST /route                  { message, fallback? } -> routing decision (preview / diagnostics)
 *   POST /feedback               { feedbackId, intent }  the user confirms or corrects a routed message of theirs
 *   GET  /recent?limit=50        the user's recent routing decisions
 *   Admin only:
 *   GET  /stats                  totals by source, verified feedback count
 *   GET  /models                 model versions (bundled + retrained on this PC)
 *   POST /models/retrain         { tolerance? } -> 202 { job }   background, gated promotion
 *   GET  /models/jobs/:id        retrain job status
 *   POST /models/activate        { version }
 *   POST /models/rollback        { version? }  (default: previously active version)
 */
import { Router } from 'express';
import { requireAuth, requireAdmin } from '../middleware/auth.js';
import { hybridRouter, resetHybridRouter } from '../router/services/hybridRouter.js';
import { intentRegistry } from '../router/intent/intentRegistry.js';
import { MAX_QUERY_LENGTH } from '../router/intent/intentSchema.js';
import { recordFeedback, recentRoutings, routingStats } from '../router/services/routingLog.js';
import { routerConfig, effectiveThresholds } from '../router/config.js';
import {
  activeClassifier,
  listModelVersions,
  rollbackModel,
  setActiveVersion,
  userModelsDir,
} from '../router/ml/modelStore.js';
import { startRetrain, retrainStatus } from '../router/ml/retrain.js';
import { resolveGeneralModel } from '../services/modelRouter.js';

export const routingRouter = Router();

routingRouter.get('/status', requireAuth, (request, response) => {
  const registry = intentRegistry();
  const state = activeClassifier({ enabledIntents: new Set(registry.ids()) });
  const config = routerConfig();
  response.setHeader('Cache-Control', 'no-store');
  response.json({
    mode: config.mode,
    classifier: state.classifier
      ? {
          version: state.version,
          createdAt: state.classifier.createdAt,
          metrics: state.classifier.metrics,
        }
      : { version: null, error: state.error },
    thresholds: effectiveThresholds(state.classifier?.thresholds),
    fallback: {
      enabled: config.qwen.enabled,
      timeoutMs: config.qwen.timeoutMs,
      retries: config.qwen.retries,
      minConfidence: config.qwen.minConfidence,
    },
    logging: config.log,
    intents: registry.ids(),
  });
});

routingRouter.get('/intents', requireAuth, (request, response) => {
  response.json({
    intents: intentRegistry()
      .all()
      .map(({ id, description, subIntents, targetAgent, priority, enabled, requiresComputer }) => ({
        id,
        description,
        subIntents,
        targetAgent,
        priority,
        enabled,
        requiresComputer,
      })),
  });
});

routingRouter.post('/route', requireAuth, async (request, response) => {
  const { message, fallback = false } = request.body || {};
  if (typeof message !== 'string' || !message.trim())
    return response.status(400).json({ error: 'message must be a non-empty string' });
  if (message.length > MAX_QUERY_LENGTH)
    return response
      .status(400)
      .json({ error: `message must be ${MAX_QUERY_LENGTH} characters or fewer` });
  try {
    const result = await hybridRouter().route(message, {
      allowFallback: fallback === true,
      resolveModel: () => resolveGeneralModel({ userId: request.userId }),
    });
    response.json(result);
  } catch (error) {
    response.status(500).json({ error: error.message });
  }
});

routingRouter.post('/feedback', requireAuth, (request, response) => {
  const { feedbackId, intent } = request.body || {};
  const outcome = recordFeedback({
    id: feedbackId,
    userId: request.userId,
    intent: String(intent || '').toUpperCase(),
    knownIntents: new Set(intentRegistry().ids()),
  });
  if (!outcome.ok)
    return response
      .status(outcome.error === 'routing decision not found' ? 404 : 400)
      .json({ error: outcome.error });
  response.json({ ok: true });
});

routingRouter.get('/recent', requireAuth, (request, response) => {
  const limit = Number.parseInt(request.query.limit, 10) || 50;
  response.setHeader('Cache-Control', 'no-store');
  response.json({ routings: recentRoutings(request.userId, limit) });
});

routingRouter.get('/stats', requireAuth, requireAdmin, (request, response) => {
  response.json(routingStats());
});

routingRouter.get('/models', requireAuth, requireAdmin, (request, response) => {
  response.json({ versions: listModelVersions(), userModelsDir: userModelsDir() });
});

routingRouter.post('/models/retrain', requireAuth, requireAdmin, (request, response) => {
  const tolerance = Number(request.body?.tolerance ?? 0.01);
  if (!Number.isFinite(tolerance) || tolerance < 0 || tolerance > 0.1)
    return response.status(400).json({ error: 'tolerance must be between 0 and 0.1' });
  try {
    response.status(202).json({ job: startRetrain({ tolerance, requestedBy: request.userId }) });
  } catch (error) {
    response
      .status(error.status || 500)
      .json({ error: error.message, ...(error.jobId ? { jobId: error.jobId } : {}) });
  }
});

routingRouter.get('/models/jobs/:id', requireAuth, requireAdmin, (request, response) => {
  const job = retrainStatus(request.params.id);
  if (!job) return response.status(404).json({ error: 'job not found' });
  response.json({ job });
});

routingRouter.post('/models/activate', requireAuth, requireAdmin, (request, response) => {
  try {
    const outcome = setActiveVersion(String(request.body?.version || ''), userModelsDir());
    resetHybridRouter();
    response.json(outcome);
  } catch (error) {
    response.status(400).json({ error: error.message });
  }
});

routingRouter.post('/models/rollback', requireAuth, requireAdmin, (request, response) => {
  try {
    const outcome = rollbackModel(request.body?.version ? String(request.body.version) : undefined);
    resetHybridRouter();
    response.json(outcome);
  } catch (error) {
    response.status(400).json({ error: error.message });
  }
});
