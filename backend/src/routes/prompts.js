import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import multer from 'multer';
import { config } from '../config.js';
import { requireAuth } from '../middleware/auth.js';
import { askLimiter } from '../middleware/rateLimiter.js';
import { ValidationError } from '../lib/validate.js';
import {
  MAX_PROMPT_ATTACHMENT_BYTES,
  clearPromptHistory,
  createCategory,
  createTemplate,
  deleteCategory,
  deleteHistoryItem,
  deleteTemplate,
  exportPromptData,
  extractPromptAttachment,
  getPromptState,
  importPromptData,
  resetPromptDefaults,
  savePromptHistory,
  updateCategory,
  updateTemplate,
} from '../services/promptGeneratorService.js';

const storage = multer.diskStorage({
  destination: async (_request, _file, callback) => {
    try {
      await fs.mkdir(config.uploadDir, { recursive: true });
      callback(null, config.uploadDir);
    } catch (error) {
      callback(error);
    }
  },
  filename: (_request, file, callback) =>
    callback(
      null,
      `prompt-doc-${Date.now()}-${randomUUID()}${path.extname(file.originalname || '').toLowerCase()}`,
    ),
});

const uploadPromptFiles = multer({
  storage,
  limits: {
    fileSize: MAX_PROMPT_ATTACHMENT_BYTES,
    files: 10,
    fields: 10,
  },
});

export const promptsRouter = Router();

/** GET /api/prompts/state — full user state (categories, templates, history, dashboard stats) */
promptsRouter.get('/state', requireAuth, (request, response, next) => {
  try {
    return response.json(getPromptState(request.userId));
  } catch (error) {
    return next(error);
  }
});

/** POST /api/prompts/history — save a generated prompt into history */
promptsRouter.post('/history', requireAuth, (request, response, next) => {
  try {
    const item = savePromptHistory(request.userId, request.body);
    return response.status(201).json({ item, state: getPromptState(request.userId) });
  } catch (error) {
    return next(error);
  }
});

/** DELETE /api/prompts/history/:id — delete one history entry */
promptsRouter.delete('/history/:id', requireAuth, (request, response, next) => {
  try {
    deleteHistoryItem(request.userId, request.params.id);
    return response.json({ deleted: true, state: getPromptState(request.userId) });
  } catch (error) {
    return next(error);
  }
});

/** DELETE /api/prompts/history — clear all prompt history for the current user */
promptsRouter.delete('/history', requireAuth, (request, response, next) => {
  try {
    const result = clearPromptHistory(request.userId);
    return response.json({ ...result, state: getPromptState(request.userId) });
  } catch (error) {
    return next(error);
  }
});

/** POST /api/prompts/templates — create a new prompt template */
promptsRouter.post('/templates', requireAuth, (request, response, next) => {
  try {
    const template = createTemplate(request.userId, request.body);
    return response.status(201).json({ template, state: getPromptState(request.userId) });
  } catch (error) {
    return next(error);
  }
});

/** PATCH /api/prompts/templates/:id — update an existing template */
promptsRouter.patch('/templates/:id', requireAuth, (request, response, next) => {
  try {
    const template = updateTemplate(request.userId, request.params.id, request.body);
    return response.json({ template, state: getPromptState(request.userId) });
  } catch (error) {
    return next(error);
  }
});

/** DELETE /api/prompts/templates/:id — delete a template */
promptsRouter.delete('/templates/:id', requireAuth, (request, response, next) => {
  try {
    deleteTemplate(request.userId, request.params.id);
    return response.json({ deleted: true, state: getPromptState(request.userId) });
  } catch (error) {
    return next(error);
  }
});

/** POST /api/prompts/categories — create a category */
promptsRouter.post('/categories', requireAuth, (request, response, next) => {
  try {
    const category = createCategory(request.userId, request.body);
    return response.status(201).json({ category, state: getPromptState(request.userId) });
  } catch (error) {
    return next(error);
  }
});

/** PATCH /api/prompts/categories/:id — update a category */
promptsRouter.patch('/categories/:id', requireAuth, (request, response, next) => {
  try {
    const category = updateCategory(request.userId, request.params.id, request.body);
    return response.json({ category, state: getPromptState(request.userId) });
  } catch (error) {
    return next(error);
  }
});

/** DELETE /api/prompts/categories/:id — delete a category */
promptsRouter.delete('/categories/:id', requireAuth, (request, response, next) => {
  try {
    deleteCategory(request.userId, request.params.id);
    return response.json({ deleted: true, state: getPromptState(request.userId) });
  } catch (error) {
    return next(error);
  }
});

/** GET /api/prompts/export — export all user prompt generator data as JSON */
promptsRouter.get('/export', requireAuth, (request, response, next) => {
  try {
    return response.json(exportPromptData(request.userId));
  } catch (error) {
    return next(error);
  }
});

/** POST /api/prompts/import — import categories/templates/history JSON */
promptsRouter.post('/import', requireAuth, (request, response, next) => {
  try {
    const { data, mode } = request.body || {};
    const payload = data && typeof data === 'object' ? data : request.body;
    const result = importPromptData(request.userId, payload, mode);
    return response.json(result);
  } catch (error) {
    return next(error);
  }
});

/** POST /api/prompts/reset — restore default categories and templates (optionally clear history) */
promptsRouter.post('/reset', requireAuth, (request, response, next) => {
  try {
    const clearHistory = Boolean(request.body?.clearHistory);
    return response.json(resetPromptDefaults(request.userId, { clearHistory }));
  } catch (error) {
    return next(error);
  }
});

/** POST /api/prompts/extract — extract readable text from uploaded reference files (<= 10 MB each) */
promptsRouter.post(
  '/extract',
  requireAuth,
  askLimiter,
  uploadPromptFiles.array('files', 10),
  async (request, response, next) => {
    const files = Array.isArray(request.files) ? request.files : [];
    try {
      if (!files.length) {
        throw new ValidationError('Upload at least one file to extract.');
      }
      const extracted = [];
      const errors = [];
      for (const file of files) {
        try {
          const item = await extractPromptAttachment({
            filePath: file.path,
            originalName: file.originalname,
            mimeType: file.mimetype,
            size: file.size,
          });
          extracted.push(item);
        } catch (err) {
          errors.push({
            name: file.originalname || 'file',
            error: err?.message || 'Could not read file.',
          });
        }
      }
      return response.json({ files: extracted, errors });
    } catch (error) {
      await Promise.all(files.map((f) => (f?.path ? fs.unlink(f.path).catch(() => {}) : null)));
      return next(error);
    }
  },
);
