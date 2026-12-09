import express, { Router } from 'express';
import multer from 'multer';
import { rateLimit } from 'express-rate-limit';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { config } from '../config.js';
import { requireAuth } from '../middleware/auth.js';
import { ValidationError } from '../lib/validate.js';
import { isValidUuid } from '../lib/validateUuid.js';
import { executionRequestSignal } from '../lib/requestSignal.js';
import { indexDocumentFiles } from '../services/documentIngestionService.js';
import { auditFromRequest } from '../services/auditService.js';
import { db } from '../services/db.js';
import {
  cancelUploadSession,
  createUploadSession,
  getUploadSession,
  takeCompletedUploads,
  writeUploadChunk,
} from '../services/uploadSessions.js';
import {
  cancelIngestionJob,
  enqueueIngestion,
  getIngestionJob,
  retryIngestionJob,
} from '../services/ingestionQueue.js';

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
    callback(null, `${Date.now()}-${randomUUID()}${path.extname(file.originalname).toLowerCase()}`),
});
const uploader = multer({
  storage,
  limits: { fileSize: config.maxFileSize, files: 500, fields: 5, fieldSize: 256 * 1024 },
});
// Composer files can upload separately for individual progress/cancellation.
// They must not consume the chat/repair request allowance.
const uploadLimiter = rateLimit({
  windowMs: 60_000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (request) => request.userId,
  handler: (_request, response) =>
    response.status(429).json({ error: 'Too many uploads. Wait a minute and try again.' }),
});
// Resumable uploads send many small requests per file; they get their own, larger allowance.
const chunkLimiter = rateLimit({
  windowMs: 60_000,
  max: 3_000,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (request) => request.userId,
  handler: (_request, response) =>
    response.status(429).json({ error: 'Too many upload requests. Wait a minute and try again.' }),
});

function assertWorkspaceOwner(workspaceId, userId) {
  if (!isValidUuid(workspaceId))
    throw new ValidationError('Select a workspace before importing files.');
  let ownsWorkspace = false;
  try {
    ownsWorkspace = !!db
      .prepare('SELECT id FROM workspaces WHERE id=? AND userId=?')
      .get(workspaceId, userId);
  } catch {}
  if (!ownsWorkspace) throw new ValidationError('Workspace not found.');
}

export const uploadRouter = Router();
uploadRouter.post(
  '/',
  requireAuth,
  uploadLimiter,
  uploader.array('documents', 500),
  async (request, response, next) => {
    const files = request.files || [];
    const signal = executionRequestSignal(request, response);
    try {
      const purpose = request.body?.purpose || 'knowledge';
      if (!['attachment', 'knowledge', 'workspace'].includes(purpose))
        throw new ValidationError('Invalid upload purpose.');
      if (!files.length) throw new ValidationError('Select at least one file.');
      if (purpose === 'attachment' && files.length > 20)
        throw new ValidationError('Attach at most 20 files to one message.');
      const workspaceId = request.body?.workspaceId || null;
      if (request.body?.relativePaths) {
        let relativePaths;
        try {
          relativePaths = JSON.parse(request.body.relativePaths);
        } catch {
          throw new ValidationError('Folder paths are invalid.');
        }
        if (!Array.isArray(relativePaths) || relativePaths.length !== files.length)
          throw new ValidationError('Folder paths do not match the selected files.');
        relativePaths.forEach((item, index) => {
          if (
            typeof item !== 'string' ||
            item.length > 2048 ||
            /^[\\/]|^[a-z]:/i.test(item) ||
            item.includes('\0')
          )
            throw new ValidationError('Folder path is unsafe.');
          const parts = item.replace(/\\/g, '/').split('/');
          if (parts.some((part) => !part || part === '..' || part === '.'))
            throw new ValidationError('Folder path is unsafe.');
          files[index].relativePath = parts.join('/');
        });
      }
      if (purpose === 'workspace') assertWorkspaceOwner(workspaceId, request.userId);
      const result = await indexDocumentFiles(files, request.userId, {
        purpose,
        workspaceId: purpose === 'workspace' ? workspaceId : null,
        signal,
        cleanupFiles: true,
      });
      auditFromRequest(request, {
        category: 'document',
        action: 'DOCUMENT_UPLOADED',
        outcome: 'success',
        targetType: 'document',
        metadata: {
          purpose,
          workspaceId: purpose === 'workspace' ? workspaceId : null,
          fileCount: files.length,
          totalBytes: files.reduce((sum, f) => sum + Number(f.size || 0), 0),
          indexedCount: Array.isArray(result?.documents) ? result.documents.length : 0,
        },
      });
      if (!signal.aborted) response.status(201).json(result);
    } catch (error) {
      await Promise.all(files.map((file) => fs.rm(file.path, { force: true }).catch(() => {})));
      if (!signal.aborted) next(error);
    }
  },
);

