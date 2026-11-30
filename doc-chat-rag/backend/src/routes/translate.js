import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import multer from 'multer';
import { config } from '../config.js';
import { requireAuth } from '../middleware/auth.js';
import { translateLimiter } from '../middleware/rateLimiter.js';
import { requireEnum, requireString, ValidationError } from '../lib/validate.js';
import { executionRequestSignal } from '../lib/requestSignal.js';
import { LANGUAGE_CODES, LANGUAGES, AUTO } from '../services/languageRegistry.js';
import { detectLanguage } from '../services/languageDetect.js';
import {
  ollamaFallbackEnabled,
  translateWithEngine,
  TranslationError,
} from '../services/translationService.js';
import { getIndicTransStatus } from '../services/indictransProcess.js';
import { getHardwareProfile } from '../services/gpuProfile.js';
import {
  generateTranslatedDocument,
  TRANSLATE_OUTPUT_FORMATS,
  translateUploadedFile,
} from '../services/documentTranslationService.js';
import { FORMATS } from '../docintel/formats.js';

const SOURCE_LANGUAGE_CODES = [...LANGUAGE_CODES, AUTO];
const EXPORT_FORMATS = TRANSLATE_OUTPUT_FORMATS.filter((f) => f !== 'auto');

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
      `translate-${Date.now()}-${randomUUID()}${path.extname(file.originalname || '').toLowerCase()}`,
    ),
});

const uploadDoc = multer({
  storage,
  limits: { fileSize: config.maxFileSize, files: 1, fields: 10 },
});

export const translateRouter = Router();

/**
 * GET /api/translate/status
 * Reports live local engine status, supported languages, and supported document formats.
 */
translateRouter.get('/status', requireAuth, async (_request, response) => {
  const [indictrans, hardware] = await Promise.all([
    getIndicTransStatus(),
    getHardwareProfile().catch(() => null),
  ]);
  const fallback = ollamaFallbackEnabled();
  const primaryGpu = hardware?.gpus?.[0] || null;
  return response.json({
    activeEngine: indictrans.ready ? 'indictrans2' : fallback ? 'ollama' : 'unavailable',
    indictrans,
    ollamaFallback: fallback,
    hardware: hardware
      ? {
          adapterDetected: hardware.adapterDetected,
          gpuName: primaryGpu?.name || null,
          vramMiB: primaryGpu?.vramMiB || 0,
          acceleration: hardware.acceleration,
        }
      : null,
    languages: Object.entries(LANGUAGES).map(([code, meta]) => ({ code, ...meta })),
    supportedUploadFormats: Object.keys(FORMATS),
    supportedOutputFormats: TRANSLATE_OUTPUT_FORMATS,
    limits: {
      maxTextChars: config.translate.maxChars,
      maxDocChars: config.translate.docMaxChars,
      maxFileSizeBytes: config.maxFileSize,
    },
  });
});

/**
 * POST /api/translate
 * Body: { text, sourceLanguage, targetLanguage, outputFormat? }
 * Success: { translation, sourceLanguage, targetLanguage, engine, outputs? }
 */
translateRouter.post('/', requireAuth, translateLimiter, async (request, response, next) => {
  const startedAt = Date.now();
  const signal = executionRequestSignal(request, response);
  try {
    const body = request.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new ValidationError('Request body must be a JSON object.');
    }

    const requestedSource = requireEnum(
      body.sourceLanguage,
      'sourceLanguage',
      SOURCE_LANGUAGE_CODES,
    );
    const targetLanguage = requireEnum(body.targetLanguage, 'targetLanguage', LANGUAGE_CODES);
    const text = requireString(body.text, 'text', {
      min: 1,
      max: config.translate.maxChars,
    });
    const outputFormat =
      body.outputFormat && body.outputFormat !== 'none'
        ? requireEnum(String(body.outputFormat).toLowerCase(), 'outputFormat', EXPORT_FORMATS)
        : null;

    let sourceLanguage = requestedSource;
    if (requestedSource === AUTO) {
      const detected = detectLanguage(text);
      if (!detected.language) {
        throw new ValidationError(
          'Could not confidently detect the source language. Please select it manually.',
        );
      }
      sourceLanguage = detected.language;
    }

    let translation = text;
    let engine = 'noop';
    if (sourceLanguage !== targetLanguage) {
      const result = await translateWithEngine({
        text,
        sourceLanguage,
        targetLanguage,
        userId: request.userId,
        signal,
      });
      translation = result.translation;
      engine = result.engine;
    }

    let outputs = [];
    let notes = [];
    if (outputFormat) {
      const gen = await generateTranslatedDocument({
        userId: request.userId,
        title: `Translation (${LANGUAGES[targetLanguage]?.label || targetLanguage})`,
        translatedText: translation,
        format: outputFormat,
        targetLanguage,
        sourceFileName: 'translated-text',
        signal,
      });
      outputs = gen.outputs;
      notes = gen.notes;
    }

    const durationMs = Date.now() - startedAt;
    console.log(
      `[${request.id || '-'}] [translate] source=${sourceLanguage} target=${targetLanguage} ` +
        `chars=${text.length} durationMs=${durationMs} engine=${engine}${outputFormat ? ` doc=${outputFormat}` : ''}`,
    );

    return response.json({
      translation,
      sourceLanguage,
      targetLanguage,
      engine,
      ...(outputs.length ? { outputs, notes } : {}),
    });
  } catch (error) {
    if (error instanceof TranslationError) {
      console.error(`[${request.id || '-'}] [translate] ${error.detail || error.message}`);
      return response.status(error.status).json({ error: error.message });
    }
    return next(error);
  }
});

