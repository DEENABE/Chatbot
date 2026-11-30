/**
 * Clipboard & image normalization utilities for Copy-Paste (`Ctrl+V`) in Chat and Translator.
 *
 * Handles:
 *  - Screenshots copied with Snipping Tool / Win+Shift+S / PrintScreen (`image/png`)
 *  - Images copied from browsers, Paint, or apps (`image/png`, `image/jpeg`, `image/webp`, `image/bmp`, `image/gif`)
 *  - Inline `data:image/...;base64,...` HTML images when no File entry is present
 *  - Document/image files copied directly from Windows File Explorer (`Ctrl+C` -> `Ctrl+V`)
 *  - Disambiguating Windows Word/Excel rich-text paste (which puts BOTH text/plain and a preview image on the clipboard)
 */

const DIRECT_IMAGE_EXT = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/webp': 'webp',
};

const CONVERTIBLE_IMAGE_RE = /^image\/(?:bmp|x-ms-bmp|gif|tiff|svg\+xml)$/i;
const CONVERTIBLE_IMAGE_EXT_RE = /\.(?:bmp|gif|tiff?|svg)$/i;
const GENERIC_CLIPBOARD_NAME_RE = /^(?:|blob|image(?:\.[a-z0-9]+)?|clipboard(?:\.[a-z0-9]+)?|pasted(?:\.[a-z0-9]+)?)$/i;

let pasteSequence = 0;

function timestampSlug() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

export function isImageFile(file) {
  if (!file) return false;
  return (
    /^image\//i.test(file.type || '') ||
    /\.(?:png|jpe?g|webp|gif|bmp|tiff?|svg)$/i.test(file.name || '')
  );
}

/**
 * Ensures a pasted image has a unique, clean filename with an accurate extension.
 */
export function ensurePastedFileName(file) {
  if (!file) return file;
  const rawName = String(file.name || '').trim();
  const mime = String(file.type || '').toLowerCase();
  const extFromMime = DIRECT_IMAGE_EXT[mime];

  if (!isImageFile(file)) {
    return file;
  }

  const hasValidExt = /\.(?:png|jpe?g|webp|gif|bmp|tiff?|svg)$/i.test(rawName);
  const needsFreshName = !rawName || !hasValidExt || GENERIC_CLIPBOARD_NAME_RE.test(rawName);
  if (!needsFreshName) return file;

  pasteSequence += 1;
  const ext =
    extFromMime ||
    (rawName.includes('.') ? rawName.split('.').pop().toLowerCase() : 'png');
  const nextName = `pasted-image-${timestampSlug()}-${pasteSequence}.${ext}`;
  try {
    return new File([file], nextName, {
      type: mime || `image/${ext === 'jpg' ? 'jpeg' : ext}`,
      lastModified: file.lastModified || Date.now(),
    });
  } catch {
    return file;
  }
}

/**
 * Converts BMP/GIF/TIFF/SVG image files to clean PNG in the browser using an offscreen canvas,
 * so both upload and copy-paste work seamlessly with the backend image validator.
 */
