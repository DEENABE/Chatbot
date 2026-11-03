import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import JSZip from 'jszip';
import { config } from '../config.js';
import { ValidationError } from '../lib/validate.js';

/**
 * ZIP / RAR uploads are opened into a private folder under storage/uploads and
 * every member is indexed as its own document, keeping its path inside the
 * archive ("Reports.zip/2024/q1.xlsx"). Extraction uses libarchive's bsdtar —
 * Windows 10+ ships it as System32\tar.exe and it reads ZIP, RAR4 and RAR5 while
 * streaming to disk (no whole-archive buffering). bsdtar refuses absolute paths
 * and ".." entries by default; symlinks are dropped after extraction.
 * Without bsdtar, ZIP still works through JSZip (in memory, smaller archives only).
 */

export const ARCHIVE_LIMITS = Object.freeze({
  maxEntries: Number(process.env.ARCHIVE_MAX_ENTRIES || 5_000),
  maxExpandedBytes: Number(process.env.ARCHIVE_MAX_EXPANDED_MB || 2_048) * 1024 * 1024,
  maxInMemoryZipBytes: 200 * 1024 * 1024,
  timeoutMs: 5 * 60_000,
});

const ZIP_SIGNATURES = [
  Buffer.from([0x50, 0x4b, 0x03, 0x04]),
  Buffer.from([0x50, 0x4b, 0x05, 0x06]),
];
const RAR_SIGNATURE = Buffer.from('Rar!\x1a\x07', 'latin1');
// OS clutter that is never a document and never worth a "skipped" line.
const IGNORED = /(^|\/)(?:__MACOSX|\.DS_Store|Thumbs\.db|desktop\.ini|\._[^/]*)(\/|$)/i;

let toolPromise = null;
/** bsdtar binary, or null. Resolved once per process. */
export function findArchiveTool() {
  toolPromise ??= (async () => {
    const candidates = [
      process.env.ARCHIVE_TOOL,
      process.platform === 'win32'
        ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
        : null,
      'bsdtar',
    ].filter(Boolean);
    for (const candidate of candidates) {
      if (path.isAbsolute(candidate) && !existsSync(candidate)) continue;
      const result = await run(candidate, ['--version'], { timeoutMs: 10_000 }).catch(() => null);
      if (result?.code === 0 && /bsdtar|libarchive/i.test(result.stdout)) return candidate;
    }
    return null;
  })();
  return toolPromise;
}

function run(command, args, { timeoutMs = ARCHIVE_LIMITS.timeoutMs, signal } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const cap = (text, chunk) => (text.length > 8 * 1024 * 1024 ? text : text + chunk);
    child.stdout.on('data', (chunk) => (stdout = cap(stdout, chunk.toString('utf8'))));
    child.stderr.on('data', (chunk) => (stderr = cap(stderr, chunk.toString('utf8'))));
    const stop = () => child.kill();
    const timer = setTimeout(stop, timeoutMs);
    signal?.addEventListener('abort', stop, { once: true });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      if (signal?.aborted) reject(signal.reason);
      else resolve({ code, stdout, stderr, timedOut: code === null });
    });
  });
}

async function archiveKind(filePath) {
  const handle = await fs.open(filePath, 'r');
  try {
    const head = Buffer.alloc(8);
    const { bytesRead } = await handle.read(head, 0, 8, 0);
    const bytes = head.subarray(0, bytesRead);
    if (ZIP_SIGNATURES.some((sig) => bytes.subarray(0, 4).equals(sig))) return 'zip';
    if (bytes.subarray(0, RAR_SIGNATURE.length).equals(RAR_SIGNATURE)) return 'rar';
    return null;
  } finally {
    await handle.close();
  }
}

/** `tar -tv` lines → entry count and declared expanded size; rejects links. */
export function parseListing(stdout) {
  let entries = 0;
  let expanded = 0;
  for (const line of String(stdout).split(/\r?\n/)) {
    const m = line.match(/^([-dlhbcps?])\S*\s+\S+\s+\S+\s+\S+\s+(\d+)\s/);
    if (!m) continue;
    entries++;
    if (m[1] === 'l' || m[1] === 'h' || / (?:->|link to) /.test(line))
      throw new ValidationError('The archive contains links, which are not opened for safety.');
    expanded += Number(m[2]);
  }
  return { entries, expanded };
}

function assertWithinLimits({ entries, expanded }) {
  if (entries > ARCHIVE_LIMITS.maxEntries)
    throw new ValidationError(
      `The archive has more than ${ARCHIVE_LIMITS.maxEntries.toLocaleString('en-IN')} entries — too many to open safely.`,
    );
  if (expanded > ARCHIVE_LIMITS.maxExpandedBytes)
    throw new ValidationError(
      `The archive expands to more than ${Math.round(ARCHIVE_LIMITS.maxExpandedBytes / 1048576)} MB — too large to open safely.`,
    );
}

