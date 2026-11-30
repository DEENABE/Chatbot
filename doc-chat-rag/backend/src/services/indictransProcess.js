/**
 * @module services/indictransProcess
 * @description Best-effort auto-start for the local IndicTrans2 translation
 * microservice (indictrans-service/) — treated the same way this app treats
 * Ollama: a persistent local service that never blocks or fails backend boot.
 *
 * Search order (first folder that has app/main.py, models/ and a Python wins):
 *   1. INDICTRANS_SERVICE_DIR (explicit env override)
 *   2. ../indictrans-service next to backend/ (bundled inside doc-chat-rag/)
 *   3. ../translator next to backend/ (portable offline translator pack in doc-chat-rag/)
 *   4. ../../indictrans-service (parent monorepo checkout during local dev)
 *   5. <execDir>/translator & <execDir>/resources/translator
 *   6. <appDataPath>/translator
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { config } from '../config.js';

const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const pidFilePath = path.join(path.dirname(config.dbFile), '.indictrans-service.pid');
const logFilePath = path.join(path.dirname(config.dbFile), 'indictrans.log');
const MAX_LOG_BYTES = 5 * 1024 * 1024;
let ownedChild = null;

export function stopOwnedIndicTrans() {
  const child = ownedChild;
  if (!child || child.exitCode !== null) return;
  ownedChild = null;
  try {
    if (process.platform === 'win32' && Number.isSafeInteger(child.pid))
      execFileSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 5000,
      });
    else child.kill();
  } catch {
    child.kill();
  }
  try {
    if (fs.readFileSync(pidFilePath, 'utf8').trim() === String(child.pid))
      fs.unlinkSync(pidFilePath);
  } catch {
    /* No PID file or another owner. */
  }
}

const PYTHON_IN_SERVICE = {
  win32: ['python/python.exe', '.venv/Scripts/python.exe'],
  other: ['python/bin/python3', '.venv/bin/python'],
};

