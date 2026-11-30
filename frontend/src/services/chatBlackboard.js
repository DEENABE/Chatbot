import { api } from './api.js';
import { createBlackboardRelay } from '../../../backend/src/orchestrator/ufo2/ChatBlackboard.js';

/**
 * Relay for one chat execution: mirrors tool steps onto the user's task blackboard on the backend
 * (POST /api/blackboards/:sessionId/events). Metadata only; fail-open — a failed send disables the relay
 * for that execution and never affects the chat turn.
 */
export function createChatBlackboardRelay() {
  return createBlackboardRelay({
    send: ({ sessionId, state, events }) =>
      api.post(
        `/blackboards/${encodeURIComponent(sessionId)}/events`,
        { state, events },
        { timeout: 10000 },
      ),
    onError: (error) =>
      console.warn('Task blackboard unavailable for this chat turn:', error?.message),
  });
}
