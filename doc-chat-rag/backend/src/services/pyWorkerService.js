import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_SCRIPT = path.resolve(__dirname, '../../pyworker/worker.py');
const VENV_PYTHON = path.resolve(__dirname, '../../pyworker/.venv/Scripts/python.exe');

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_RESTARTS = 3;

function isUsablePythonBinary(binPath) {
  if (!binPath) return false;
  // Microsoft Store execution alias in WindowsApps exits non-zero with "Python was not found"
  if (/\\WindowsApps\\python3?\.exe$/i.test(binPath)) return false;
  return fs.existsSync(binPath);
}

/**
 * Resolve the best available offline Python interpreter for the Document Worker.
 * Checks explicit env override, dedicated worker .venv, and standard per-user installs.
 */
export function resolvePythonBinary() {
  const candidates = [
    process.env.CHANAKYA_PYTHON_BIN,
    VENV_PYTHON,
    path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Python', 'Python312', 'python.exe'),
    path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Python', 'Python311', 'python.exe'),
    path.join(os.homedir(), 'AppData', 'Local', 'Programs', 'Python', 'Python310', 'python.exe'),
    'C:\\Python312\\python.exe',
    'C:\\Python311\\python.exe',
    'C:\\Python310\\python.exe',
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (isUsablePythonBinary(candidate)) return candidate;
  }
  return null;
}

function killProcessTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
  } else {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // already exited
      }
    }
  }
}

/**
 * Create a supervised stdio JSON-RPC client for the local Python document worker.
 */
