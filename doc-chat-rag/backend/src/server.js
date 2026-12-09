import './lib/restoreOnStartup.js'; // first: a staged restore is applied before the database opens
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app } from './app.js';
import { config } from './config.js';
import { getDb } from './db/connection.js';
import { pruneOrphanDocumentStructure } from './docqa/structuredStore.js';
import { recoverIngestionJobs } from './services/ingestionQueue.js';
import { jobs as docintelJobs } from './docintel/runtime.js';
import { recordOwnPid, clearOwnPid } from './lib/portGuard.js';
import { ensureIndicTransRunning, stopOwnedIndicTrans } from './services/indictransProcess.js';
import { logStartupDiagnostics, logDatabaseInitialized } from './lib/storageDiagnostics.js';
import { getHardwareProfile } from './services/gpuProfile.js';
import { listLoadedModels } from './services/ollamaService.js';
import { discoverModels } from './services/modelRouter.js';
import { getModelRegistry } from './orchestration/modelRegistry.js';
import { getLicenseStatus } from './services/licenseService.js';
import { recordAuditEvent } from './services/auditService.js';

logStartupDiagnostics();

getDb();
logDatabaseInitialized();

try {
  const removed = pruneOrphanDocumentStructure();
  const total = Object.values(removed).reduce((sum, n) => sum + n, 0);
  if (total) console.log(`[storage] Removed ${total} orphaned document index rows:`, removed);
} catch (error) {
  console.warn('[storage] Orphaned document index cleanup skipped:', error.message);
}

try {
  const uploads = recoverIngestionJobs();
  const documents = docintelJobs.recover();
  if (uploads || documents)
    console.log(
      `[jobs] Marked interrupted after restart: ${uploads} upload, ${documents} document`,
    );
} catch (error) {
  console.warn('[jobs] Interrupted job recovery skipped:', error.message);
}

const port = config.port;
const pidFilePath = path.join(path.dirname(config.dbFile), '.dev-server.pid');

const server = app.listen(port, config.host, () => {
  recordOwnPid(pidFilePath);
  const actualPort = server.address().port;
  const license = getLicenseStatus();
  console.log(
    `Chanakya Doc Intel + Chat + RAG + Translator server running on http://${config.host}:${actualPort} (mode=${config.network.deployMode})`,
  );
  if (config.network.deployMode === 'lan') {
    const lanIps = Object.values(os.networkInterfaces() || {})
      .flat()
      .filter((entry) => entry && !entry.internal && entry.family === 'IPv4')
      .map((entry) => `http://${entry.address}:${actualPort}`);
    if (lanIps.length) {
      console.log(`[network] Office LAN endpoints: ${lanIps.join(', ')}`);
    }
    if (config.network.trustProxy !== false) {
      console.log(`[network] Reverse-proxy trust enabled: ${String(config.network.trustProxy)}`);
    }
  }
  console.log(
    `[license] Enforcement=${license.enforcement} | Status=${license.status}${license.customer ? ` | Customer="${license.customer}" (${license.tier})` : ''} | MachineID=${license.machineId}`,
  );
  if (license.warning) {
    console.warn(`[license] Warning: ${license.warning}`);
  } else if (license.enforced && !license.valid) {
    console.warn(`[license] Strict enforcement active — ${license.reason}`);
  }
  recordAuditEvent({
    category: 'system',
    action: 'SYSTEM_STARTUP',
    outcome: 'success',
    targetType: 'system',
    metadata: {
      deployMode: config.network.deployMode,
      host: config.host,
      port: actualPort,
      licenseEnforcement: license.enforcement,
      licenseStatus: license.status,
      licenseId: license.licenseId,
    },
  });
  console.log(
    `Chat models: discovered from local Ollama at run time${config.defaultModel ? ` (DEFAULT_MODEL=${config.defaultModel})` : ''} | Embed model: ${config.embeddingModel}`,
  );
  checkIndicTransHealth();
  getHardwareProfile({ residency: listLoadedModels })
    .then((hardware) => {
      console.log(
        `Automatic hardware: ${hardware.cpu.logicalCores} CPU threads, ${Math.round(hardware.memory.totalBytes / 1024 ** 3)} GB RAM, ${hardware.gpus.map((gpu) => gpu.name).join(', ') || 'CPU-safe mode'}; Ollama placement: ${hardware.acceleration.mode}.`,
      );
      // Warm model architecture metadata (layers & KV cache size) so the very first Chat, RAG
      // embedding, Document Intelligence, or Translator call gets automatic GPU layer offload.
      return discoverModels().catch(() => {});
    })
    .catch(() =>
      console.warn(
        'Hardware discovery is unavailable; conservative CPU-safe settings remain active.',
      ),
    );
  // Model registry: which installed model serves each routing role (never assumes a model is installed).
  getModelRegistry()
    .then(({ models, validation }) => {
      const roles = models
        .filter((m) => m.kind === 'generation')
        .map((m) => `${m.id.replace(/_model$/, '')}=${m.ollamaName ? m.label : 'missing'}`)
        .join(', ');
      console.log(`Model routing: ${roles} | embeddings: ${validation.activeEmbedding}${validation.activeEmbeddingInstalled ? '' : ' (not installed)'}`);
      for (const warning of validation.warnings) console.warn(`[models] ${warning}`);
    })
    .catch((error) => console.warn(`[models] Model registry check skipped: ${error.message}`));
});

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    console.error(
      `\nPort ${port} is already in use on ${config.host} — this backend cannot start.\n\n` +
        `Select a different port (set PORT in backend/.env) or close the existing server.\n`,
    );
    process.exitCode = 1;
    return;
  }
  console.error('Server failed to start:', error);
  process.exitCode = 1;
});

