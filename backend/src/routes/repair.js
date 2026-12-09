import { executionRequestSignal } from '../orchestrator/requestSignal.js';
import { Router } from 'express';
import { runRepair } from '../ai/Orchestrator.js';
import { DEFAULT_MODEL } from '../ai/llmClient.js';
import { addFeedback, getSessions, exportTrainingData } from '../ai/RepairLogger.js';
import { requireAuth, requireAdmin } from '../middleware/auth.js';
import { memoryRequest } from '../memory/runtime.js';
import { boundedInt } from '../lib/validate.js';
import { routeChatModel } from '../services/modelRouter.js';
import { modelRuntime } from '../services/modelRuntime.js';
import { inferenceGate } from '../services/inferenceGate.js';
import { repairTask } from '../orchestrator/RepairTask.js';
import { appendHistory } from '../services/historyService.js';
import { isValidUuid } from '../lib/validateUuid.js';

export const repairRouter = Router();

const MAX_GOAL_LENGTH = 4000;
const MAX_STEPS_CEILING = 50; // see agent.js — same reasoning
const MAX_NOTE_LENGTH = 2000;

// Every route here either runs unattended PowerShell or reads/exports
// diagnostic session data, so all of them require a verified session — none
// of them had any auth check at all before.
repairRouter.use(requireAuth);

// Record user feedback on a repair ("did it work?") — becomes training signal.
// A session only carries a userId when it was logged after that field was
// introduced (Step 5); addFeedback treats a userId-less session as legacy/
// unowned and allows it, but otherwise refuses to attach feedback to a
// session that belongs to a different account (Step 17: sessionId IDOR).
repairRouter.post('/feedback', (request, response) => {
  const { sessionId, worked, note } = request.body || {};
  if (
    !sessionId ||
    typeof sessionId !== 'string' ||
    sessionId.length > 200 ||
    typeof worked !== 'boolean'
  ) {
    return response.status(400).json({ error: 'sessionId and boolean "worked" are required.' });
  }
  if (note !== undefined && (typeof note !== 'string' || note.length > MAX_NOTE_LENGTH)) {
    return response.status(400).json({
      error: `note must be a string of ${MAX_NOTE_LENGTH} characters or fewer.`,
    });
  }
  const ok = addFeedback(sessionId, worked, note || '', request.userId);
  if (!ok) return response.status(404).json({ error: 'Repair session not found.' });
  response.json({ ok: true });
});

// List logged repair sessions (for review / analytics). This is a shared
// training corpus spanning every user's repair history — Step 4/10: a list
// endpoint must only return records the caller is authorized to see, and
// "every user's diagnostic history" is not something a regular account is
// authorized to browse, so this is admin-only.
repairRouter.get('/sessions', requireAdmin, (_request, response) => {
  response.json({ sessions: getSessions() });
});

// Export the fine-tuning-ready dataset (chat format) — same cross-user
// exposure as /sessions above, same admin-only restriction.
repairRouter.get('/dataset', requireAdmin, (_request, response) => {
  response.json({ examples: exportTrainingData() });
});

/**
 * POST /api/repair
 * Body: { goal: string, model?: string, maxSteps?: number }
 *
 * Streams the enterprise repair pipeline as NDJSON. Event types:
 *   intent | plan | agent | thought | command | output | blocked | final | error | aborted
 */
repairRouter.post('/', memoryRequest, async (request, response) => {
  const {
    goal,
    model = DEFAULT_MODEL,
    maxSteps,
    conversationId,
    userMessageId,
  } = request.body || {};

  if (typeof goal !== 'string' || !goal.trim()) {
    return response.status(400).json({ error: 'A "goal" describing the problem is required.' });
  }
  if (String(goal).length > MAX_GOAL_LENGTH) {
    return response
      .status(400)
      .json({ error: `goal must be ${MAX_GOAL_LENGTH} characters or fewer.` });
  }
  if (
    (conversationId !== undefined && !isValidUuid(conversationId)) ||
    (userMessageId !== undefined && !isValidUuid(userMessageId))
  )
    return response.status(400).json({ error: 'Invalid repair conversation identity.' });
  let boundedMaxSteps;
  let result;
  try {
    if (conversationId)
      await appendHistory(
        { conversationId, role: 'user', content: goal.trim(), userMessageId },
        request.userId,
      );
    boundedMaxSteps = boundedInt(maxSteps, 'maxSteps', {
      min: 1,
      max: MAX_STEPS_CEILING,
      fallback: undefined,
    });
  } catch (error) {
    return response.status(400).json({ error: error.message });
  }

  response.status(200);
  response.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
  response.setHeader('Cache-Control', 'no-cache, no-transform');
  response.setHeader('X-Accel-Buffering', 'no');

  const signal = executionRequestSignal(request, response);
  const send = (event) => {
    if (!response.writableEnded && !response.destroyed) {
      response.write(`${JSON.stringify(event)}\n`);
    }
  };

  try {
    const options = {
      goal: String(goal).trim(),
      model,
      maxSteps: boundedMaxSteps,
      signal,
      userId: request.userId,
      onEvent: send,
    };
    const domain = repairTask(goal)?.domain;
    if (domain && domain !== 'spooler') {
      let routing;
      try {
        routing = await routeChatModel({
          userId: request.userId,
          requestedModel: model,
          computerRequest: { requiresTools: true },
          agentId: 'windows-repair',
        });
      } catch {
        /* fixed diagnostics still work offline */
      }
      const run = () => runRepair({ ...options, model: routing?.model || '' });
      if (routing)
        result = await inferenceGate.run(() => modelRuntime.run(routing, run), { signal });
      else result = await run();
    } else result = await runRepair(options);
    if (conversationId && !signal.aborted && (result?.answer || result?.summary))
      await appendHistory(
        { conversationId, role: 'assistant', content: result.answer || result.summary },
        request.userId,
      );
  } catch (error) {
    console.error(`[${request.id || '-'}] repair route error:`, error);
    const safeMsg =
      Number.isInteger(error?.status) && error.status >= 400 && error.status < 500
        ? error.message
        : 'Repair workflow failed.';
    send({ type: 'error', payload: { message: safeMsg } });
  } finally {
    if (!response.writableEnded) response.end();
  }
});
