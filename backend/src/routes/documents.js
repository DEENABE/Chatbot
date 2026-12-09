import { Router } from 'express';
import {
  getDocuments,
  getDocument,
  deleteDocument,
  setDocumentPinned,
} from '../services/documentsStore.js';
import { listIndexedDocuments } from '../services/vectorService.js';
import {
  documentStructureStats,
  getAllDocumentChunks,
  getDocumentGraph,
  getTableRows,
  listTables,
} from '../docqa/structuredStore.js';
import {
  exportToDocTags,
  exportToHtml,
  exportToMarkdown,
  hybridChunk,
  toDoclingDocument,
} from '../docintel/doclingDocument.js';
import { requireAuth } from '../middleware/auth.js';
import { askLimiter } from '../middleware/rateLimiter.js';
import { requireUuidParam, ValidationError } from '../lib/validate.js';
import { isValidUuid } from '../lib/validateUuid.js';
import {
  askMultipleDocuments,
  compareMultipleDocuments,
  loadDocumentsForAnalysis,
} from '../docqa/multiDocQa.js';
import { originals } from '../docintel/originals.js';
import { analyzeDocumentSpreadsheet } from '../docintel/spreadsheetIntel.js';
import { responseCache } from '../optimization/ResponseCache.js';

export const documentsRouter = Router();
documentsRouter.use((request, response, next) => {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.on('finish', () => {
      if (request.userId && response.statusCode < 400) {
        responseCache.invalidateUser(request.userId);
      }
    });
  }
  next();
});

documentsRouter.use(requireAuth);

documentsRouter.get('/', async (request, response, next) => {
  try {
    const userId = request.userId;

    const purpose = request.query.purpose || 'knowledge';
    if (!['knowledge', 'workspace', 'attachment'].includes(purpose))
      throw new ValidationError('Invalid document purpose.');
    if (request.query.workspaceId && !isValidUuid(request.query.workspaceId))
      throw new ValidationError('Invalid workspaceId.');
    if (
      request.query.conversationId &&
      (typeof request.query.conversationId !== 'string' ||
        !/^[a-zA-Z0-9-]{1,100}$/.test(request.query.conversationId))
    )
      throw new ValidationError('Invalid conversationId.');
    const stored = await getDocuments(userId, {
      purpose,
      workspaceId: request.query.workspaceId,
      conversationId: request.query.conversationId,
    });
    if (!stored.length) {
      return response.json({ documents: [] });
    }
    // Metadata defines document scope. Orphan/legacy vector entries must not
    // accidentally make a conversation attachment visible in Knowledge.
    const ids = new Set(stored.map((doc) => doc.id));
    const indexed = (await listIndexedDocuments(userId)).filter((doc) => ids.has(doc.id));

    const merged = new Map(indexed.map((doc) => [doc.id, doc]));
    stored.forEach((doc) => {
      const existing = merged.get(doc.id) || {};
      merged.set(doc.id, { ...existing, ...doc });
    });

    // Spreadsheet stats (sheets / rows) for the knowledge-base list.
    let stats = new Map();
    try {
      stats = documentStructureStats(userId);
    } catch (error) {
      console.error('[docqa] stats failed:', error.message);
    }
    const documents = [...merged.values()].map((doc) => {
      const s = stats.get(doc.id);
      return s ? { ...doc, sheets: s.tables, rows: s.rows } : doc;
    });

    response.json({ documents });
  } catch (error) {
    next(error);
  }
});

function validateOwnedDocumentIds(rawIds, userId, { minCount = 1, maxCount = 20 } = {}) {
  if (!Array.isArray(rawIds) || rawIds.length < minCount || rawIds.length > maxCount) {
    throw new ValidationError(`Provide between ${minCount} and ${maxCount} valid document IDs.`);
  }
  const uniqueIds = [...new Set(rawIds.map((id) => String(id || '').trim()))];
  const ownedMap = new Map();
  for (const id of uniqueIds) {
    if (!isValidUuid(id)) throw new ValidationError('Invalid document ID.');
    const doc = getDocument(id, userId);
    if (!doc) throw new ValidationError(`Document ${id} was not found.`);
    ownedMap.set(id, doc);
  }
  return { documentIds: uniqueIds, ownedMap };
}

documentsRouter.post('/compare', async (request, response, next) => {
  try {
    const userId = request.userId;
    const { documentIds: rawIds, focus } = request.body || {};
    const { documentIds, ownedMap } = validateOwnedDocumentIds(rawIds, userId, { minCount: 2 });
    const docs = loadDocumentsForAnalysis(documentIds, userId, ownedMap);
    const report = compareMultipleDocuments({ docs, topicFilter: focus || null });
    response.json(report);
  } catch (error) {
    next(error);
  }
});

