import { Router } from 'express';
import { requireAuth, requireAdmin } from '../middleware/auth.js';
import {
  getCachedHardwareProfile,
  observeResidency,
  readLiveGpuMetrics,
} from '../services/gpuProfile.js';
import { listLoadedModels } from '../services/ollamaService.js';
import { createStatsReader } from '../services/statsMetrics.js';
import { llmPerformanceMonitor } from '../optimization/LLMPerformanceMonitor.js';
import { responseCache } from '../optimization/ResponseCache.js';
import { getOptimizationConfig } from '../optimization/config.js';

export const statsRouter = Router();
statsRouter.use(requireAuth);

// Startup/explicit hardware inspection performs bounded discovery. Polling reads cached adapters + live NVIDIA metrics when present.
const readStats = createStatsReader({
  hardware: getCachedHardwareProfile,
  gpuSensor: readLiveGpuMetrics,
});
let placementRefresh;
let placementCheckedAt = 0;
statsRouter.get('/', async (_request, response, next) => {
  try {
    if (!placementRefresh && Date.now() - placementCheckedAt > 5000) {
      placementCheckedAt = Date.now();
      placementRefresh = listLoadedModels()
        .then(observeResidency)
        .finally(() => {
          placementRefresh = null;
        });
    }
    response.json(await readStats());
  } catch (error) {
    next(error);
  }
});

// Internal LLM performance telemetry dashboard endpoint (Admin only — contains cross-user aggregates).
statsRouter.get('/llm', requireAdmin, (_request, response) => {
  response.setHeader('Cache-Control', 'no-store');
  response.json({
    performance: llmPerformanceMonitor.summary(),
    cache: responseCache.stats(),
    optimization: {
      enabled: getOptimizationConfig().enabled,
      features: getOptimizationConfig().features,
    },
  });
});

statsRouter.get('/llm/recent', requireAdmin, (request, response) => {
  const limit = Number.parseInt(request.query.limit, 10) || 50;
  response.setHeader('Cache-Control', 'no-store');
  response.json({
    records: llmPerformanceMonitor.recent(limit),
  });
});
