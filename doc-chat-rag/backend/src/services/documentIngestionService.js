import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { config } from '../config.js';
import { MAX_CHUNKS, MAX_STORED_CHUNKS, sampleEvenly } from '../lib/chunkText.js';
import { ValidationError } from '../lib/validate.js';
import {
  isArchive,
  isSupportedDocument,
  sanitizeDocumentName,
  validateDocumentMime,
} from './documentService.js';
import { expandArchive } from './archiveExtractor.js';
import { prepareDocument } from '../docqa/ingest.js';
import { saveDocumentStructure } from '../docqa/structuredStore.js';
import { getDb } from '../db/connection.js';
import { pyWorker } from './pyWorkerService.js';
import { buildUnifiedDocument } from '../docintel/unifiedDocument.js';
import { listDocumentVersions, saveUnifiedDocument } from '../docintel/unifiedStore.js';
import { indexChunks } from './vectorService.js';
import {
  appendDocuments,
  getDocument,
  deleteDocument,
  findIndexedDocument,
} from './documentsStore.js';
import { discoverModels } from './modelRouter.js';
import { keepOriginal } from '../docintel/originals.js';
import { explainUnsupported } from '../docintel/formats.js';
import {
  isSupportedChatImage,
  prepareImageAttachment,
  saveImageAttachment,
} from './imageAttachmentService.js';
import { ocrImageBuffer } from '../docintel/ocr.js';

// Bound overlapping parse/embedding work and queued requests.
let active = 0;
const waiting = [];
function acquire(signal) {
  signal?.throwIfAborted();
  if (active < 2) {
    active++;
    return Promise.resolve();
  }
  if (waiting.length >= 8)
    throw new ValidationError('Document processing is busy. Try again shortly.');
  return new Promise((resolve, reject) => {
    const entry = {
      resolve: () => {
        signal?.removeEventListener('abort', abort);
        active++;
        resolve();
      },
    };
    const abort = () => {
      const i = waiting.indexOf(entry);
      if (i >= 0) waiting.splice(i, 1);
      reject(signal.reason);
    };
    waiting.push(entry);
    signal?.addEventListener('abort', abort, { once: true });
  });
}
function release() {
  active--;
  waiting.shift()?.resolve();
}

/**
 * OPS-02: takes both ingestion slots so no upload writes SQLite structure or LanceDB vectors while
 * a backup copies them. Waits for running ingestion to finish; returns the function that releases.
 */
export async function holdIngestion() {
  await acquire();
  try {
    await acquire();
  } catch (error) {
    release();
    throw error;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    release();
    release();
  };
}

/** Streamed SHA-256: identifies unchanged re-uploads without reading the file into memory. */
export function hashFile(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    createReadStream(filePath)
      .on('error', reject)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')));
  });
}

const MAX_ATTACHMENT_DOCUMENTS = 20;

