/**
 * @module agent/powershellRunner
 * @description Backend-native PowerShell executor for the autonomous agent.
 * Self-contained (no Electron dependency) so the whole agent loop can run
 * headless from the API process or the CLI test harness.
 */

import { execFileSync, spawn } from 'node:child_process';
import path from 'node:path';

const DEFAULT_TIMEOUT = 60_000;
const MAX_OUTPUT_CHARS = 6_000;

function resolvePowerShellExe() {
  const sysRoot = process.env.SystemRoot || 'C:\\Windows';
  return path.win32.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

function buildSanitizedEnv() {
  const sysRoot = process.env.SystemRoot || 'C:\\Windows';
  const allow = [
    'SystemRoot',
    'WINDIR',
    'COMSPEC',
    'PATHEXT',
    'TEMP',
    'TMP',
    'SYSTEMDRIVE',
    'COMPUTERNAME',
    'NUMBER_OF_PROCESSORS',
    'PROCESSOR_ARCHITECTURE',
  ];
  const env = {};
  for (const key of allow) {
    if (typeof process.env[key] === 'string') env[key] = process.env[key];
  }
  env.PATH = [
    path.win32.join(sysRoot, 'System32'),
    sysRoot,
    path.win32.join(sysRoot, 'System32', 'Wbem'),
    path.win32.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0'),
  ].join(';');
  return env;
}

function killTree(proc) {
  if (!proc) return;
  if (process.platform === 'win32' && Number.isSafeInteger(proc.pid)) {
    try {
      execFileSync('taskkill.exe', ['/PID', String(proc.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 3000,
      });
      return;
    } catch {
      /* fall through to proc.kill */
    }
  }
  try {
    proc.kill('SIGKILL');
  } catch {
    /* already gone */
  }
}

function truncate(text) {
  if (text.length <= MAX_OUTPUT_CHARS) return text;
  return `${text.slice(0, MAX_OUTPUT_CHARS)}\n…[output truncated, ${text.length - MAX_OUTPUT_CHARS} more chars]`;
}

/**
 * Run a single PowerShell command and capture its output.
 *
 * @param {string} command - The PowerShell command to execute.
 * @param {Object} [options]
 * @param {number} [options.timeout=60000] - Kill the process after this many ms.
 * @returns {Promise<{stdout: string, stderr: string, exitCode: number|null, timedOut: boolean}>}
 */
export function runPowerShell(command, { timeout = DEFAULT_TIMEOUT, signal } = {}) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let killTimer;

    const proc = spawn(
      resolvePowerShellExe(),
      ['-NoProfile', '-NonInteractive', '-Command', command],
      {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: buildSanitizedEnv(),
        signal,
      },
    );

    const onAbort = () => killTree(proc);
    signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(proc);
      killTimer = setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {
          /* already gone */
        }
      }, 2000);
      killTimer.unref?.();
    }, timeout);

    proc.stdout.on('data', (chunk) => {
      stdout = (stdout + chunk.toString()).slice(0, MAX_OUTPUT_CHARS + 1);
    });
    proc.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk.toString()).slice(0, MAX_OUTPUT_CHARS + 1);
    });

    proc.on('error', (err) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      signal?.removeEventListener('abort', onAbort);
      if (!settled) {
        settled = true;
        reject(
          signal?.aborted ? signal.reason : new Error(`Failed to spawn PowerShell: ${err.message}`),
        );
      }
    });

    proc.on('close', (exitCode) => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      signal?.removeEventListener('abort', onAbort);
      if (!settled) {
        settled = true;
        resolve({
          stdout: truncate(stdout.trim()),
          stderr: truncate(stderr.trim()),
          exitCode,
          timedOut,
        });
      }
    });
  });
}

export default runPowerShell;