export function translatorCandidates({
  env = process.env,
  execPath = process.execPath,
  appDataPath = config.appDataPath,
  backendDir = backendRoot,
} = {}) {
  const list = [];
  if (env.INDICTRANS_SERVICE_DIR)
    list.push({ dir: env.INDICTRANS_SERVICE_DIR, source: 'INDICTRANS_SERVICE_DIR' });
  list.push({
    dir: path.resolve(backendDir, '..', 'indictrans-service'),
    source: 'bundle indictrans-service',
  });
  list.push({
    dir: path.resolve(backendDir, '..', 'translator'),
    source: 'bundle portable translator pack',
  });
  list.push({
    dir: path.resolve(backendDir, '..', '..', 'indictrans-service'),
    source: 'parent checkout indictrans-service',
  });
  if (execPath) {
    const exeDir = path.dirname(execPath);
    list.push({ dir: path.join(exeDir, 'translator'), source: 'next to the application' });
    list.push({
      dir: path.join(exeDir, 'resources', 'translator'),
      source: 'application resources',
    });
  }
  if (appDataPath)
    list.push({ dir: path.join(appDataPath, 'translator'), source: 'per-user data folder' });
  const seen = new Set();
  return list.filter(({ dir }) => {
    const key = path.resolve(dir).toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function locateTranslatorService({
  platform = process.platform,
  exists = fs.existsSync,
  ...candidateOptions
} = {}) {
  const pythons = platform === 'win32' ? PYTHON_IN_SERVICE.win32 : PYTHON_IN_SERVICE.other;
  const checked = [];
  for (const candidate of translatorCandidates(candidateOptions)) {
    const { dir } = candidate;
    const modelsDir = path.join(dir, 'models');
    if (!exists(path.join(dir, 'app', 'main.py'))) {
      checked.push({ ...candidate, missing: 'app/main.py' });
      continue;
    }
    if (!exists(modelsDir)) {
      checked.push({ ...candidate, missing: 'models' });
      continue;
    }
    const relative = pythons.find((item) => exists(path.join(dir, item)));
    if (!relative) {
      checked.push({ ...candidate, missing: 'python' });
      continue;
    }
    return {
      service: {
        ...candidate,
        pythonExe: path.join(dir, relative),
        bundledPython: relative.startsWith('python/'),
        modelsDir,
      },
      checked,
    };
  }
  return { service: null, checked };
}

function readEnvFileModelPath(dir, readFile) {
  try {
    const raw = readFile(path.join(dir, '.env'), 'utf8');
    const match = raw.match(/^\s*INDICTRANS_MODEL_PATH\s*=\s*(.+?)\s*$/m);
    if (!match) return null;
    return match[1].replace(/^['"]|['"]$/g, '').trim() || null;
  } catch {
    return null;
  }
}

export function planTranslatorLaunch(
  service,
  {
    serviceUrl = config.translate.serviceUrl,
    env = process.env,
    readFile = fs.readFileSync,
    exists = fs.existsSync,
  } = {},
) {
  const url = new URL(serviceUrl);
  const childEnv = { ...env };
  // Only honor .env's INDICTRANS_MODEL_PATH if it actually exists on THIS PC
  // (avoids stale drive letters like E:/... when a bundle is moved to D:/ or another PC).
  const envFilePath = readEnvFileModelPath(service.dir, readFile);
  const envFileValid =
    envFilePath &&
    exists(path.isAbsolute(envFilePath) ? envFilePath : path.resolve(service.dir, envFilePath));
  if (!childEnv.INDICTRANS_MODEL_PATH && !envFileValid) {
    childEnv.INDICTRANS_MODEL_PATH = service.modelsDir;
  }
  if (!childEnv.TRANSLATION_DEVICE) {
    childEnv.TRANSLATION_DEVICE = 'auto';
  }
  if (service.bundledPython) {
    childEnv.PYTHONNOUSERSITE = '1';
    childEnv.HF_HUB_OFFLINE = '1';
    childEnv.TRANSFORMERS_OFFLINE = '1';
  }
  return {
    command: service.pythonExe,
    args: ['-m', 'uvicorn', 'app.main:app', '--host', url.hostname, '--port', url.port || '8100'],
    cwd: service.dir,
    env: childEnv,
  };
}

async function probeIndicTrans(url, timeoutMs = 2000) {
  try {
    const response = await fetch(`${url}/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

function isPythonProcessAlive(pid) {
  if (!/^\d+$/.test(String(pid || ''))) return Promise.resolve(false);
  if (process.platform !== 'win32') return Promise.resolve(true);
  return new Promise((resolve) => {
    execFile(
      'tasklist.exe',
      ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'],
      { encoding: 'utf8', windowsHide: true, timeout: 3000 },
      (error, stdout) => {
        if (error) return resolve(false);
        resolve(/^"python\.exe"/i.test(String(stdout || '').trim()));
      },
    );
  });
}

function openServiceLog() {
  try {
    fs.mkdirSync(path.dirname(logFilePath), { recursive: true });
    try {
      if (fs.statSync(logFilePath).size > MAX_LOG_BYTES) fs.truncateSync(logFilePath, 0);
    } catch {
      /* No log yet. */
    }
    const fd = fs.openSync(logFilePath, 'a');
    fs.writeSync(fd, `\n[${new Date().toISOString()}] === translator starting ===\n`);
    return fd;
  } catch {
    return null;
  }
}

export async function getIndicTransStatus() {
  const serviceUrl = config.translate.serviceUrl;
  const health = await probeIndicTrans(serviceUrl, 1500);
  if (health) {
    return {
      reachable: true,
      ready: health.status === 'ok',
      status: health.status || 'ok',
      device: health.device || 'cpu',
      gpuName: health.gpu_name || null,
      modelDevices: health.model_devices || {},
      modelsLoaded: health.models_loaded || {},
      configured: true,
    };
  }
  const { service } = locateTranslatorService();
  let loading = false;
  try {
    const pid = fs.readFileSync(pidFilePath, 'utf8').trim();
    if (pid && (await isPythonProcessAlive(pid))) loading = true;
  } catch {
    /* ignore */
  }
  return {
    reachable: false,
    ready: false,
    status: loading ? 'loading' : service ? 'stopped' : 'not_installed',
    device: null,
    modelsLoaded: {},
    configured: Boolean(service),
  };
}

export async function ensureIndicTransRunning() {
  if (process.env.INDICTRANS_AUTOSTART === '0') return { status: 'disabled', child: null };
  const serviceUrl = config.translate.serviceUrl;
  if (await probeIndicTrans(serviceUrl)) return { status: 'already_running', child: null };

  let previousPid;
  try {
    previousPid = fs.readFileSync(pidFilePath, 'utf8').trim();
  } catch {
    /* no pid file yet */
  }
  if (previousPid && (await isPythonProcessAlive(previousPid))) {
    return { status: 'loading', child: null };
  }

  const { service, checked } = locateTranslatorService();
  if (!service) {
    console.warn(
      `[translate] IndicTrans2 models not installed locally — Translator will use local Ollama automatically. (Looked in: ${checked
        .map((item) => `${item.dir} [no ${item.missing}]`)
        .join('; ')})`,
    );
    return { status: 'not_configured', child: null };
  }

  const plan = planTranslatorLaunch(service, { serviceUrl });
  console.log(
    `[translate] Starting IndicTrans2 service from ${service.dir} (${service.source}${service.bundledPython ? ', bundled Python' : ''}; models take ~10s to load)...`,
  );

  const logFd = openServiceLog();
  const child = spawn(plan.command, plan.args, {
    cwd: plan.cwd,
    env: plan.env,
    detached: false,
    stdio: logFd === null ? 'ignore' : ['ignore', logFd, logFd],
    windowsHide: true,
  });
  if (logFd !== null) {
    try {
      fs.closeSync(logFd);
    } catch {
      /* The child holds its own copy. */
    }
  }
  ownedChild = child;
  child.on('error', (err) => {
    console.warn(`[translate] Failed to start IndicTrans2 service: ${err.message}`);
  });
  try {
    fs.writeFileSync(pidFilePath, String(child.pid));
  } catch {
    /* Non-fatal */
  }
  child.unref();
  return { status: 'started', child };
}
