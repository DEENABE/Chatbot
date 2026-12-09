import { ipcMain } from 'electron';

import * as NotificationManager from '../managers/NotificationManager.js';
import * as ClipboardManager from '../managers/ClipboardManager.js';
import * as FileService from '../services/FileService.js';
import * as WindowManager from '../managers/WindowManager.js';
import * as TextToSpeech from '../services/TextToSpeech.js';
import { isTrustedSender } from '../utils/ipcTrust.js';

export function registerSystemIPCHandlers() {
  /**
   * Desktop Notification
   */
  ipcMain.handle('show-notification', async (event, payload = {}) => {
    if (!isTrustedSender(event)) return false;
    if (!payload || typeof payload !== 'object') return false;

    const title = typeof payload.title === 'string' ? payload.title.slice(0, 200) : '';
    const body = typeof payload.body === 'string' ? payload.body.slice(0, 1000) : '';

    return NotificationManager.showNotification(title, body);
  });

  /**
   * Copy text to the system clipboard. The renderer's navigator.clipboard is
   * refused by the session permission handler (only the microphone is granted).
   */
  ipcMain.handle('clipboard:write-text', (event, text) => {
    if (!isTrustedSender(event)) return false;
    if (typeof text !== 'string' || !text || text.length > 1_000_000) return false;
    ClipboardManager.writeOwnText(text);
    return true;
  });

  /**
   * Speak Text
   */
  ipcMain.handle('tts:speak', async (event, payload = {}) => {
    if (!isTrustedSender(event)) return false;

    try {
      // speed, not rate/volume: say's Windows backend takes a speed
      // multiplier and offers no volume control, so anything else was
      // being accepted and silently dropped.
      const { text = '', speed = 1, voice = null } = payload;

      return await TextToSpeech.speak(text, {
        speed,
        voice,
      });
    } catch (err) {
      console.error('TTS Error:', err);

      return false;
    }
  });

  /**
   * Stop Speaking
   */
  ipcMain.handle('tts:stop', async (event) => {
    if (!isTrustedSender(event)) return false;

    try {
      await TextToSpeech.stop();

      return true;
    } catch (err) {
      console.error(err);

      return false;
    }
  });

  /**
   * Get Installed Voices
   */
  ipcMain.handle('tts:voices', async (event) => {
    if (!isTrustedSender(event)) return [];

    try {
      return await TextToSpeech.getVoices();
    } catch {
      return [];
    }
  });

  /**
   * Save File
   */
  ipcMain.handle('save-file', async (event, payload = {}) => {
    if (!isTrustedSender(event)) return null;

    try {
      if (!payload || typeof payload !== 'object') return null;
      const { name, base64 } = payload;
      // Bound filename and base64 payload (~25 MB decoded ceiling) to prevent IPC memory exhaustion.
      if (typeof name !== 'string' || !name.trim() || name.length > 255) return null;
      if (typeof base64 !== 'string' || base64.length === 0 || base64.length > 35_000_000) return null;

      const win = WindowManager.getMainWindow();

      return await FileService.saveBase64File(win, name, base64);
    } catch (err) {
      console.error(err);

      return null;
    }
  });
}
