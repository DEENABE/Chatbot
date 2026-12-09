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
  // One entry expanding more than this many times (and past 1 MB) is treated as a zip bomb.
  maxEntryRatio: Number(process.env.ARCHIVE_MAX_RATIO || 200),
  minRatioCheckBytes: 1024 * 1024,
});

/** Entry name that would land outside the extraction folder (Zip Slip) or is otherwise unsafe. */
export function unsafeEntryName(name) {
  const n = String(name || '').replace(/\\/g, '/');
  return (
    !n ||
    n.startsWith('/') ||
    /^[a-z]:/i.test(n) ||
    n.split('/').includes('..') ||
    /[\x00-\x1f]/.test(n) ||
    n.length > 1024
  );
}

/**
 * Reads a ZIP central directory without inflating anything: entry count, declared sizes,
 * per-entry compression ratio, unsafe names and encrypted entries. Throws before extraction.
 */
export async function inspectZipDirectory(filePath) {
  const handle = await fs.open(filePath, 'r');
  try {
    const { size } = await handle.stat();
    const tailSize = Math.min(size, 65_557);
    const tail = Buffer.alloc(tailSize);
    await handle.read(tail, 0, tailSize, size - tailSize);
    let end = -1;
    for (let i = tail.length - 22; i >= 0; i--)
      if (tail.readUInt32LE(i) === 0x06054b50) {
        end = i;
        break;
      }
    if (end < 0) throw new ValidationError('The ZIP file is damaged and could not be opened.');
    const count = tail.readUInt16LE(end + 10);
    const dirSize = tail.readUInt32LE(end + 12);
    const dirOffset = tail.readUInt32LE(end + 16);
    if (count === 0xffff || dirOffset === 0xffffffff || count > ARCHIVE_LIMITS.maxEntries)
      throw new ValidationError(
        `The archive has more than ${ARCHIVE_LIMITS.maxEntries.toLocaleString('en-IN')} entries or is too large (ZIP64) to open safely.`,
      );
    if (dirOffset + dirSize > size || dirSize > 64 * 1024 * 1024)
      throw new ValidationError('The ZIP file is damaged and could not be opened.');
    const dir = Buffer.alloc(dirSize);
    await handle.read(dir, 0, dirSize, dirOffset);
    let cursor = 0;
    let expanded = 0;
    let entries = 0;
    let encrypted = 0;
    for (let i = 0; i < count; i++) {
      if (cursor + 46 > dir.length || dir.readUInt32LE(cursor) !== 0x02014b50)
        throw new ValidationError('The ZIP file is damaged and could not be opened.');
      const flags = dir.readUInt16LE(cursor + 8);
      const compressed = dir.readUInt32LE(cursor + 20);
      const uncompressed = dir.readUInt32LE(cursor + 24);
      const nameLength = dir.readUInt16LE(cursor + 28);
      const extra = dir.readUInt16LE(cursor + 30);
      const comment = dir.readUInt16LE(cursor + 32);
      const name = dir.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8');
      cursor += 46 + nameLength + extra + comment;
      if (unsafeEntryName(name))
        throw new ValidationError(
          `The archive contains an unsafe file path ("${name.slice(0, 80)}") that points outside the archive folder. It was not opened.`,
        );
      if (name.endsWith('/')) continue;
      entries++;
      if (flags & 1) encrypted++;
      if (uncompressed === 0xffffffff || compressed === 0xffffffff)
        throw new ValidationError('The archive contains an entry too large to open safely.');
      if (
        uncompressed > ARCHIVE_LIMITS.minRatioCheckBytes &&
        uncompressed / Math.max(1, compressed) > ARCHIVE_LIMITS.maxEntryRatio
      )
        throw new ValidationError(
          `"${name.slice(0, 80)}" expands ${Math.round(uncompressed / Math.max(1, compressed))}× — this looks like a decompression bomb, so the archive was not opened.`,
        );
      expanded += uncompressed;
    }
    assertWithinLimits({ entries, expanded });
    return { entries, expanded, encrypted };
  } finally {
    await handle.close();
  }
}

async function folderBytes(dir) {
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    let items;
    try {
      items = await fs.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const item of items) {
      const full = path.join(current, item.name);
      if (item.isDirectory()) stack.push(full);
      else
        try {
          total += (await fs.lstat(full)).size;
        } catch {
          /* removed meanwhile */
        }
    }
  }
  return total;
}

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