export function createPyWorkerClient(options = {}) {
  const scriptPath = options.scriptPath || WORKER_SCRIPT;
  const resolveBin = options.resolvePython || resolvePythonBinary;
  const defaultTimeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
  const maxRestarts = options.maxRestarts ?? MAX_RESTARTS;

  let child = null;
  let rl = null;
  let seq = 0;
  let restartCount = 0;
  let cachedHealth = null;
  let shuttingDown = false;
  const pending = new Map();
  const stderrTail = [];

  let idleTimer = null;
  const idleShutdownMs = options.idleShutdownMs ?? 10_000;

  function scheduleIdleShutdown() {
    if (idleTimer) clearTimeout(idleTimer);
    if (!child || pending.size > 0 || idleShutdownMs <= 0) return;
    idleTimer = setTimeout(() => {
      if (pending.size === 0) {
        shuttingDown = true;
        cleanupChild();
      }
    }, idleShutdownMs);
    idleTimer.unref();
  }

  function setStdioRef(active) {
    if (!child) return;
    const fn = active ? 'ref' : 'unref';
    try {
      child[fn]?.();
      child.stdin?.[fn]?.();
      child.stdout?.[fn]?.();
      child.stderr?.[fn]?.();
    } catch {
      // ignore
    }
  }

  function rejectAll(error) {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  }

  function cleanupChild() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (rl) {
      rl.close();
      rl = null;
    }
    if (child) {
      const pid = child.pid;
      child.removeAllListeners();
      try {
        child.stdin?.end();
      } catch {
        // ignore
      }
      if (child.exitCode === null && child.signalCode === null) {
        killProcessTree(pid);
      }
      child = null;
    }
  }

  function ensureStarted() {
    if (process.env.CHANAKYA_PYWORKER_ENABLED === 'false') {
      return false;
    }
    if (child && child.exitCode === null && child.signalCode === null) {
      return true;
    }
    const pythonBin = options.pythonBin || resolveBin();
    if (!isUsablePythonBinary(pythonBin) || !fs.existsSync(scriptPath)) {
      return false;
    }

    shuttingDown = false;
    stderrTail.length = 0;
    child = spawn(pythonBin, ['-u', scriptPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: {
        ...process.env,
        PYTHONIOENCODING: 'utf-8',
        PYTHONDONTWRITEBYTECODE: '1',
      },
    });

    rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.ok) entry.resolve(msg.result);
      else {
        const err = new Error(msg.error || 'Python worker error');
        err.code = msg.code || 'WORKER_ERROR';
        entry.reject(err);
      }
    });

    child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8').trim();
      if (text) {
        stderrTail.push(text);
        if (stderrTail.length > 20) stderrTail.shift();
      }
    });

    child.on('exit', (code, signalName) => {
      const expected = shuttingDown;
      cleanupChild();
      if (!expected && pending.size > 0) {
        restartCount += 1;
        rejectAll(new Error(`Python worker exited unexpectedly (code=${code}, signal=${signalName})`));
      }
    });

    child.on('error', (err) => {
      cleanupChild();
      rejectAll(err);
    });

    return true;
  }

  async function call(method, params = {}, callOptions = {}) {
    if (callOptions.signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError');
    }
    if (!ensureStarted()) {
      const err = new Error('Python document worker is unavailable on this host');
      err.code = 'PYWORKER_UNAVAILABLE';
      throw err;
    }
    if (restartCount > maxRestarts) {
      const err = new Error('Python document worker exceeded restart limit');
      err.code = 'PYWORKER_CIRCUIT_OPEN';
      throw err;
    }

    const id = ++seq;
    const timeoutMs = callOptions.timeoutMs || defaultTimeoutMs;

    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (pending.has(id)) {
          pending.delete(id);
          clearTimeout(timer);
          // Recycle child so cancelled heavy parse does not block future requests
          shuttingDown = true;
          cleanupChild();
          reject(new DOMException('Python worker request cancelled', 'AbortError'));
        }
      };

      const timer = setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          callOptions.signal?.removeEventListener('abort', onAbort);
          shuttingDown = true;
          cleanupChild();
          const err = new Error(`Python worker timed out after ${timeoutMs}ms on ${method}`);
          err.code = 'PYWORKER_TIMEOUT';
          reject(err);
        }
      }, timeoutMs);

      if (callOptions.signal) {
        callOptions.signal.addEventListener('abort', onAbort, { once: true });
      }

      pending.set(id, {
        timer,
        resolve: (val) => {
          callOptions.signal?.removeEventListener('abort', onAbort);
          restartCount = 0;
          if (pending.size === 0) {
            setStdioRef(false);
            scheduleIdleShutdown();
          }
          resolve(val);
        },
        reject: (err) => {
          callOptions.signal?.removeEventListener('abort', onAbort);
          if (pending.size === 0) {
            setStdioRef(false);
            scheduleIdleShutdown();
          }
          reject(err);
        },
      });
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      setStdioRef(true);

      try {
        child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      } catch (writeErr) {
        pending.delete(id);
        clearTimeout(timer);
        reject(writeErr);
      }
    });
  }

  async function health(forceRefresh = false) {
    if (cachedHealth && !forceRefresh) return cachedHealth;
    try {
      const info = await call('health', {}, { timeoutMs: 8000 });
      cachedHealth = { available: true, ...info };
      return cachedHealth;
    } catch (error) {
      return {
        available: false,
        reason: error.message,
        stderrTail: [...stderrTail],
      };
    }
  }

  async function parseDocument(filePath, opts = {}) {
    return call(
      'parse_document',
      {
        filePath,
        ext: opts.ext,
        allowedRoots: opts.allowedRoots,
        options: {
          maxPages: opts.maxPages,
          ocr: opts.ocr,
          preferDocling: opts.preferDocling,
        },
      },
      { timeoutMs: opts.timeoutMs, signal: opts.signal },
    );
  }

  async function inspectArchive(filePath, opts = {}) {
    return call(
      'inspect_archive',
      { filePath, allowedRoots: opts.allowedRoots },
      { timeoutMs: opts.timeoutMs || 15000, signal: opts.signal },
    );
  }

  async function analyzeSpreadsheet(filePath, opts = {}) {
    return call(
      'analyze_spreadsheet',
      {
        filePath,
        ext: opts.ext,
        allowedRoots: opts.allowedRoots,
        sheets: opts.sheets,
        operations: opts.operations,
        zThreshold: opts.zThreshold,
      },
      { timeoutMs: opts.timeoutMs || 30000, signal: opts.signal },
    );
  }

  async function shutdown() {
    shuttingDown = true;
    cachedHealth = null;
    rejectAll(new Error('Python worker shut down'));
    cleanupChild();
  }

  return {
    health,
    call,
    parseDocument,
    inspectArchive,
    analyzeSpreadsheet,
    shutdown,
    isRunning: () => Boolean(child && child.exitCode === null && child.signalCode === null),
  };
}

export const pyWorker = createPyWorkerClient();
export default pyWorker;