// ------------------------------------------------------------ resumable uploads
// The same upload section uses these for large files, folders and archives:
//   POST   /sessions                 { name, size, relativePath?, fingerprint? } → session (resumes a matching one)
//   GET    /sessions/:id             → received chunk indexes
//   PUT    /sessions/:id/chunks/:n   raw bytes (optional X-Chunk-Sha256)
//   DELETE /sessions/:id
//   POST   /jobs                     { sessionIds, purpose, workspaceId? } → 202 background indexing job
//   GET    /jobs/:id                 → progress, then { documents, skipped, warnings }
//   DELETE /jobs/:id                 → cancel
const route = (handler) => async (request, response, next) => {
  try {
    await handler(request, response);
  } catch (error) {
    next(error);
  }
};

uploadRouter.post(
  '/sessions',
  requireAuth,
  chunkLimiter,
  route(async (request, response) => {
    response.status(201).json(await createUploadSession(request.userId, request.body || {}));
  }),
);

uploadRouter.get(
  '/sessions/:id',
  requireAuth,
  chunkLimiter,
  route(async (request, response) => {
    response.json(await getUploadSession(request.userId, request.params.id));
  }),
);

uploadRouter.put(
  '/sessions/:id/chunks/:index',
  requireAuth,
  chunkLimiter,
  express.raw({ type: () => true, limit: config.uploadChunkSize + 1024 }),
  route(async (request, response) => {
    const bytes = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
    response.json(
      await writeUploadChunk(request.userId, request.params.id, request.params.index, bytes, {
        sha256: request.get('x-chunk-sha256'),
      }),
    );
  }),
);

uploadRouter.delete(
  '/sessions/:id',
  requireAuth,
  chunkLimiter,
  route(async (request, response) => {
    await cancelUploadSession(request.userId, request.params.id);
    response.json({ ok: true });
  }),
);

uploadRouter.post(
  '/jobs',
  requireAuth,
  uploadLimiter,
  route(async (request, response) => {
    const purpose = request.body?.purpose || 'knowledge';
    if (!['attachment', 'knowledge', 'workspace'].includes(purpose))
      throw new ValidationError('Invalid upload purpose.');
    const workspaceId = purpose === 'workspace' ? request.body?.workspaceId : null;
    if (purpose === 'workspace') assertWorkspaceOwner(workspaceId, request.userId);
    const files = await takeCompletedUploads(request.userId, request.body?.sessionIds);
    const job = await enqueueIngestion(files, request.userId, { purpose, workspaceId });
    auditFromRequest(request, {
      category: 'document',
      action: 'UPLOAD_JOB_ENQUEUED',
      outcome: 'success',
      targetType: 'upload_job',
      targetId: job?.id || null,
      metadata: {
        purpose,
        workspaceId,
        fileCount: files.length,
        totalBytes: files.reduce((sum, f) => sum + Number(f.size || 0), 0),
      },
    });
    response.status(202).json(job);
  }),
);

uploadRouter.get(
  '/jobs/:id',
  requireAuth,
  chunkLimiter,
  route(async (request, response) => {
    const job = getIngestionJob(request.userId, request.params.id);
    if (!job)
      return response.status(404).json({ error: 'Upload job not found. Upload the files again.' });
    response.json(job);
  }),
);

// OPS-01: re-run an upload a restart interrupted, with the files it had already staged.
uploadRouter.post(
  '/jobs/:id/retry',
  requireAuth,
  uploadLimiter,
  route(async (request, response) => {
    const job = await retryIngestionJob(request.userId, request.params.id);
    if (!job) return response.status(404).json({ error: 'Upload job not found.' });
    response.status(202).json(job);
  }),
);

uploadRouter.delete(
  '/jobs/:id',
  requireAuth,
  chunkLimiter,
  route(async (request, response) => {
    const job = await cancelIngestionJob(request.userId, request.params.id);
    if (!job) return response.status(404).json({ error: 'Upload job not found.' });
    response.json(job);
  }),
);
