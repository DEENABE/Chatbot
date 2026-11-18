import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { requireAuth } from '../middleware/auth.js';
import { listUserTasks } from '../services/taskMonitor.js';
import { listIngestionJobs } from '../services/ingestionQueue.js';
import { jobs as docintelJobs } from '../docintel/runtime.js';
import { defaultBlackboardStore } from '../orchestrator/ufo2/SessionBlackboard.js';

/**
 * GET /api/tasks — the signed-in user's background work (uploads, document jobs, agent tasks)
 * for the Workspace → Tasks monitor. Polled every few seconds, so it has its own limiter
 * and never touches the model.
 */
export function createTasksRouter({
  listUploads = listIngestionJobs,
  listDocumentJobs = (userId) => docintelJobs.list(userId),
  store = defaultBlackboardStore(),
  now = () => Date.now(),
} = {}) {
  const router = Router();
  router.use(
    rateLimit({
      windowMs: 60 * 1000,
      max: 120,
      standardHeaders: true,
      legacyHeaders: false,
      message: { error: 'Too many task list requests.' },
    }),
  );
  router.use(requireAuth);
  router.get('/', (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.json(
      listUserTasks(request.userId, {
        listUploads,
        listDocumentJobs,
        listBoards: (userId) => store.listForOwner(String(userId), { limit: 20 }),
        now: now(),
      }),
    );
  });
  return router;
}

export const tasksRouter = createTasksRouter();