export async function normalizeImageForUpload(file) {
  if (!file) return file;
  const mime = String(file.type || '').toLowerCase();
  const name = String(file.name || '');
  const needsConvert = CONVERTIBLE_IMAGE_RE.test(mime) || CONVERTIBLE_IMAGE_EXT_RE.test(name);
  if (!needsConvert) return ensurePastedFileName(file);
  if (typeof document === 'undefined' || typeof URL === 'undefined' || !URL.createObjectURL) {
    return ensurePastedFileName(file);
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Could not decode image'));
      el.src = objectUrl;
    });
    const width = img.naturalWidth || img.width;
    const height = img.naturalHeight || img.height;
    if (!width || !height) return ensurePastedFileName(file);

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return ensurePastedFileName(file);
    ctx.drawImage(img, 0, 0, width, height);

    const pngBlob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    if (!pngBlob) return ensurePastedFileName(file);

    const base = name.replace(/\.[^.]+$/, '') || `pasted-image-${timestampSlug()}-${++pasteSequence}`;
    return new File([pngBlob], `${base}.png`, {
      type: 'image/png',
      lastModified: Date.now(),
    });
  } catch {
    return ensurePastedFileName(file);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

/**
 * Decodes an inline `<img src="data:image/...;base64,...">` from pasted HTML if present.
 */
export function extractDataUrlImageFromHtml(html) {
  const raw = String(html || '');
  if (!raw) return null;
  const match = raw.match(
    /<img[^>]+src=["'](data:(image\/(?:png|jpeg|jpg|webp|gif|bmp));base64,([A-Za-z0-9+/=\s]+))["']/i,
  );
  if (!match) return null;
  try {
    const mime = match[2].toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[2].toLowerCase();
    const b64 = match[3].replace(/\s+/g, '');
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    const ext = DIRECT_IMAGE_EXT[mime] || mime.split('/')[1] || 'png';
    pasteSequence += 1;
    return new File([bytes], `pasted-image-${timestampSlug()}-${pasteSequence}.${ext}`, {
      type: mime,
      lastModified: Date.now(),
    });
  } catch {
    return null;
  }
}

/**
 * True when plain text on the clipboard is just a filename or URL accompanying a copied image
 * (e.g. copying an image file from Explorer or "Copy image" in some browsers) rather than real
 * rich text copied from Word/Excel.
 */
function isTrivialImageCompanionText(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return true;
  if (trimmed.includes('\n')) return false;
  if (/^https?:\/\/\S+\.(?:png|jpe?g|webp|gif|bmp)(?:\?\S*)?$/i.test(trimmed)) return true;
  if (/^[^\s/\\][^/\\]{0,180}\.(?:png|jpe?g|webp|gif|bmp)$/i.test(trimmed)) return true;
  return false;
}

/**
 * Inspects a DOM `ClipboardEvent.clipboardData` and decides whether the paste contains files/images
 * that should be attached instead of pasted as text.
 *
 * Returns `{ files: File[], shouldPreventDefault: boolean }`.
 */
export function extractClipboardFiles(clipboardData) {
  if (!clipboardData) return { files: [], shouldPreventDefault: false };

  const collected = [];
  const seen = new Set();
  const addFile = (rawFile) => {
    if (!rawFile || typeof rawFile.size !== 'number' || rawFile.size <= 0) return;
    const key = `${rawFile.name || ''}:${rawFile.type || ''}:${rawFile.size}`;
    if (seen.has(key)) return;
    seen.add(key);
    collected.push(ensurePastedFileName(rawFile));
  };

  if (clipboardData.items && clipboardData.items.length) {
    for (const item of Array.from(clipboardData.items)) {
      if (item.kind === 'file') {
        const file = item.getAsFile?.();
        if (file) addFile(file);
      }
    }
  }
  if (!collected.length && clipboardData.files && clipboardData.files.length) {
    for (const file of Array.from(clipboardData.files)) {
      addFile(file);
    }
  }

  const plainText =
    typeof clipboardData.getData === 'function' ? clipboardData.getData('text/plain') || '' : '';

  // Fallback: HTML-only image paste (no File object and no plain text)
  if (!collected.length && !plainText.trim() && typeof clipboardData.getData === 'function') {
    const htmlImage = extractDataUrlImageFromHtml(clipboardData.getData('text/html') || '');
    if (htmlImage) addFile(htmlImage);
  }

  if (!collected.length) {
    return { files: [], shouldPreventDefault: false };
  }

  const hasNonImageFiles = collected.some((file) => !isImageFile(file));
  // Windows Word/Excel puts BOTH real plain text AND an image preview on the clipboard.
  // Keep normal text paste when substantial plain text accompanies image-only clipboard entries.
  if (!hasNonImageFiles && !isTrivialImageCompanionText(plainText)) {
    return { files: [], shouldPreventDefault: false };
  }

  return { files: collected, shouldPreventDefault: true };
}
