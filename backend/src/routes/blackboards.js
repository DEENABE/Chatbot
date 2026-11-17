import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { requireAuth } from '../middleware/auth.js';
import {
  attachSessionBlackboard,
  defaultBlackboardStore,
} from '../orchestrator/ufo2/SessionBlackboard.js';
import {
  stateFromDigest,
  sanitizeRelayEvents,
  validSessionId,
} from '../orchestrator/ufo2/ChatBlackboard.js';

/**
 * Task blackboards (docs/UFO2_INTEGRATION/08_BLACKBOARD_AND_FSM.md).
 *  GET  /api/blackboards/:sessionId          read your own board (orchestrator or chat)
 *  POST /api/blackboards/:sessionId/events   chat-mode relay (renderer → backend), metadata only
 *
 * Own limiter: the relay sends a few small requests per chat tool step, and must not consume the
 * shared 20/min askLimiter that protects the local model.
 */
export function createBlackboardRouter({ store = defaultBlackboardStore() } = {}) {
  const router = Router();
  router.use(
    rateLimit({
      windowMs: 60 * 1000,
      max: 240,
      standardHeaders: true,
      legacyHeaders: false,
      message: { error: 'Too many blackboard updates.' },
    }),
  );
  router.use(requireAuth);
  router.use((_request, response, next) => {
    response.setHeader('Cache-Control', 'no-store');
    next();
  });
  const notFound = (response) => response.status(404).json({ error: 'Blackboard not found.' });

  router.get('/:sessionId', (request, response) => {
    if (!validSessionId(request.params.sessionId)) return notFound(response);
    try {
      return response.json({ blackboard: store.load(request.params.sessionId, request.userId) });
    } catch (error) {
      if (error.status === 404) return notFound(response);
      return response.status(500).json({ error: 'Blackboard could not be read.' });
    }
  });

  router.post('/:sessionId/events', (request, response) => {
    const sessionId = request.params.sessionId;
    let state;
    let events;
    try {
      state = stateFromDigest(request.body?.state, { ownerId: String(request.userId), sessionId });
      events = sanitizeRelayEvents(request.body?.events ?? []);
    } catch (error) {
      return response.status(400).json({ error: error.message });
    }
    // Same 404 as a missing board, so session ids of other users cannot be probed or overwritten.
    const existing = store.ownerOf(sessionId);
    if (existing !== null && existing !== state.ownerId) return notFound(response);
    let failure = null;
    const board = attachSessionBlackboard({
      store,
      getState: () => state,
      task: state.task,
      resume: true,
      source: 'chat',
      log: (_type, payload) => (failure = payload),
    });
    // A relay resends a batch after a lost reply (backend restart): apply each event at most once.
    board.observe({ type: 'state_transition' });
    const applied = board.board?.relaySeq ?? 0;
    const fresh = events.filter((e) => e.seq === null || e.seq > applied);
    for (const event of fresh) board.observe(event);
    if (!board.board)
      return response
        .status(503)
        .json({ error: 'Blackboard unavailable.', code: failure?.code || null });
    const highest = Math.max(applied, ...fresh.map((e) => e.seq ?? 0));
    if (highest !== applied)
      try {
        store.save({ ...board.board, relaySeq: highest });
      } catch (error) {
        return response
          .status(503)
          .json({ error: 'Blackboard unavailable.', code: error.code || null });
      }
    return response.json({
      stored: true,
      seq: board.board.seq,
      relaySeq: highest,
      skipped: events.length - fresh.length,
      phase: board.board.status.phase,
    });
  });
  return router;
}

export const blackboardRouter = createBlackboardRouter();