/**
 * POST /api/translate/document
 * Multipart upload: document (file), sourceLanguage, targetLanguage, outputFormat ('auto'|'docx'|'pdf'|'xlsx'|'pptx'|'md'|'txt'|'html'|'csv'|'json'), stream ('true'|'false')
 * Streams NDJSON progress events when stream=true, then sends { type: 'done', result } with
 * translated text preview AND generated downloadable document metadata.
 */
translateRouter.post(
  '/document',
  requireAuth,
  translateLimiter,
  uploadDoc.single('document'),
  async (request, response, next) => {
    const file = request.file;
    const startedAt = Date.now();
    const wantStream =
      String(request.body?.stream || '').toLowerCase() === 'true' ||
      String(request.headers.accept || '').includes('application/x-ndjson');
    const signal = executionRequestSignal(request, response);
    let headersSentAsStream = false;

    const sendEvent = (event) => {
      if (!headersSentAsStream || response.writableEnded) return;
      response.write(`${JSON.stringify(event)}\n`);
    };

    try {
      if (!file) {
        throw new ValidationError('Upload a document to translate.');
      }

      const sourceLanguage = requireEnum(
        request.body?.sourceLanguage || AUTO,
        'sourceLanguage',
        SOURCE_LANGUAGE_CODES,
      );
      const targetLanguage = requireEnum(
        request.body?.targetLanguage,
        'targetLanguage',
        LANGUAGE_CODES,
      );
      const outputFormat = requireEnum(
        String(request.body?.outputFormat || 'auto').toLowerCase(),
        'outputFormat',
        TRANSLATE_OUTPUT_FORMATS,
      );

      if (wantStream) {
        response.status(200);
        response.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
        response.setHeader('Cache-Control', 'no-cache, no-transform');
        response.setHeader('X-Accel-Buffering', 'no');
        headersSentAsStream = true;
      }

      const result = await translateUploadedFile({
        filePath: file.path,
        originalName: file.originalname,
        mimeType: file.mimetype,
        sourceLanguage,
        targetLanguage,
        outputFormat,
        userId: request.userId,
        signal,
        onProgress: (progress) => {
          sendEvent({ type: 'progress', ...progress });
        },
      });

      const durationMs = Date.now() - startedAt;
      console.log(
        `[${request.id || '-'}] [translate-doc] source=${result.sourceLanguage} target=${result.targetLanguage} ` +
          `chars=${result.stats.sourceChars} format=${result.outputFormat} durationMs=${durationMs} engine=${result.engine}`,
      );

      if (headersSentAsStream) {
        sendEvent({ type: 'done', result });
        response.end();
        return;
      }
      return response.json(result);
    } catch (error) {
      if (signal.aborted) {
        if (headersSentAsStream && !response.writableEnded) response.end();
        return;
      }
      const status =
        error instanceof TranslationError || error instanceof ValidationError
          ? error.status || 400
          : 500;
      const safeMessage =
        error instanceof TranslationError || error instanceof ValidationError
          ? error.message
          : 'Document translation failed. Check that the local server is running and try again.';
      console.error(
        `[${request.id || '-'}] [translate-doc] ${error.detail || error.message || error}`,
      );

      if (headersSentAsStream) {
        sendEvent({ type: 'error', error: safeMessage, status });
        if (!response.writableEnded) response.end();
        return;
      }
      if (error instanceof TranslationError) {
        return response.status(error.status).json({ error: error.message });
      }
      return next(error);
    } finally {
      if (file?.path) {
        await fs.rm(file.path, { force: true }).catch(() => {});
      }
    }
  },
);

/**
 * POST /api/translate/export
 * Generates a downloadable document in another format from already-translated text/blocks/sheets.
 */
translateRouter.post('/export', requireAuth, translateLimiter, async (request, response, next) => {
  const signal = executionRequestSignal(request, response);
  try {
    const body = request.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new ValidationError('Request body must be a JSON object.');
    }
    const format = requireEnum(
      String(body.format || 'docx').toLowerCase(),
      'format',
      EXPORT_FORMATS,
    );
    const targetLanguage = body.targetLanguage
      ? requireEnum(body.targetLanguage, 'targetLanguage', LANGUAGE_CODES)
      : 'eng_Latn';
    const translatedText = typeof body.translatedText === 'string' ? body.translatedText : '';
    const blocks = Array.isArray(body.blocks) ? body.blocks : null;
    const sheets = Array.isArray(body.sheets) ? body.sheets : null;

    if (!translatedText.trim() && (!blocks || !blocks.length) && (!sheets || !sheets.length)) {
      throw new ValidationError('There is no translated content to export.');
    }

    const gen = await generateTranslatedDocument({
      userId: request.userId,
      title: typeof body.title === 'string' ? body.title.slice(0, 180) : undefined,
      translatedText,
      blocks,
      sheets,
      format,
      targetLanguage,
      sourceFileName:
        typeof body.sourceFileName === 'string' && body.sourceFileName.trim()
          ? body.sourceFileName
          : 'translation',
      signal,
    });

    return response.status(201).json(gen);
  } catch (error) {
    return next(error);
  }
});