export async function indexDocumentFiles(
  files,
  userId,
  {
    purpose = 'knowledge',
    workspaceId = null,
    signal,
    onProgress,
    cleanupFiles = false,
    usePyWorker = true,
    chunkStrategy,
    chunkSize,
    chunkOverlap,
    parentChunkSize,
    childChunkSize,
  } = {},
) {
  const documents = [],
    skipped = [],
    warnings = [];
  // Archives expand in place into their members; their temporary folders go at the end.
  const work = [...files];
  const extracted = [];
  let acquired = false;
  try {
    if (!['knowledge', 'attachment', 'workspace'].includes(purpose))
      throw new ValidationError('Invalid upload purpose.');
    await acquire(signal);
    acquired = true;
    for (let index = 0; index < work.length; index++) {
      const original = work[index];
      signal?.throwIfAborted();
      let documentId;
      let previousDocumentId;
      let stored = false;
      try {
        const name = sanitizeDocumentName(original.originalname);
        if (isArchive(name)) {
          if (original.archive)
            throw new ValidationError('Archives inside an archive are not opened.');
          onProgress?.({
            completed: documents.length + skipped.length,
            total: work.length,
            name,
            status: 'extracting',
          });
          const opened = await expandArchive({ ...original, originalname: name }, { signal });
          extracted.push(opened.dir);
          work.splice(index + 1, 0, ...opened.members);
          for (const message of opened.warnings) warnings.push({ name, message });
          continue;
        }
        if (purpose === 'attachment' && documents.length >= MAX_ATTACHMENT_DOCUMENTS)
          throw new ValidationError(
            `Attach at most ${MAX_ATTACHMENT_DOCUMENTS} files to one message. Upload large archives in the Knowledge tab.`,
          );
        if (purpose === 'attachment' && isSupportedChatImage(name)) {
          const image = await prepareImageAttachment({ ...original, originalname: name });
          let installed = [];
          let ollamaReachable = true;
          try {
            installed = await discoverModels();
          } catch {
            ollamaReachable = false;
          }
          const hasVision = installed.some(
            (model) =>
              model.capabilities.includes('vision') && model.capabilities.includes('completion'),
          );
          signal?.throwIfAborted();
          documentId = randomUUID();
          if (hasVision) {
            const doc = {
              id: documentId,
              name,
              size: image.bytes.length,
              mimeType: image.mimeType,
              purpose,
              scope: purpose,
              workspaceId: null,
              kind: 'image',
              mediaType: 'image',
              width: image.width,
              height: image.height,
              status: 'ready',
              createdAt: new Date().toISOString(),
            };
            await appendDocuments([doc], userId);
            stored = true;
            saveImageAttachment(documentId, image);
            signal?.throwIfAborted();
            documents.push(doc);
            onProgress?.({
              completed: documents.length + skipped.length,
              total: work.length,
              name,
              status: 'processed',
            });
            continue;
          }

          // No local vision model installed (or Ollama offline): fall back to local offline OCR
          // so pasted/uploaded screenshots containing text, tables, or errors still work.
          const ocrResult = await ocrImageBuffer(image.bytes, { langDir: config.ocrDir }).catch(
            () => ({ text: '', confidence: 0, available: false }),
          );
          if (!ocrResult.text) {
            throw new ValidationError(
              ollamaReachable
                ? 'No installed local vision model was found and no readable text was detected in this image. Install a vision model (such as qwen3.5 or gemma3) in Ollama.'
                : 'Image understanding requires a running Ollama vision model (or readable text for offline OCR). Start Ollama and try again.',
            );
          }
          const ocrText = ocrResult.text;
          const ocrDoc = {
            id: documentId,
            name,
            size: image.bytes.length,
            mimeType: image.mimeType,
            purpose,
            scope: purpose,
            workspaceId: null,
            kind: 'document',
            mediaType: 'image',
            ocrFallback: true,
            width: image.width,
            height: image.height,
            characters: ocrText.length,
            chunks: 1,
            keywordOnly: true,
            status: 'ready',
            createdAt: new Date().toISOString(),
          };
          await appendDocuments([ocrDoc], userId);
          stored = true;
          saveDocumentStructure(userId, documentId, {
            chunks: [{ index: 0, text: ocrText, section: 'Image OCR Text', page: 1 }],
            tables: [],
          });
          warnings.push({
            name,
            message: 'No vision model installed — extracted text from the image using local offline OCR.',
          });
          documents.push(ocrDoc);
          onProgress?.({
            completed: documents.length + skipped.length,
            total: work.length,
            name,
            status: 'processed',
          });
          continue;
        }
        if (!isSupportedDocument(name)) {
          // A clear reason and what to do instead (formats.js) — never a crash or a silent skip.
          throw new ValidationError(
            /\.(png|jpe?g|gif|webp|bmp|webm|mp4)$/i.test(name)
              ? 'Images and videos cannot be indexed as text documents. Use screen sharing with a compatible local vision model.'
              : explainUnsupported(name),
          );
        }
        const stat = await fs.stat(original.path);
        if (!stat.isFile() || stat.size > config.maxFileSize)
          throw new ValidationError('File is larger than the allowed upload size.');
        const mimeType = validateDocumentMime(name, original.mimetype);
        const file = { ...original, originalname: name };
        // Incremental indexing: an identical file already indexed in the same place is reused,
        // and a changed file at the same folder path replaces its previous index.
        const contentHash = await hashFile(original.path);
        if (purpose !== 'attachment' && !original.documentId) {
          const existing = findIndexedDocument(userId, {
            purpose,
            workspaceId,
            name,
            relativePath: original.relativePath,
          });
          if (existing?.contentHash === contentHash && existing.status !== 'failed') {
            documents.push({ ...existing, unchanged: true });
            onProgress?.({
              completed: documents.length + skipped.length,
              total: work.length,
              name,
              status: 'processed',
            });
            continue;
          }
          if (existing && original.relativePath) original.documentId = existing.id;
        }
        onProgress?.({
          completed: documents.length + skipped.length,
          total: work.length,
          name,
          status: 'extracting',
        });
        const prepared = await prepareDocument(file, {
          chunkStrategy,
          chunkSize,
          chunkOverlap,
          parentChunkSize,
          childChunkSize,
        });
        let pyResult = null;
        if (usePyWorker !== false && process.env.CHANAKYA_PYWORKER_ENABLED !== 'false') {
          try {
            const parsedPy = await pyWorker.parseDocument(original.path, {
              ext: path.extname(name).replace(/^\./, '').toLowerCase(),
              signal,
              timeoutMs: 25_000,
            });
            if (parsedPy && parsedPy.extractionMethod !== 'unavailable') {
              pyResult = parsedPy;
            }
          } catch {
            // Transparent fallback to pure-Node parser when Python worker or optional libs are absent
          }
        }
        const { text, tables } = prepared;
        let { chunks } = prepared;
        signal?.throwIfAborted();
        if (!chunks.length) throw new ValidationError('No extractable text was found.');
        const rowCount = tables.reduce((n, t) => n + t.rows.length, 0);
        // Large workbooks: every row is stored below (exact lookup, filters, totals, FTS5);
        // their row chunks only feed semantic search, so an even sample is kept.
        if (tables.length && chunks.length > MAX_CHUNKS)
          chunks = sampleEvenly(chunks.length, MAX_CHUNKS).map((i) => chunks[i]);
        if (chunks.length > MAX_STORED_CHUNKS)
          throw new ValidationError('Document is too large to index safely.');
        // Long text documents: every chunk is keyword-searchable, a sample is embedded.
        const embedIndexes =
          chunks.length > MAX_CHUNKS ? sampleEvenly(chunks.length, MAX_CHUNKS) : null;
        if (prepared.chunks.length > MAX_CHUNKS)
          warnings.push({
            name,
            message: rowCount
              ? `All ${rowCount.toLocaleString('en-IN')} rows are indexed for exact search and calculations; semantic search uses a representative sample.`
              : 'All text is indexed for keyword search; semantic search uses a representative sample of this long document.',
          });
        // Reindex into a fresh staging identity. The previous usable index
        // remains available through extraction, embedding and cancellation.
        documentId = randomUUID();
        if (original.documentId) {
          const existing = getDocument(original.documentId, userId);
          if (!existing || existing.purpose !== purpose || existing.workspaceId !== workspaceId)
            throw new ValidationError('Document not found in this workspace.');
          previousDocumentId = existing.id;
        }
        const structureStats = saveDocumentStructure({
          documentId,
          userId,
          filename: name,
          tables,
          chunks,
          chunkRecords:
            prepared.chunkRecords?.length === chunks.length ? prepared.chunkRecords : undefined,
          parentChunks: prepared.parentChunks,
        });
        stored = true;
        let keywordOnly = false;
        onProgress?.({
          completed: documents.length + skipped.length,
          total: work.length,
          name,
          status: 'indexing',
        });
        try {
          // Embedding time grows with the number of chunks (up to MAX_CHUNKS).
          const embedTimeout = AbortSignal.timeout(Math.max(30_000, chunks.length * 60));
          const embedSignal = signal ? AbortSignal.any([signal, embedTimeout]) : embedTimeout;
          await indexChunks(
            {
              documentId,
              filename: name,
              chunks: embedIndexes ? embedIndexes.map((i) => chunks[i]) : chunks,
              chunkIndexes: embedIndexes || undefined,
            },
            userId,
            { signal: embedSignal },
          );
        } catch (error) {
          signal?.throwIfAborted();
          keywordOnly = true;
          warnings.push({
            name,
            message:
              'Ready for keyword search. Semantic search is unavailable until the local embedding model is running.',
          });
          console.warn('[documents] semantic indexing unavailable:', error.message);
        }
        const doc = {
          id: documentId,
          name,
          size: stat.size,
          mimeType,
          purpose,
          scope: purpose,
          workspaceId,
          status: keywordOnly ? 'keyword-ready' : 'ready',
          keywordOnly,
          characters: text.length,
          chunks: chunks.length,
          sheets: tables.length,
          rows: rowCount,
          ...(prepared.profile ? { profile: prepared.profile } : {}),
          ...(prepared.chunkStrategy ? { chunkStrategy: prepared.chunkStrategy } : {}),
          ...(prepared.parentChunks?.length ? { parentChunks: prepared.parentChunks.length } : {}),
          ...(structureStats?.entities ? { entities: structureStats.entities } : {}),
          ...(structureStats?.relations ? { relations: structureStats.relations } : {}),
          relativePath: original.relativePath || undefined,
          folder: original.relativePath?.includes('/')
            ? original.relativePath.slice(0, original.relativePath.lastIndexOf('/'))
            : undefined,
          archive: original.archive || undefined,
          contentHash,
          createdAt: new Date().toISOString(),
        };
        signal?.throwIfAborted();
        await appendDocuments([doc], userId);
        signal?.throwIfAborted();
        try {
          const db = getDb();
          const prevVersions = previousDocumentId
            ? listDocumentVersions(db, userId, previousDocumentId)
            : [];
          const nextVersion = prevVersions.length
            ? Math.max(...prevVersions.map((v) => v.versionNumber || 1)) + 1
            : 1;
          const unified = buildUnifiedDocument({
            parsed: prepared,
            pyResult,
            fileInfo: {
              originalFilename: name,
              originalLocation: doc.relativePath || original.path,
              checksumSha256: contentHash,
              uploadTimestamp: doc.createdAt,
            },
            scope: {
              documentId,
              versionNumber: nextVersion,
              workspaceId,
              conversationId: original.conversationId || null,
              ownerId: userId,
            },
          });
          saveUnifiedDocument(db, unified);
          doc.versionId = unified.versionId;
          doc.versionNumber = unified.versionNumber;
          doc.extractionMethod = unified.extractionMethod;
        } catch (unifiedError) {
          console.warn('[documents] unified IR persistence warning:', unifiedError.message);
        }
        // Read-only copy for exact sheet rows, formulas, conversions and edits (Document Intelligence).
        await keepOriginal(userId, doc, original.path);
        documents.push(doc);
        if (previousDocumentId) {
          // A fully usable replacement exists before the old index retires.
          // A cleanup error must not roll back the successful replacement.
          try {
            await deleteDocument(previousDocumentId, userId);
          } catch (error) {
            console.warn('[documents] previous index cleanup failed:', error.message);
          }
        }
      } catch (error) {
        if (stored) await deleteDocument(documentId, userId);
        signal?.throwIfAborted();
        skipped.push({
          // Archive members are named by their path inside the archive.
          name: (original.archive
            ? String(original.relativePath)
            : String(original.originalname || 'File')
                .split(/[\\/]/)
                .at(-1)
          ).slice(0, 255),
          reason:
            error instanceof ValidationError
              ? error.message
              : 'The document could not be read. It may be damaged or encrypted.',
        });
        if (!(error instanceof ValidationError))
          console.error('[documents] extraction failed:', error.message);
      }
      onProgress?.({
        completed: documents.length + skipped.length,
        total: work.length,
        status: 'processed',
      });
    }
    return { documents, skipped, warnings };
  } catch (error) {
    if (signal?.aborted && purpose === 'attachment') {
      for (const document of documents) await deleteDocument(document.id, userId);
    }
    throw error;
  } finally {
    if (acquired) release();
    if (cleanupFiles)
      await Promise.all(files.map((f) => fs.rm(f.path, { force: true }).catch(() => {})));
    await Promise.all(
      extracted.map((dir) => fs.rm(dir, { recursive: true, force: true }).catch(() => {})),
    );
  }
}

export async function ingestWorkspaceFile(file, userId, options = {}) {
  return indexDocumentFiles([file], userId, {
    ...options,
    purpose: 'workspace',
    cleanupFiles: false,
  });
}
