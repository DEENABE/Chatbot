/**
 * Extracts all files from a DragEvent's DataTransfer, recursively traversing
 * any dropped directories via the File & Directory Entries API (`webkitGetAsEntry`).
 *
 * Without this, dropping a folder onto a dropzone only yields a 0-byte stub in
 * `dataTransfer.files` and detects nothing inside the folder.
 */

function readAllDirectoryEntries(directoryReader) {
  return new Promise((resolve, reject) => {
    const entries = [];
    const readBatch = () => {
      directoryReader.readEntries(
        (batch) => {
          if (!batch.length) {
            resolve(entries);
            return;
          }
          entries.push(...batch);
          readBatch();
        },
        (error) => reject(error),
      );
    };
    readBatch();
  });
}

function entryToFile(fileEntry) {
  return new Promise((resolve, reject) => {
    fileEntry.file(resolve, reject);
  });
}

function attachRelativePath(file, relativePath) {
  const clean = String(relativePath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');
  if (!clean || !clean.includes('/')) return file;
  try {
    Object.defineProperty(file, 'relativePath', {
      value: clean,
      configurable: true,
      enumerable: true,
    });
  } catch {
    /* ignore */
  }
  if (!file.webkitRelativePath) {
    try {
      Object.defineProperty(file, 'webkitRelativePath', {
        value: clean,
        configurable: true,
        enumerable: true,
      });
    } catch {
      /* ignore */
    }
  }
  return file;
}

async function traverseEntry(entry, prefix = '', maxFiles = 1000, collected = []) {
  if (!entry || collected.length >= maxFiles) return collected;
  if (entry.isFile) {
    try {
      const file = await entryToFile(entry);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      collected.push(attachRelativePath(file, rel));
    } catch {
      /* unreadable file entry */
    }
    return collected;
  }
  if (entry.isDirectory) {
    const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
    try {
      const reader = entry.createReader();
      const children = await readAllDirectoryEntries(reader);
      for (const child of children) {
        if (collected.length >= maxFiles) break;
        await traverseEntry(child, nextPrefix, maxFiles, collected);
      }
    } catch {
      /* unreadable directory */
    }
  }
  return collected;
}

/**
 * Returns `{ files: File[], hasDirectory: boolean }` from a drop event's `dataTransfer`.
 */
export async function extractFilesFromDataTransfer(dataTransfer, { maxFiles = 1000 } = {}) {
  if (!dataTransfer) return { files: [], hasDirectory: false };
  const items = Array.from(dataTransfer.items || []);
  const entries = [];
  let hasDirectory = false;

  for (const item of items) {
    if (item.kind !== 'file') continue;
    const entry =
      typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null;
    if (entry) {
      if (entry.isDirectory) hasDirectory = true;
      entries.push(entry);
    }
  }

  if (entries.length) {
    const files = [];
    for (const entry of entries) {
      if (files.length >= maxFiles) break;
      await traverseEntry(entry, '', maxFiles, files);
    }
    return { files, hasDirectory };
  }

  // Fallback for browsers without webkitGetAsEntry
  const fallbackFiles = Array.from(dataTransfer.files || []).filter(
    (f) => f && (f.size > 0 || f.type),
  );
  return { files: fallbackFiles, hasDirectory: false };
}

/** Normalized relative path for any file from `<input webkitdirectory>` or drag-and-drop. */
export function getFileRelativePath(file) {
  const raw = file?.relativePath || file?.webkitRelativePath || '';
  return String(raw).replace(/\\/g, '/').replace(/^\/+/, '');
}

/** Filters hidden dotfiles/system metadata (e.g. `.DS_Store`, `.git/...`, `Thumbs.db`) inside folders. */
export function isHiddenFolderEntry(file) {
  const rel = getFileRelativePath(file) || file?.name || '';
  if (/(^|\/)\.[^/]/.test(rel)) return true;
  if (/^(?:thumbs\.db|desktop\.ini)$/i.test(file?.name || '')) return true;
  return false;
}
