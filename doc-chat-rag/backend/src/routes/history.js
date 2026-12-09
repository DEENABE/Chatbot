import { Router } from 'express';
import {
  getConversations,
  deleteConversation,
  deleteAllConversations,
  updateConversation,
  getFolders,
  createFolder,
  updateFolder,
  deleteFolder,
  searchChats,
  switchBranch,
  forkConversation,
  setMessageFeedback,
  setMessageReaction,
  exportConversation,
} from '../services/historyService.js';
import {
  learnFromFeedback,
  listLearningRules,
  deleteLearningRule,
  clearLearningRules,
} from '../services/feedbackLearningService.js';
import { requireAuth } from '../middleware/auth.js';
import { auditFromRequest } from '../services/auditService.js';
import {
  ValidationError,
  requireString,
  optionalString,
  requireUuidParam,
  scalar,
} from '../lib/validate.js';
import { isValidUuid } from '../lib/validateUuid.js';

export const historyRouter = Router();

historyRouter.use(requireAuth);

const messageIdFrom = (value) => {
  if (!isValidUuid(value)) throw new ValidationError('A valid messageId is required.');
  return value;
};
// ValidationError (400) from the history service is safe to show; anything else goes to next().
const clientError = (error, response, next) =>
  error instanceof ValidationError || error?.status === 400
    ? response.status(400).json({ error: error.message })
    : next(error);

// Get history (conversations & folders). ?archived=1 includes archived chats.
historyRouter.get('/', async (request, response, next) => {
  try {
    const userId = request.userId;
    const includeArchived = scalar(request.query.archived) === '1';
    const [conversations, folders] = await Promise.all([
      getConversations(userId, { includeArchived }),
      getFolders(userId),
    ]);
    response.json({ conversations, folders });
  } catch (error) {
    next(error);
  }
});

// Search history. Query length is capped (Step 2: oversized strings) and a
// repeated ?q=a&q=b collapses to one value (Step 11: HTTP parameter
// pollution) rather than being passed to the DB layer as an array, which
// better-sqlite3 would reject as an unbindable parameter type.
historyRouter.get('/search', async (request, response, next) => {
  try {
    const userId = request.userId;
    const query = optionalString(scalar(request.query.q), 'q', { max: 200 }) || '';
    const results = await searchChats(query, userId);
    response.json({ results });
  } catch (error) {
    next(error);
  }
});

