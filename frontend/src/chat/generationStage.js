/**
 * What the chat shows while an answer is on its way. Only a friendly stage is shown — never which model runs,
 * which agent was chosen or which internal step (retrieval, candidates, review) is in progress.
 *
 *   receiving  → the message was sent, the server has not picked it up yet
 *   waiting    → another chat is using the local model; this one is next
 *   thinking   → the server is working on the answer (no text yet)
 *   generating → the answer is being written
 * A stage that lasts long moves on to "Still thinking" and then "Almost done".
 */
export const STAGES = Object.freeze(['receiving', 'waiting', 'thinking', 'generating']);

const STILL_THINKING_MS = 8_000;
const ALMOST_DONE_THINKING_MS = 25_000;
const ALMOST_DONE_GENERATING_MS = 20_000;

export function stageLabel(stage, elapsedMs = 0) {
  const ms = Number.isFinite(elapsedMs) ? elapsedMs : 0;
  switch (stage) {
    case 'receiving':
      return ms > STILL_THINKING_MS ? 'Thinking' : 'Receiving';
    case 'waiting':
      return 'Waiting for your other chat to finish';
    case 'thinking':
      return ms >= ALMOST_DONE_THINKING_MS
        ? 'Almost done'
        : ms >= STILL_THINKING_MS
          ? 'Still thinking'
          : 'Thinking';
    case 'generating':
      return ms >= ALMOST_DONE_GENERATING_MS ? 'Almost done' : 'Generating';
    default:
      return null;
  }
}

/** The next stage for a stream event; stages only move forward (a late "thinking" never hides "generating"). */
export function advanceStage(current, next) {
  if (!STAGES.includes(next)) return current;
  if (next === 'waiting') return current === 'receiving' || !current ? 'waiting' : current;
  const order = { receiving: 0, waiting: 0, thinking: 1, generating: 2 };
  return order[next] >= (order[current] ?? -1) ? next : current;
}