let shuttingDown = false;
function shutdown(signal) {
  import('./services/pyWorkerService.js').then((m) => m.pyWorker.shutdown()).catch(() => {});
  import('./orgdata/drivers.js').then((m) => m.closeAllConnections()).catch(() => {});
  if (shuttingDown) return;
  shuttingDown = true;
  lifecycle(`shutdown signal=${signal}`);
  console.log(`\n${signal} received — shutting down (releasing port ${port})...`);
  const forceExitTimer = setTimeout(() => {
    console.warn('Graceful shutdown timed out after 5s — forcing exit.');
    process.exit(1);
  }, 5000);
  forceExitTimer.unref();
  clearOwnPid(pidFilePath);
  stopOwnedIndicTrans();
  server.close((err) => {
    clearTimeout(forceExitTimer);
    if (err) {
      console.error('Error while closing server:', err);
      process.exit(1);
    }
    process.exit(0);
  });
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

const lifecycleLog = path.join(config.appDataPath, 'storage', 'logs', 'backend-lifecycle.log');
function lifecycle(line) {
  try {
    fs.mkdirSync(path.dirname(lifecycleLog), { recursive: true });
    fs.appendFileSync(lifecycleLog, `[${new Date().toISOString()}] pid=${process.pid} ${line}\n`);
  } catch {
    /* diagnostics never break the server */
  }
}
lifecycle(
  `start node=${process.version} args=${process.execArgv.join(' ') || '-'} rssMB=${Math.round(process.memoryUsage().rss / 1048576)}`,
);
process.on('exit', (code) =>
  lifecycle(
    `exit code=${code} reason=${shuttingDown ? 'shutdown' : 'exit'} rssMB=${Math.round(process.memoryUsage().rss / 1048576)}`,
  ),
);
process.on('warning', (warning) => lifecycle(`warning ${warning.name}: ${warning.message}`));

process.on('uncaughtException', (err) => {
  console.error('Uncaught exception:', err);
  lifecycle(`uncaughtException ${err?.stack || err}`);
  shutdown('uncaughtException');
});
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled promise rejection:', reason);
  lifecycle(`unhandledRejection ${reason?.stack || reason}`);
});

async function checkIndicTransHealth() {
  if (process.env.INDICTRANS_AUTOSTART === '0') return;
  const launch = await ensureIndicTransRunning();
  if (launch?.status === 'disabled' || launch?.status === 'not_configured') return;

  const pollIntervalMs = 5000;
  const maxWaitMs = 90_000;
  const deadline = Date.now() + maxWaitMs;
  let attempt = 0;

  while (Date.now() < deadline) {
    if (
      launch?.child &&
      (launch.child.exitCode !== null || launch.child.signalCode !== null)
    ) {
      console.warn(
        `[translate] IndicTrans2 process exited early (code=${launch.child.exitCode ?? launch.child.signalCode}) — Translator will use local Ollama fallback. See storage/indictrans.log.`,
      );
      return;
    }
    attempt += 1;
    try {
      const response = await fetch(`${config.translate.serviceUrl}/health`, {
        signal: AbortSignal.timeout(3000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = await response.json();
      console.log(
        `[translate] IndicTrans2 service reachable (device=${body.device}, models=${JSON.stringify(body.models_loaded)})`,
      );
      return;
    } catch (error) {
      if (
        launch?.child &&
        (launch.child.exitCode !== null || launch.child.signalCode !== null)
      ) {
        console.warn(
          `[translate] IndicTrans2 process exited early (code=${launch.child.exitCode ?? launch.child.signalCode}) — Translator will use local Ollama fallback. See storage/indictrans.log.`,
        );
        return;
      }
      if (Date.now() + pollIntervalMs >= deadline) {
        console.warn(
          `[translate] IndicTrans2 service not reachable at ${config.translate.serviceUrl} after ` +
            `${Math.round(maxWaitMs / 1000)}s — Translator will use local Ollama fallback until IndicTrans2 is set up. (${error.message})`,
        );
        return;
      }
      if (attempt === 1) {
        console.log(
          '[translate] Waiting for IndicTrans2 service to become reachable (loading models)...',
        );
      }
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }
  }
}