// Delete all conversations for the signed-in user
historyRouter.delete('/', async (request, response, next) => {
  try {
    await deleteAllConversations(request.userId);
    auditFromRequest(request, {
      category: 'document',
      action: 'HISTORY_CLEARED',
      outcome: 'success',
      targetType: 'conversation',
    });
    response.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

// Self-learning rules derived from live thumbs up / down feedback. Registered before the
// '/:conversationId' routes so "learning" is never matched as a conversation id.
historyRouter.get('/learning', (request, response, next) => {
  try {
    const rules = listLearningRules(request.userId, { limit: 50 });
    response.json({ rules, totalLessons: rules.length });
  } catch (error) {
    next(error);
  }
});

historyRouter.delete('/learning/:ruleId', (request, response, next) => {
  try {
    deleteLearningRule(messageIdFrom(request.params.ruleId), request.userId);
    response.json({ ok: true });
  } catch (error) {
    clientError(error, response, next);
  }
});

historyRouter.delete('/learning', (request, response, next) => {
  try {
    clearLearningRules(request.userId);
    response.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

// Delete a conversation
historyRouter.delete(
  '/:conversationId',
  requireUuidParam('conversationId'),
  async (request, response, next) => {
    try {
      const userId = request.userId;
      const conversationId = request.params.conversationId;
      await deleteConversation(conversationId, userId);
      auditFromRequest(request, {
        category: 'document',
        action: 'CONVERSATION_DELETED',
        outcome: 'success',
        targetType: 'conversation',
        targetId: conversationId,
      });
      response.json({ ok: true });
    } catch (error) {
      next(error);
    }
  },
);

// Update a conversation (rename, pin, bookmark, folder assignment)
historyRouter.patch(
  '/:conversationId',
  requireUuidParam('conversationId'),
  async (request, response, next) => {
    try {
      const userId = request.userId;
      const conversationId = request.params.conversationId;
      const title = optionalString(request.body?.title, 'title', { max: 300 });
      // Three real states have to survive validation, not collapse to two:
      // absent (don't touch folderId), explicit null (un-assign), or a real
      // id (assign). optionalString's "empty means undefined" behavior would
      // silently turn an explicit `null` into "don't touch" here, which is
      // the opposite of what the caller asked for.
      const rawFolderId = request.body?.folderId;
      const folderId =
        rawFolderId === null || rawFolderId === undefined
          ? rawFolderId
          : requireString(rawFolderId, 'folderId', { max: 200 });
      const { isPinned, isBookmarked, isArchived } = request.body || {};
      await updateConversation(conversationId, userId, {
        title,
        folderId,
        isPinned,
        isBookmarked,
        isArchived: isArchived === undefined ? undefined : Boolean(isArchived),
      });
      response.json({ ok: true });
    } catch (error) {
      if (error.message === 'Folder not found.') {
        return response.status(400).json({ error: error.message });
      }
      next(error);
    }
  },
);

// CHAT-01: show another version of a message (and the newest replies under it).
historyRouter.post(
  '/:conversationId/switch',
  requireUuidParam('conversationId'),
  (request, response, next) => {
    try {
      const messages = switchBranch(
        request.params.conversationId,
        messageIdFrom(request.body?.messageId),
        request.userId,
      );
      response.json({ messages });
    } catch (error) {
      clientError(error, response, next);
    }
  },
);

// CHAT-03: a new conversation from the path up to a message; the source is not changed.
historyRouter.post(
  '/:conversationId/branch',
  requireUuidParam('conversationId'),
  (request, response, next) => {
    try {
      const conversation = forkConversation(
        request.params.conversationId,
        messageIdFrom(request.body?.messageId),
        request.userId,
      );
      response.status(201).json({ conversation });
    } catch (error) {
      clientError(error, response, next);
    }
  },
);

// Export the shown path as Markdown (default) or JSON.
historyRouter.get(
  '/:conversationId/export',
  requireUuidParam('conversationId'),
  (request, response, next) => {
    try {
      const format = scalar(request.query.format) === 'json' ? 'json' : 'md';
      const file = exportConversation(request.params.conversationId, request.userId, format);
      response.setHeader('Content-Type', `${file.mimeType}; charset=utf-8`);
      response.setHeader(
        'Content-Disposition',
        `attachment; filename="${encodeURIComponent(file.filename)}"`,
      );
      auditFromRequest(request, {
        category: 'export',
        action: 'CONVERSATION_EXPORTED',
        outcome: 'success',
        targetType: 'conversation',
        targetId: request.params.conversationId,
        metadata: { format },
      });
      response.send(file.body);
    } catch (error) {
      clientError(error, response, next);
    }
  },
);

// Thumbs up / down on an answer: { rating: 'up' | 'down' | null, comment? }
// Also feeds the live self-learning service so future answers improve automatically.
historyRouter.put('/messages/:messageId/feedback', (request, response, next) => {
  try {
    const messageId = messageIdFrom(request.params.messageId);
    const rating = request.body?.rating ?? null;
    const comment = optionalString(request.body?.comment, 'comment', { max: 1000 }) || '';
    const saved = setMessageFeedback(messageId, request.userId, {
      rating,
      comment,
    });
    // Learning is best-effort: a failure here must never lose the rating itself.
    let learned = { learnedSummary: null, totalLessons: null };
    try {
      learned = learnFromFeedback({
        userId: request.userId,
        messageId,
        rating: saved,
        comment,
      });
    } catch (error) {
      console.warn('[history] feedback learning skipped:', error.message);
    }
    response.json({
      rating: saved,
      learnedSummary: learned.learnedSummary,
      totalLessons: learned.totalLessons,
    });
  } catch (error) {
    clientError(error, response, next);
  }
});

// Emoji reaction on a message: { emoji: '👍' | '❤️' | … | null }
historyRouter.put('/messages/:messageId/reaction', (request, response, next) => {
  try {
    const emoji = request.body?.emoji ?? null;
    if (emoji !== null && typeof emoji !== 'string')
      return response.status(400).json({ error: 'emoji must be a string or null.' });
    const saved = setMessageReaction(messageIdFrom(request.params.messageId), request.userId, emoji);
    response.json({ emoji: saved });
  } catch (error) {
    clientError(error, response, next);
  }
});

// Create folder
historyRouter.post('/folders', async (request, response, next) => {
  try {
    const userId = request.userId;
    const name = requireString(request.body?.name, 'name', { max: 120 });
    const folder = await createFolder(name, userId);
    response.status(201).json({ folder });
  } catch (error) {
    next(error);
  }
});

// Update folder name
historyRouter.patch(
  '/folders/:folderId',
  requireUuidParam('folderId'),
  async (request, response, next) => {
    try {
      const userId = request.userId;
      const folderId = request.params.folderId;
      const name = requireString(request.body?.name, 'name', { max: 120 });
      await updateFolder(folderId, name, userId);
      response.json({ ok: true });
    } catch (error) {
      next(error);
    }
  },
);

// Delete folder
historyRouter.delete(
  '/folders/:folderId',
  requireUuidParam('folderId'),
  async (request, response, next) => {
    try {
      const userId = request.userId;
      const folderId = request.params.folderId;
      await deleteFolder(folderId, userId);
      response.json({ ok: true });
    } catch (error) {
      next(error);
    }
  },
);
