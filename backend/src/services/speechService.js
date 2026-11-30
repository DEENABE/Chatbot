import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const runFile = promisify(execFile);
const scriptPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'scripts',
  'transcribe.ps1',
);

/** A Windows culture name such as en-US or ta-IN; anything else falls back to en-US. */
export const speechCulture = (value) =>
  typeof value === 'string' && /^[a-z]{2}-[A-Z]{2}$/.test(value) ? value : 'en-US';

export async function transcribeLocalWav(audioPath, { culture } = {}) {
  if (process.platform !== 'win32') {
    throw new Error('Local speech recognition currently requires Windows.');
  }
  try {
    const { stdout } = await runFile(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        scriptPath,
        '-AudioPath',
        audioPath,
        '-Culture',
        speechCulture(culture),
      ],
      { timeout: 60000, windowsHide: true, maxBuffer: 1024 * 1024 },
    );
    const output = stdout.trim();
    if (!output) return '';
    return JSON.parse(output).text || '';
  } catch (error) {
    const detail = error.stderr?.trim() || error.message;
    throw new Error(`Windows local speech recognition failed: ${detail}`);
  }
}
