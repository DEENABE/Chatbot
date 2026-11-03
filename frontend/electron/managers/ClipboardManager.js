import { clipboard } from 'electron';

let intervalId = null;
let lastClipboardText = '';

export function startClipboardPolling(sendCallback) {
  if (intervalId) return;

  lastClipboardText = clipboard.readText();

  intervalId = setInterval(() => {
    try {
      const text = clipboard.readText();
      if (text && text.trim() && text !== lastClipboardText) {
        lastClipboardText = text;
        sendCallback(text);
      }
    } catch (err) {
      // prevent clipboard locks from crashing
    }
  }, 1500);
}

/** Copy on the app's behalf; the poller does not offer to "explain" text the app copied itself. */
export function writeOwnText(text) {
  clipboard.writeText(text);
  lastClipboardText = text;
}

export function stopClipboardPolling() {
  if (intervalId) {
    clearInterval(intervalId);
    intervalId = null;
  }
}
