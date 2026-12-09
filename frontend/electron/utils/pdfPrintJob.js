import { app, BrowserWindow, session } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Headless "print HTML to PDF" mode used by the backend's built-in PDF engine
 * (backend/src/fileagent/electronPdf.js). Started as
 *   <app exe> [appDir] --chanakya-print-pdf=<job.json>
 * It never takes the single-instance lock, never shows a window, uses a
 * throwaway profile, and exits with 0 only when the PDF was written.
 */
const FLAG = '--chanakya-print-pdf=';

export function getPdfJobPath(argv = process.argv) {
  const arg = argv.find((a) => typeof a === 'string' && a.startsWith(FLAG));
  return arg ? arg.slice(FLAG.length) : null;
}

/** Must be called before app 'ready'. */
export function preparePdfPrintMode(jobPath) {
  let profile;
  try {
    profile = JSON.parse(fs.readFileSync(jobPath, 'utf8')).profile;
  } catch {
    /* handled in runPdfPrintJob */
  }
  app.setPath('userData', profile || fs.mkdtempSync(path.join(os.tmpdir(), 'chanakya-pdfjob-')));
  app.disableHardwareAcceleration();
}

export function runPdfPrintJob(jobPath) {
  const fail = (message) => {
    try {
      process.stderr.write(`[pdf] ${message}\n`);
    } catch {
      /* no stderr */
    }
    app.exit(1);
  };
  const timer = setTimeout(() => fail('timed out'), 110_000);
  app.on('window-all-closed', () => {}); // exit is explicit
  app
    .whenReady()
    .then(async () => {
      const job = JSON.parse(fs.readFileSync(jobPath, 'utf8'));
      const allowedInputUrl = pathToFileURL(path.resolve(job.input)).href.toLowerCase();
      const pdfSession = session.fromPartition('chanakya-pdf-isolated');
      // Block all network requests (SSRF) and all local file:// reads other than the exact input HTML.
      pdfSession.webRequest.onBeforeRequest((details, callback) => {
        const url = String(details.url || '');
        const clean = url.split(/[?#]/)[0].toLowerCase();
        if (clean === allowedInputUrl || /^data:image\/(?:png|jpeg|jpg|gif|webp|svg\+xml);/i.test(url)) {
          return callback({ cancel: false });
        }
        return callback({ cancel: true });
      });
      const win = new BrowserWindow({
        show: false,
        width: 1000,
        height: 1400,
        webPreferences: {
          session: pdfSession,
          javascript: false,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
        },
      });
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      win.webContents.on('will-navigate', (e) => e.preventDefault());
      await win.loadFile(job.input);
      const pdf = await win.webContents.printToPDF({
        pageSize: 'A4',
        printBackground: true,
        preferCSSPageSize: true, // honours @page size, margins and page-number boxes
      });
      fs.writeFileSync(job.output, pdf);
      clearTimeout(timer);
      app.exit(0);
    })
    .catch((error) => fail(error?.message || String(error)));
}