/** `tar -tv` lines → entry count and declared expanded size; rejects links and unparseable lines. */
export function parseListing(stdout) {
  let entries = 0;
  let expanded = 0;
  for (const rawLine of String(stdout).split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line.trim()) continue;
    const m = line.match(/^([-dlhbcps?])\S*\s+\S+\s+\S+\s+\S+\s+(\d+)\s/);
    if (!m) {
      throw new ValidationError(
        'The archive listing contains an unrecognized entry format and was not opened for safety.',
      );
    }
    entries++;
    if (m[1] === 'l' || m[1] === 'h' || / (?:->|link to) /.test(line))
      throw new ValidationError('The archive contains links, which are not opened for safety.');
    // bsdtar -tv: mode links owner group size month day time|year name
    const name = line.trim().split(/\s+/).slice(8).join(' ');
    if (name && unsafeEntryName(name))
      throw new ValidationError(
        `The archive contains an unsafe file path ("${name.slice(0, 80)}") that points outside the archive folder. It was not opened.`,
      );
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

async function extractWithTool(tool, archivePath, dir, signal, maxBytes = ARCHIVE_LIMITS.maxExpandedBytes) {
  const budget = Math.min(ARCHIVE_LIMITS.maxExpandedBytes, Math.max(0, maxBytes));
  const listing = await run(tool, ['-tvf', archivePath], { signal, timeoutMs: 60_000 });
  if (listing.code !== 0)
    throw new ValidationError(
      /encrypt|password/i.test(listing.stderr)
        ? 'Password-protected archives are not supported. Extract it and upload the files.'
        : 'The archive is damaged or in an unsupported variant and could not be opened.',
    );
  const parsed = parseListing(listing.stdout);
  assertWithinLimits(parsed);
  if (parsed.expanded > budget)
    throw new ValidationError(
      `The archive expands to more than ${Math.round(ARCHIVE_LIMITS.maxExpandedBytes / 1048576)} MB — too large to open safely.`,
    );
  // Declared sizes can lie: watch the real bytes written and stop extraction past the limit.
  const stop = new AbortController();
  let overflow = false;
  const watch = setInterval(async () => {
    if ((await folderBytes(dir)) > budget) {
      overflow = true;
      stop.abort(new ValidationError('size limit'));
    }
  }, 200);
  let result;
  try {
    result = await run(tool, ['-xf', archivePath, '-C', dir], {
      signal: signal ? AbortSignal.any([signal, stop.signal]) : stop.signal,
    });
  } catch (error) {
    if (overflow)
      throw new ValidationError(
        `The archive expanded past ${Math.round(ARCHIVE_LIMITS.maxExpandedBytes / 1048576)} MB while opening (its size headers were wrong). It was not opened.`,
      );
    throw error;
  } finally {
    clearInterval(watch);
  }
  if ((await folderBytes(dir)) > budget)
    throw new ValidationError(
      `The archive expands to more than ${Math.round(ARCHIVE_LIMITS.maxExpandedBytes / 1048576)} MB — too large to open safely.`,
    );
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

async function extractZipInMemory(archivePath, dir, size, maxBytes = ARCHIVE_LIMITS.maxExpandedBytes) {
  const budget = Math.min(ARCHIVE_LIMITS.maxExpandedBytes, Math.max(0, maxBytes));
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
  let writtenBytes = 0;
  const resolvedDir = path.resolve(dir);
  for (const entry of files) {
    const name = entry.name.replace(/\\/g, '/');
    if (name.startsWith('/') || /^[a-z]:/i.test(name) || name.split('/').includes('..') || unsafeEntryName(name))
      throw new ValidationError('The archive contains an unsafe file path.');
    if ((entry.unixPermissions & 0o170000) === 0o120000) continue; // symlink
    const target = path.resolve(resolvedDir, ...name.split('/'));
    const rel = path.relative(resolvedDir, target);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel))
      throw new ValidationError('The archive contains an unsafe file path.');
    await fs.mkdir(path.dirname(target), { recursive: true });
    // Stream-inflate with a hard byte counter so spoofed central-directory sizes cannot OOM or fill disk.
    const chunks = [];
    await new Promise((resolve, reject) => {
      const stream = entry.nodeStream('nodebuffer');
      stream.on('data', (chunk) => {
        writtenBytes += chunk.length;
        if (writtenBytes > budget) {
          stream.destroy(
            new ValidationError(
              `The archive expanded past ${Math.round(ARCHIVE_LIMITS.maxExpandedBytes / 1048576)} MB while opening. It was not opened.`,
            ),
          );
          return;
        }
        chunks.push(chunk);
      });
      stream.on('error', reject);
      stream.on('end', resolve);
    });
    await fs.writeFile(target, Buffer.concat(chunks));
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

const NESTED_ARCHIVE_EXTS = new Set(['.zip', '.rar']);
const DEFAULT_MAX_ARCHIVE_DEPTH = 3;

async function expandSingleLayer(file, dir, { signal, remainingBytes } = {}) {
  const stat = await fs.stat(file.path);
  if (stat.size > config.maxArchiveSize)
    throw new ValidationError(
      `The archive is larger than ${Math.round(config.maxArchiveSize / 1048576)} MB.`,
    );
  const kind = await archiveKind(file.path);
  const ext = path.extname(file.originalname).toLowerCase();
  if (!kind || `.${kind}` !== ext)
    throw new ValidationError(`File content does not match its ${ext} extension.`);
  if (kind === 'zip') await inspectZipDirectory(file.path);

  const tool = await findArchiveTool();
  const budget = remainingBytes ?? ARCHIVE_LIMITS.maxExpandedBytes;
  let warnings;
  if (tool) warnings = await extractWithTool(tool, file.path, dir, signal, budget);
  else if (kind === 'zip') warnings = await extractZipInMemory(file.path, dir, stat.size, budget);
  else
    throw new ValidationError(
      'RAR files need libarchive (Windows 10+ tar.exe or bsdtar), which was not found on this computer.',
    );

  signal?.throwIfAborted();
  const expandedTotal = await folderBytes(dir);
  if (expandedTotal > (remainingBytes ?? ARCHIVE_LIMITS.maxExpandedBytes)) {
    throw new ValidationError(
      `The archive expands to more than ${Math.round(ARCHIVE_LIMITS.maxExpandedBytes / 1048576)} MB — too large to open safely.`,
    );
  }
  return warnings;
}

/**
 * Opens one uploaded archive (including bounded nested archives when `expandNested: true`).
 * @returns {Promise<{ dir: string, members: Array<{ path, originalname, relativePath, size, mimetype }>, warnings: string[] }>}
 *   `dir` must be removed by the caller once the members are indexed.
 */
export async function expandArchive(
  file,
  { signal, depth = 0, maxDepth = DEFAULT_MAX_ARCHIVE_DEPTH, expandNested = false } = {},
) {
  const rootDir = path.join(config.uploadDir, `extract-${randomUUID()}`);
  await fs.mkdir(rootDir, { recursive: true });
  try {
    const warnings = [];
    let totalBytesUsed = 0;

    async function processArchive(currentFile, targetDir, prefix, currentDepth) {
      const remainingBytes = Math.max(0, ARCHIVE_LIMITS.maxExpandedBytes - totalBytesUsed);
      const layerWarnings = await expandSingleLayer(currentFile, targetDir, {
        signal,
        remainingBytes,
      });
      warnings.push(...layerWarnings);

      const extracted = (await walk(targetDir)).filter(
        (member) => !IGNORED.test(member.relativePath),
      );
      const out = [];
      for (const member of extracted) {
        totalBytesUsed += member.size;
        if (totalBytesUsed > ARCHIVE_LIMITS.maxExpandedBytes) {
          throw new ValidationError(
            `The archive expands to more than ${Math.round(ARCHIVE_LIMITS.maxExpandedBytes / 1048576)} MB — too large to open safely.`,
          );
        }
        const memberExt = path.extname(member.relativePath).toLowerCase();
        const rel = `${prefix}/${member.relativePath}`;
        if (expandNested && NESTED_ARCHIVE_EXTS.has(memberExt)) {
          if (currentDepth >= maxDepth) {
            warnings.push(
              `Skipped nested archive "${rel}" (max nesting depth ${maxDepth} exceeded).`,
            );
            continue;
          }
          const subDir = path.join(rootDir, `nested-${randomUUID()}`);
          await fs.mkdir(subDir, { recursive: true });
          const innerFile = {
            path: member.path,
            originalname: path.basename(member.relativePath),
            relativePath: rel,
          };
          try {
            const nestedMembers = await processArchive(innerFile, subDir, rel, currentDepth + 1);
            out.push(...nestedMembers);
          } catch (innerErr) {
            warnings.push(`Skipped nested archive "${rel}": ${innerErr.message}`);
          }
          continue;
        }
        out.push({
          path: member.path,
          originalname: path.basename(member.relativePath),
          relativePath: rel,
          size: member.size,
          mimetype: '',
          archive: file.originalname,
        });
      }
      return out;
    }

    const initialDir = path.join(rootDir, 'root');
    await fs.mkdir(initialDir, { recursive: true });
    const members = (
      await processArchive(file, initialDir, file.relativePath || file.originalname, depth)
    ).sort((a, b) => a.relativePath.localeCompare(b.relativePath));

    if (!members.length && !warnings.length) warnings.push('The archive is empty.');
    return { dir: rootDir, members, warnings };
  } catch (error) {
    await fs.rm(rootDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
