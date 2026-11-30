import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/**
 * Built-in PDF engine: the desktop app's own Electron/Chromium renders the HTML
 * and prints it (webContents.printToPDF). Needs no Edge, Chrome or LibreOffice,
 * and shapes Tamil text correctly. Only available when the backend runs under
 * the desktop app (process.versions.electron is set).
 *
 * The child runs `<electron exe> [appDir] --chanakya-print-pdf=<job.json>`;
 * electron/main.js sees the flag, prints, and exits without opening any window.
 */
export const PDF_JOB_FLAG = '--chanakya-print-pdf=';

export function findElectronPrinter(env = process.env) {
  if (env.CHANAKYA_DISABLE_ELECTRON_PDF === '1') return null;
  const exe = env.CHANAKYA_ELECTRON_EXE || (process.versions.electron ? process.execPath : null);
  if (!exe) return null;
  return { exe, appDir: env.CHANAKYA_ELECTRON_APP_DIR || null };
}

const isPdf = (buf) =>
  !!buf &&
  buf.subarray(0, 5).toString('latin1') === '%PDF-' &&
  buf.subarray(-1024).toString('latin1').includes('%%EOF');

export async function electronHtmlToPdf(
  htmlText,
  { printer = findElectronPrinter(), timeoutMs = 120_000, signal, spawnImpl = spawn } = {},
) {
  if (!printer) return null;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chanakya-epdf-'));
  const input = path.join(dir, 'report.html');
  const output = path.join(dir, 'report.pdf');
  const job = path.join(dir, 'job.json');
  try {
    await fs.writeFile(input, htmlText, 'utf8');
    await fs.writeFile(job, JSON.stringify({ input, output, profile: path.join(dir, 'profile') }), 'utf8');
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE; // must start as a real Electron app, not as Node
    const args = [...(printer.appDir ? [printer.appDir] : []), `${PDF_JOB_FLAG}${job}`];
    const ok = await new Promise((resolve) => {
      let child;
      let done = false;
      const finish = (value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', onAbort);
        try {
          if (child && child.exitCode === null) child.kill();
        } catch {
          /* already gone */
        }
        resolve(value);
      };
      const onAbort = () => finish(false);
      const timer = setTimeout(() => finish(false), timeoutMs);
      signal?.addEventListener?.('abort', onAbort, { once: true });
      try {
        child = spawnImpl(printer.exe, args, { env, windowsHide: true, stdio: 'ignore', shell: false });
      } catch {
        return finish(false);
      }
      child.on('error', () => finish(false));
      child.on('close', (code) => finish(code === 0));
    });
    if (!ok) return null;
    const pdf = await fs.readFile(output).catch(() => null);
    return isPdf(pdf) ? pdf : null;
  } finally {
    fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
