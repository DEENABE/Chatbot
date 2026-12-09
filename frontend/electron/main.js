// Must run before any module that starts a child process.
import './utils/hideConsoles.js';
import { app, session, dialog } from 'electron';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as WindowManager from './managers/WindowManager.js';
import * as BackendManager from './managers/BackendManager.js';
import * as WakewordManager from './managers/WakewordManager.js';
import * as ClipboardManager from './managers/ClipboardManager.js';
import * as ShortcutManager from './managers/ShortcutManager.js';
import * as SessionStore from './services/SessionStore.js';
import { waitForBackend } from './services/BackendHealth.js';
import { logger } from './utils/logger.js';
import { rootDir } from './utils/pathHelper.js';
import { applyGpuSafeMode, installCrashGuard } from './utils/crashGuard.js';
import { getPdfJobPath, preparePdfPrintMode, runPdfPrintJob } from './utils/pdfPrintJob.js';

// Headless PDF printing for the backend (no Edge/Chrome/LibreOffice needed).
const pdfJobPath = getPdfJobPath();
if (pdfJobPath) preparePdfPrintMode(pdfJobPath);

// Allows isolated QA profiles without touching the user's installed app data.
if (process.env.CHANAKYA_USER_DATA_DIR) app.setPath('userData', process.env.CHANAKYA_USER_DATA_DIR);

// Crashes go to <userData>/electron.log; GPU crashes switch on GPU safe mode next launch.
applyGpuSafeMode(app);
installCrashGuard(app, { getWindow: () => WindowManager.getMainWindow() });

// IPC registration
import { registerWindowIPCHandlers } from './ipc/window.ipc.js';
import { registerSystemIPCHandlers } from './ipc/system.ipc.js';
import { registerWorkspaceIPCHandlers } from './ipc/workspace.ipc.js';
import { registerCaptureIPCHandlers } from './ipc/capture.ipc.js';
import {
  registerToolIPCHandlers,
  startInternalToolServer,
  stopInternalToolServer,
} from './ipc/tool.ipc.js';
import { registerAuthIPCHandlers } from './ipc/auth.ipc.js';

// Without this, launching the app a second time (double-clicking the icon
// again, or a previous window surviving a crash) spawns a second, fully
// independent Electron process — a second GUI window AND a second attempt
// at owning the backend, racing over the same port with no coordination.
// Only the first instance keeps running; anything after it exits immediately
// and hands off to the first instance instead of starting its own world.
const gotSingleInstanceLock = pdfJobPath ? false : app.requestSingleInstanceLock();
if (pdfJobPath) {
  runPdfPrintJob(pdfJobPath);
} else if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const mainWindow = WindowManager.getMainWindow();
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    const expectedIndexUrl = pathToFileURL(path.join(rootDir, 'dist', 'index.html')).href;
    const isOwnAppPage = (webContents) => {
      const ownWindow = WindowManager.getMainWindow();
      return (
        !!ownWindow &&
        !ownWindow.isDestroyed() &&
        ownWindow.webContents === webContents &&
        webContents.getURL().split(/[?#]/)[0] === expectedIndexUrl
      );
    };

    // Enforce Content-Security-Policy on all renderer document loads.
    const RENDERER_CSP =
      "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; connect-src 'self' http://127.0.0.1:* http://localhost:* http://[::1]:* ws://127.0.0.1:* ws://localhost:*; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none';";
    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
      const responseHeaders = { ...(details.responseHeaders || {}) };
      if (!responseHeaders['Content-Security-Policy'] && !responseHeaders['content-security-policy']) {
        responseHeaders['Content-Security-Policy'] = [RENDERER_CSP];
      }
      callback({ responseHeaders });
    });

    // Block <webview> attachment across every webContents.
    app.on('web-contents-created', (_event, contents) => {
      contents.on('will-attach-webview', (e) => e.preventDefault());
    });

    // Permission handling: both request and check handlers are pinned to the exact dist/index.html URL.
    session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => {
      callback(isOwnAppPage(webContents) && permission === 'media');
    });
    session.defaultSession.setPermissionCheckHandler((webContents, permission) => {
      return Boolean(webContents && isOwnAppPage(webContents) && permission === 'media');
    });

    // Register IPC Handlers
    registerWindowIPCHandlers();
    registerSystemIPCHandlers();
    registerWorkspaceIPCHandlers();
    registerCaptureIPCHandlers();
    registerToolIPCHandlers();
    registerAuthIPCHandlers();

    // Start the internal loopback HTTP server so the backend Orchestrator can
    // call ToolEngine actions directly without going through the renderer.
    // The loopback URL and per-launch secret are passed only to the backend child.
    const toolBridge = await startInternalToolServer(app).catch((err) => {
      logger.warn('Internal tool server failed to start:', err.message);
    });

    try {
      const backend = await BackendManager.startBackend(app, toolBridge);
      await waitForBackend(`${backend.apiBaseUrl}/health`, 15000);
      logger.log('Backend is ready');
    } catch (err) {
      logger.error('Local service startup failed:', err.message);
      dialog.showErrorBox('Chanakya AI could not start', err.message);
      cleanUpProcesses();
      app.quit();
      return;
    }

    // Create main window
    const mainWindow = WindowManager.createWindow();

    // Start background services
    WakewordManager.startWakeWordDetector((parsed) => {
      if (mainWindow) {
        mainWindow.webContents.send('wakeword-detected', parsed);
      }
    });

    ClipboardManager.startClipboardPolling((text) => {
      // Never push copied system clipboard secrets to the renderer when signed out or hidden.
      if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && SessionStore.getToken()) {
        mainWindow.webContents.send('clipboard-changed', text);
      }
    });

    ShortcutManager.registerGlobalShortcuts(() => {
      if (mainWindow) {
        if (mainWindow.isVisible()) {
          mainWindow.hide();
        } else {
          mainWindow.show();
          mainWindow.focus();
        }
      }
    });
  });
}

// App Quit lifecycle hook
app.on('window-all-closed', () => {
  cleanUpProcesses();
  app.quit();
});

app.on('before-quit', () => {
  cleanUpProcesses();
});

app.on('will-quit', () => {
  ShortcutManager.unregisterGlobalShortcuts();
});

function cleanUpProcesses() {
  stopInternalToolServer();
  BackendManager.killBackend();
  WakewordManager.killWakeWordDetector();
  ClipboardManager.stopClipboardPolling();
}
