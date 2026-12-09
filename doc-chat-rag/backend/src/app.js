import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { config } from './config.js';
import { uploadRouter } from './routes/upload.js';
import { chatRouter } from './routes/chat.js';
import { modelsRouter } from './routes/models.js';
import { historyRouter } from './routes/history.js';
import { documentsRouter } from './routes/documents.js';
import { workspaceRouter } from './routes/workspaces.js';
import { authRouter } from './routes/auth.js';
import { orgDataRouter } from './routes/orgData.js';
import { memoryRouter } from './routes/memory.js';
import { statsRouter } from './routes/stats.js';
import { backupRouter } from './routes/backups.js';
import { fileAgentRouter } from './routes/fileAgent.js';
import { transcribeRouter } from './routes/transcribe.js';
import { translateRouter } from './routes/translate.js';
import { promptsRouter } from './routes/prompts.js';
import { orchestrationRouter } from './routes/orchestration.js';
import { licenseRouter } from './routes/license.js';
import { auditRouter } from './routes/audit.js';
import { createDocIntelRouter } from './routes/docintel.js';
import {
  docintelDeps,
  jobs as docintelJobs,
  results as docintelResults,
} from './docintel/runtime.js';
import { routeChatModel } from './services/modelRouter.js';
import { getPublicLicenseSummary } from './services/licenseService.js';
import { apiLimiter, askLimiter } from './middleware/rateLimiter.js';
import { isAllowedHost, isAllowedOrigin } from './middleware/localOrigin.js';
import { requireLicense } from './middleware/license.js';

export const app = express();
app.disable('x-powered-by');
if (config.network.trustProxy !== false) {
  app.set('trust proxy', config.network.trustProxy);
}

app.use((request, response, next) => {
  request.id = randomUUID();
  response.setHeader('X-Request-Id', request.id);
  next();
});

app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:', 'blob:'],
        mediaSrc: ["'self'", 'blob:'],
        fontSrc: ["'self'", 'data:'],
        connectSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
        upgradeInsecureRequests: config.network.httpsOnly ? [] : null,
      },
    },
    hsts: config.network.httpsOnly ? { maxAge: 31536000, includeSubDomains: false } : false,
    xFrameOptions: { action: 'deny' },
    crossOriginResourcePolicy: false,
    crossOriginOpenerPolicy: false,
  }),
);

app.use((request, response, next) => {
  const hostAllowed = isAllowedHost(request.headers.host, config.network);
  const originAllowed = isAllowedOrigin(request.headers.origin, {
    ...config.network,
    frontendOrigin: config.frontendOrigin,
    desktop: false,
    localPort: request.socket?.localPort || config.port,
    requestHost: request.headers.host,
  });
  if (!hostAllowed || !originAllowed) {
    return response.status(403).json({
      error:
        config.network.deployMode === 'lan'
          ? 'This host or browser origin is not allowed by the LAN server policy.'
          : 'This browser origin is not allowed to access the local API.',
    });
  }
  next();
});

app.use(
  cors((request, callback) => {
    const origin = request.headers.origin;
    const allowed =
      !origin ||
      isAllowedOrigin(origin, {
        ...config.network,
        frontendOrigin: config.frontendOrigin,
        desktop: false,
        localPort: request.socket?.localPort || config.port,
        requestHost: request.headers.host,
      });
    callback(null, {
      origin: allowed,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Authorization', 'Content-Type', 'X-Request-Id', 'X-Chunk-Sha256'],
      credentials: true,
    });
  }),
);

app.use(express.json({ limit: '10mb' }));

// Enterprise privacy & cache hardening: prevent browser disk caching of private API responses.
app.use('/api', apiLimiter, (_request, response, next) => {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('Pragma', 'no-cache');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  next();
});

app.get('/api/health', (_request, response) =>
  response.json({
    status: 'ok',
    deployMode: config.network.deployMode,
    localOnly: config.network.deployMode === 'local',
    modules: ['chat', 'rag', 'docintel', 'memory', 'translator'],
    license: getPublicLicenseSummary(),
  }),
);

// Core auth, license, audit & admin operational endpoints stay accessible even if a license expires
// so administrators can always sign in, verify audit trails, back up data, and install a renewed license.
app.use('/api/auth', authRouter);
app.use('/api/org-data', requireLicense('chat'), askLimiter, orgDataRouter); // organization HR records (orgdata/); off unless orgdata.json exists
app.use('/api/license', licenseRouter);
app.use('/api/audit', auditRouter);
app.use('/api/backups', backupRouter);
app.use('/api/models', modelsRouter);
app.use('/api/history', historyRouter);
app.use('/api/stats', statsRouter);

// Licensed AI feature modules
app.use('/api/upload', requireLicense('rag'), uploadRouter);
app.use('/api/chat', requireLicense('chat'), askLimiter, chatRouter);
app.use('/api/documents', requireLicense('rag'), documentsRouter);
app.use('/api/workspaces', requireLicense('rag'), workspaceRouter);
app.use('/api/memory', requireLicense('memory'), memoryRouter);
app.use('/api/file-agent', requireLicense('docintel'), fileAgentRouter);
// Voice input: a WAV recording in, text out, using Windows' on-device speech recognition.
app.use('/api/transcribe', requireLicense('chat'), transcribeRouter);
// Local Translator (text + document translation & doc generation via IndicTrans2 / Ollama fallback).
app.use('/api/translate', requireLicense('translator'), translateRouter);
// Prompt Generator (multi-platform structured prompt builder, templates, history, categories, file extraction).
app.use('/api/prompts', requireLicense('chat'), promptsRouter);
// Adaptive multi-model orchestration diagnostics (read-only: config, registry, dry-run analysis, telemetry).
app.use('/api/orchestration', requireLicense('chat'), orchestrationRouter);
app.use(
  '/api/docintel',
  requireLicense('docintel'),
  createDocIntelRouter({
    makeDeps: (request) =>
      docintelDeps({
        resolveRouting: () => routeChatModel({ userId: request.userId, hasAttachments: true }),
      }),
    jobs: docintelJobs,
    results: docintelResults,
  }),
);

app.use('/ocr', express.static(config.ocrDir));
app.use(express.static(config.frontendDist));

app.use((request, response, next) => {
  if (request.method !== 'GET' || request.path.startsWith('/api/')) return next();
  response.sendFile(path.join(config.frontendDist, 'index.html'), (error) => error && next());
});

app.use('/api', (_request, response) => {
  response.status(404).json({ error: 'Not found.' });
});

app.use((error, request, response, _next) => {
  console.error(`[${request.id || '-'}]`, error);
  if (error.code === 'LIMIT_FILE_SIZE') {
    return response.status(413).json({ error: 'File is larger than the allowed upload size.' });
  }
  if (error.code === 'LIMIT_FILE_COUNT') {
    return response.status(413).json({
      error: 'That folder has more than 500 files — upload it in smaller batches.',
    });
  }
  if (Number.isInteger(error.status) && error.status >= 400 && error.status < 500) {
    return response.status(error.status).json({ error: error.message });
  }
  response.status(500).json({ error: 'Unexpected local server error.' });
});
