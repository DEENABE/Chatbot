import { ipcMain } from 'electron';
import * as WindowManager from '../managers/WindowManager.js';
import { isTrustedSender } from '../utils/ipcTrust.js';

export function registerWindowIPCHandlers() {
  ipcMain.handle('window-toggle-expand', (event, expand) => {
    if (!isTrustedSender(event)) return false;
    return WindowManager.toggleExpand(Boolean(expand));
  });

  ipcMain.handle('window-set-mode', (event, mode) => {
    if (!isTrustedSender(event)) return WindowManager.getWindowMode();
    return WindowManager.setWindowMode(mode);
  });

  ipcMain.handle('window-get-mode', (event) => {
    if (!isTrustedSender(event)) return WindowManager.getWindowMode();
    return WindowManager.getWindowMode();
  });

  ipcMain.handle('window-set-ocr-mode', (event, enable) => {
    if (!isTrustedSender(event)) return false;
    return WindowManager.setOcrMode(Boolean(enable));
  });

  ipcMain.handle('window-set-toolbar-mode', (event, enable) => {
    if (!isTrustedSender(event)) return false;
    return WindowManager.setToolbarMode(Boolean(enable));
  });

  ipcMain.on('window-drag-start', (event) => {
    if (!isTrustedSender(event)) return;
    WindowManager.handleDragStart();
  });

  ipcMain.on('window-drag-move', (event) => {
    if (!isTrustedSender(event)) return;
    WindowManager.handleDragMove();
  });

  ipcMain.on('window-drag-end', (event) => {
    if (!isTrustedSender(event)) return;
    WindowManager.handleDragEnd();
  });

  ipcMain.on('window-resize', (event, w, h) => {
    if (!isTrustedSender(event)) return;
    WindowManager.resizeWindow(w, h);
  });

  ipcMain.on('window-minimize', (event) => {
    if (!isTrustedSender(event)) return;
    WindowManager.minimizeWindow();
  });

  ipcMain.on('window-close', (event) => {
    if (!isTrustedSender(event)) return;
    WindowManager.closeWindow();
  });
}