async function extractWithTool(tool, archivePath, dir, signal) {
  const listing = await run(tool, ['-tvf', archivePath], { signal, timeoutMs: 60_000 });
  if (listing.code !== 0)
    throw new ValidationError(
      /encrypt|password/i.test(listing.stderr)
        ? 'Password-protected archives are not supported. Extract it and upload the files.'
        : 'The archive is damaged or in an unsupported variant and could not be opened.',
    );
  assertWithinLimits(parseListing(listing.stdout));
  const result = await run(tool, ['-xf', archivePath, '-C', dir], { signal });
  if (result.timedOut) throw new ValidationError('Opening the archive took too long.');
  // A partial extraction (one damaged member) still yields the readable files.
  return result.code === 0
    ? []
    : [
        /encrypt|password/i.test(result.stderr)
          ? 'Some files are password-protected and were not extracted.'
          : 'Some files in the archive could not be extracted (damaged entries).',
      ];
}

async function extractZipInMemory(archivePath, dir, size) {
  if (size > ARCHIVE_LIMITS.maxInMemoryZipBytes)
    throw new ValidationError(
      'Large ZIP files need libarchive (bsdtar / Windows tar.exe), which was not found on this computer.',
    );
  let zip;
  try {
    zip = await JSZip.loadAsync(await fs.readFile(archivePath));
  } catch {
    throw new ValidationError('The ZIP file is damaged and could not be opened.');
  }
  const files = Object.values(zip.files).filter((entry) => !entry.dir);
  // JSZip exposes the central-directory size; checked before anything is inflated.
  const expanded = files.reduce((n, entry) => n + (entry._data?.uncompressedSize || 0), 0);
  assertWithinLimits({ entries: files.length, expanded });
  for (const entry of files) {
    const name = entry.name.replace(/\\/g, '/');
    if (name.startsWith('/') || /^[a-z]:/i.test(name) || name.split('/').includes('..'))
      throw new ValidationError('The archive contains an unsafe file path.');
    if ((entry.unixPermissions & 0o170000) === 0o120000) continue; // symlink
    const target = path.join(dir, ...name.split('/'));
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, await entry.async('nodebuffer'));
  }
  return [];
}

async function walk(root, relative = '', out = []) {
  for (const entry of await fs.readdir(path.join(root, relative), { withFileTypes: true })) {
    const rel = relative ? `${relative}/${entry.name}` : entry.name;
    const full = path.join(root, rel);
    const stat = await fs.lstat(full);
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) await walk(root, rel, out);
    else if (stat.isFile()) out.push({ path: full, relativePath: rel, size: stat.size });
  }
  return out;
}

/**
 * Opens one uploaded archive.
 * @returns {Promise<{ dir: string, members: Array<{ path, originalname, relativePath, size, mimetype }>, warnings: string[] }>}
 *   `dir` must be removed by the caller once the members are indexed.
 */
export async function expandArchive(file, { signal } = {}) {
  const stat = await fs.stat(file.path);
  if (stat.size > config.maxArchiveSize)
    throw new ValidationError(
      `The archive is larger than ${Math.round(config.maxArchiveSize / 1048576)} MB.`,
    );
  const kind = await archiveKind(file.path);
  const ext = path.extname(file.originalname).toLowerCase();
  if (!kind || `.${kind}` !== ext)
    throw new ValidationError(`File content does not match its ${ext} extension.`);
  const dir = path.join(config.uploadDir, `extract-${randomUUID()}`);
  await fs.mkdir(dir, { recursive: true });
  try {
    const tool = await findArchiveTool();
    let warnings;
    if (tool) warnings = await extractWithTool(tool, file.path, dir, signal);
    else if (kind === 'zip') warnings = await extractZipInMemory(file.path, dir, stat.size);
    else
      throw new ValidationError(
        'RAR files need libarchive (Windows 10+ tar.exe or bsdtar), which was not found on this computer.',
      );
    signal?.throwIfAborted();
    const prefix = file.relativePath || file.originalname;
    const members = (await walk(dir))
      .filter((member) => !IGNORED.test(member.relativePath))
      .sort((a, b) => a.relativePath.localeCompare(b.relativePath))
      .map((member) => ({
        path: member.path,
        originalname: path.basename(member.relativePath),
        relativePath: `${prefix}/${member.relativePath}`,
        size: member.size,
        mimetype: '',
        archive: file.originalname,
      }));
    if (!members.length && !warnings.length) warnings.push('The archive is empty.');
    return { dir, members, warnings };
  } catch (error) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