documentsRouter.post('/ask', askLimiter, async (request, response, next) => {
  try {
    const userId = request.userId;
    const { query, documentIds: rawIds, minSimilarity, broad, model } = request.body || {};
    if (typeof query !== 'string' || !query.trim()) {
      throw new ValidationError('A "query" string is required.');
    }
    let documentIds = [];
    if (Array.isArray(rawIds) && rawIds.length) {
      ({ documentIds } = validateOwnedDocumentIds(rawIds, userId, { minCount: 1 }));
    }
    const result = await askMultipleDocuments({
      query,
      userId,
      documentIds,
      minSimilarity: typeof minSimilarity === 'number' ? minSimilarity : 0.25,
      broad: Boolean(broad),
      model: typeof model === 'string' && model.trim() ? model.trim() : 'offline',
    });
    response.json(result);
  } catch (error) {
    next(error);
  }
});

documentsRouter.post('/analyze', askLimiter, async (request, response, next) => {
  try {
    const userId = request.userId;
    const { documentId, operations, query, sheets, preferPyWorker = true } = request.body || {};
    if (Array.isArray(operations) && operations.length > 50) {
      throw new ValidationError('At most 50 analysis operations are allowed per request.');
    }
    const { ownedMap } = validateOwnedDocumentIds([documentId], userId, {
      minCount: 1,
      maxCount: 1,
    });
    const doc = ownedMap.get(String(documentId).trim());
    const storedOriginal = await originals.get(userId, doc.id).catch(() => null);
    const report = await analyzeDocumentSpreadsheet({
      documentId: doc.id,
      userId,
      filePath: storedOriginal?.path || null,
      filename: doc.name,
      sheets: Array.isArray(sheets) ? sheets : null,
      operations: Array.isArray(operations) ? operations : [],
      query: typeof query === 'string' && query.trim() ? query.trim() : null,
      preferPyWorker: preferPyWorker !== false,
    });
    response.json(report);
  } catch (error) {
    next(error);
  }
});

documentsRouter.delete(
  '/:documentId',
  requireUuidParam('documentId'),
  async (request, response, next) => {
    try {
      const userId = request.userId;
      const documentId = request.params.documentId;

      await deleteDocument(documentId, userId);
      response.json({ ok: true });
    } catch (error) {
      next(error);
    }
  },
);

documentsRouter.post(
  '/:documentId/pin',
  requireUuidParam('documentId'),
  async (request, response, next) => {
    try {
      const userId = request.userId;
      const documentId = request.params.documentId;
      const pinned = request.body?.pinned !== undefined ? Boolean(request.body.pinned) : true;
      const document = setDocumentPinned(documentId, userId, pinned, {
        tags: request.body?.tags,
      });
      response.json({ ok: true, document });
    } catch (error) {
      next(error);
    }
  },
);

documentsRouter.patch(
  '/:documentId',
  requireUuidParam('documentId'),
  async (request, response, next) => {
    try {
      const userId = request.userId;
      const documentId = request.params.documentId;
      const existing = getDocument(documentId, userId);
      if (!existing) throw new ValidationError('Document not found.');
      const pinned =
        request.body?.pinned !== undefined ? Boolean(request.body.pinned) : Boolean(existing.pinned);
      const document = setDocumentPinned(documentId, userId, pinned, {
        tags: request.body?.tags ?? existing.tags,
      });
      response.json({ ok: true, document });
    } catch (error) {
      next(error);
    }
  },
);

documentsRouter.get(
  '/:documentId/graph',
  requireUuidParam('documentId'),
  async (request, response, next) => {
    try {
      const userId = request.userId;
      const documentId = request.params.documentId;
      const doc = getDocument(documentId, userId);
      if (!doc) throw new ValidationError('Document not found.');
      const graph = getDocumentGraph(documentId, userId);
      response.json({ documentId, name: doc.name, ...graph });
    } catch (error) {
      next(error);
    }
  },
);

documentsRouter.get(
  '/:documentId/docling',
  requireUuidParam('documentId'),
  async (request, response, next) => {
    try {
      const userId = request.userId;
      const documentId = request.params.documentId;
      const doc = getDocument(documentId, userId);
      if (!doc) throw new ValidationError('Document not found.');
      const chunks = getAllDocumentChunks(documentId, userId, 2000);
      const rawTables = listTables(userId, [documentId]).map((t) => ({
        name: t.sheet,
        columns: t.columns,
        rows: getTableRows(t.id, userId),
      }));
      const doclingDoc = toDoclingDocument({
        name: doc.name,
        kind: doc.kind || 'text',
        size: doc.size,
        text: chunks.join('\n\n'),
        tables: rawTables,
      });
      const format = String(request.query.format || 'json').toLowerCase();
      if (format === 'markdown' || format === 'md') {
        return response.json({
          documentId,
          format: 'markdown',
          content: exportToMarkdown(doclingDoc),
        });
      }
      if (format === 'html') {
        return response.json({
          documentId,
          format: 'html',
          content: exportToHtml(doclingDoc),
        });
      }
      if (format === 'doctags') {
        return response.json({
          documentId,
          format: 'doctags',
          content: exportToDocTags(doclingDoc),
        });
      }
      if (format === 'chunks') {
        return response.json({
          documentId,
          format: 'chunks',
          chunks: hybridChunk(doclingDoc),
        });
      }
      response.json({ documentId, format: 'json', document: doclingDoc });
    } catch (error) {
      next(error);
    }
  },
);
