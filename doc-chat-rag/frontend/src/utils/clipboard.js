/**
 * @module utils/clipboard
 * @description Copying text out of the app.
 *
 * In the desktop app navigator.clipboard is refused: the Electron permission
 * handler grants the page nothing but the microphone, so writeText() rejects
 * and the Copy button silently did nothing. The main process owns the system
 * clipboard, so it is asked first; the web API and the old execCommand path
 * cover a plain browser tab.
 */
import { hideReferences } from '../../../backend/src/docintel/references.js';

/**
 * Turn a Markdown answer into the text a person expects to paste: no **, #,
 * ``` fences, reference tags ([Source n], [p.3]) or "_Source: …_" lines, links reduced to their text.
 *
 * @param {string} markdown
 * @returns {string}
 */
export function markdownToPlainText(markdown) {
  return hideReferences(String(markdown ?? '').replace(/\r\n/g, '\n'))
    .replace(/^```[^\n]*\n?/gm, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\(([^)\s]+)[^)]*\)/g, (_, text, url) =>
      text === url ? url : `${text} (${url})`,
    )
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/^(\s*)[*+]\s+/gm, '$1- ')
    .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, '$2')
    .replace(/(^|[^*\w])\*(?=\S)([^*\n]*?\S)\*(?!\*)/g, '$1$2')
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/^\s*([-*_])(\s*\1){2,}\s*$/gm, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function copyWithTextarea(text, doc) {
  if (!doc?.body || typeof doc.execCommand !== 'function') return false;
  const area = doc.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.top = '-1000px';
  area.style.opacity = '0';
  doc.body.appendChild(area);
  const previous = doc.activeElement;
  try {
    area.select();
    return doc.execCommand('copy') === true;
  } catch {
    return false;
  } finally {
    area.remove();
    previous?.focus?.();
  }
}

/**
 * Put text on the system clipboard.
 *
 * @param {string} text
 * @param {{electronAPI?: object, clipboard?: object, document?: Document}} [env] - Injected in tests.
 * @returns {Promise<boolean>} Whether any method succeeded.
 */
export async function copyText(text, env = {}) {
  const value = String(text ?? '');
  if (!value) return false;
  const electronAPI =
    'electronAPI' in env
      ? env.electronAPI
      : typeof window !== 'undefined'
        ? window.electronAPI
        : undefined;
  const clipboard =
    'clipboard' in env
      ? env.clipboard
      : typeof navigator !== 'undefined'
        ? navigator.clipboard
        : undefined;
  const doc =
    'document' in env ? env.document : typeof document !== 'undefined' ? document : undefined;

  if (typeof electronAPI?.copyText === 'function') {
    try {
      if ((await electronAPI.copyText(value)) === true) return true;
    } catch {
      /* fall through to the web clipboard */
    }
  }

  if (typeof clipboard?.writeText === 'function') {
    try {
      await clipboard.writeText(value);
      return true;
    } catch {
      /* permission refused or window not focused */
    }
  }
  return copyWithTextarea(value, doc);
}
