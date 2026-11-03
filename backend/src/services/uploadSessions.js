import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { config } from '../config.js';
import { ValidationError } from '../lib/validate.js';
import { isValidUuid } from '../lib/validateUuid.js';
import { isArchive, sanitizeDocumentName } from './documentService.js';

/**
 * Chunked, resumable uploads for the existing upload section. A session is one
 * file: the client sends fixed-size chunks in any order and may stop at any
 * time; asking for the same file again (same fingerprint) returns the chunks
 * already received, so only the rest is sent. Finished sessions are handed to
 * the ingestion queue as ordinary uploaded files.
 *
 *   storage/uploads/sessions/<id>.json   manifest (owner, size, received chunks)
 *   storage/uploads/sessions/<id>.part   data, written at each chunk's offset
 */

const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_SESSIONS_PER_USER = 2_000;
const sessionsDir = () => path.join(config.uploadDir, 'sessions');
const manifestPath = (id) => path.join(sessionsDir(), `${id}.json`);
const dataPath = (id) => path.join(sessionsDir(), `${id}.part`);

// One write queue per session keeps manifest updates ordered under parallel chunk PUTs.
const locks = new Map();
function locked(id, fn) {
  const previous = locks.get(id) || Promise.resolve();
  const next = previous.then(fn, fn);
  const settled = next.catch(() => {});
  locks.set(id, settled);
  settled.then(() => locks.get(id) === settled && locks.delete(id));
  return next;
}

async function readManifest(id) {
  try {
    return JSON.parse(await fs.readFile(manifestPath(id), 'utf8'));
  } catch {
    return null;
  }
}

async function writeManifest(session) {
  const target = manifestPath(session.id);
  const temp = `${target}.${randomUUID()}.tmp`;
  await fs.writeFile(temp, JSON.stringify(session));
  await fs.rename(temp, target);
}

// In-memory index of unfinished sessions (fingerprint → id, per-user counts), loaded once from disk.
const byFingerprint = new Map();
const owners = new Map();
let indexReady = null;
let lastSweep = 0;
function track(session) {
  byFingerprint.set(session.fingerprint, session.id);
  owners.set(session.id, session.userId);
}
function untrack(id) {
  owners.delete(id);
  for (const [fingerprint, value] of byFingerprint)
    if (value === id) byFingerprint.delete(fingerprint);
}
const sessionCount = (userId) => [...owners.values()].filter((owner) => owner === userId).length;
function loadIndex() {
  indexReady ??= (async () => {
    await fs.mkdir(sessionsDir(), { recursive: true });
    for (const session of await allManifests()) track(session);
    await sweepUploadSessions();
  })();
  return indexReady;
}

async function removeSession(id) {
  untrack(id);
  await Promise.all([
    fs.rm(manifestPath(id), { force: true }),
    fs.rm(dataPath(id), { force: true }),
  ]);
}

async function allManifests() {
  let names = [];
  try {
    names = await fs.readdir(sessionsDir());
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const session = await readManifest(name.slice(0, -5));
    if (session) out.push(session);
  }
  return out;
}

/** Drops abandoned sessions (and stray temp files) older than a day. */
export async function sweepUploadSessions(now = Date.now()) {
  lastSweep = now;
  for (const session of await allManifests())
    if (now - session.updatedAt > SESSION_TTL_MS) await removeSession(session.id);
}

export function publicSession(session) {
  return {
    id: session.id,
    name: session.name,
    size: session.size,
    relativePath: session.relativePath,
    chunkSize: session.chunkSize,
    totalChunks: session.totalChunks,
    received: session.received,
    complete: session.received.length === session.totalChunks,
  };
}

/**
 * Creates a session, or resumes the caller's unfinished session for the same
 * fingerprint (name + size + modified time + folder path, chosen by the client).
 */
export async function createUploadSession(userId, input = {}) {
  const name = sanitizeDocumentName(input.name);
  const size = Number(input.size);
  const limit = isArchive(name) ? config.maxArchiveSize : config.maxFileSize;
  if (!Number.isSafeInteger(size) || size <= 0) throw new ValidationError('The file is empty.');
  if (size > limit)
    throw new ValidationError(
      `${name} is larger than the ${Math.round(limit / 1048576)} MB upload limit.`,
    );
  let relativePath;
  if (
    input.relativePath !== undefined &&
    input.relativePath !== null &&
    input.relativePath !== ''
  ) {
    const item = String(input.relativePath);
    const parts = item.replace(/\\/g, '/').split('/');
    if (
      item.length > 2048 ||
      /^[\\/]|^[a-z]:/i.test(item) ||
      item.includes('\0') ||
      parts.some((part) => !part || part === '..' || part === '.')
    )
      throw new ValidationError('Folder path is unsafe.');
    relativePath = parts.join('/');
  }
  const fingerprint = createHash('sha256')
    .update(
      `${userId}\0${String(input.fingerprint || '').slice(0, 1024)}\0${relativePath || name}\0${size}`,
    )
    .digest('hex');
  await loadIndex();
  if (Date.now() - lastSweep > 60 * 60 * 1000) await sweepUploadSessions();
  const resumableId = input.fingerprint && byFingerprint.get(fingerprint);
  const resumable = resumableId && (await readManifest(resumableId));
  if (resumable?.userId === userId) return publicSession(resumable);
  if (sessionCount(userId) >= MAX_SESSIONS_PER_USER)
    throw new ValidationError(
      'Too many unfinished uploads. Wait for them to finish and try again.',
    );
  const chunkSize = config.uploadChunkSize;
  const session = {
    id: randomUUID(),
    userId,
    name,
    size,
    relativePath,
    fingerprint,
    chunkSize,
    totalChunks: Math.ceil(size / chunkSize),
    received: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  await fs.writeFile(dataPath(session.id), '');
  await writeManifest(session);
  if (input.fingerprint) track(session);
  else owners.set(session.id, userId);
  return publicSession(session);
}

async function ownedSession(userId, id) {
  if (!isValidUuid(id)) throw new ValidationError('Upload session not found.');
  const session = await readManifest(id);
  if (!session || session.userId !== userId) throw new ValidationError('Upload session not found.');
  return session;
}

export async function getUploadSession(userId, id) {
  return publicSession(await ownedSession(userId, id));
}

/** Expected byte length of chunk `index`. */
export const chunkLength = (session, index) =>
  Math.min(session.chunkSize, session.size - index * session.chunkSize);

/**
 * Writes one chunk at its offset. `sha256` (hex, optional) is checked when given.
 * Re-sending a received chunk is harmless (same bytes, same offset).
 */
export async function writeUploadChunk(userId, id, index, bytes, { sha256 } = {}) {
  const session = await ownedSession(userId, id);
  const n = Number(index);
  if (!Number.isInteger(n) || n < 0 || n >= session.totalChunks)
    throw new ValidationError('Chunk index is out of range.');
  if (!Buffer.isBuffer(bytes) || bytes.length !== chunkLength(session, n))
    throw new ValidationError('Chunk size does not match the upload session.');
  if (sha256 && createHash('sha256').update(bytes).digest('hex') !== String(sha256).toLowerCase())
    throw new ValidationError('Chunk checksum mismatch. Send the chunk again.');
  return locked(id, async () => {
    const handle = await fs.open(dataPath(id), 'r+');
    try {
      await handle.write(bytes, 0, bytes.length, n * session.chunkSize);
    } finally {
      await handle.close();
    }
    const current = (await readManifest(id)) || session;
    if (!current.received.includes(n)) current.received.push(n);
    current.received.sort((a, b) => a - b);
    current.updatedAt = Date.now();
    await writeManifest(current);
    return publicSession(current);
  });
}

export async function cancelUploadSession(userId, id) {
  await ownedSession(userId, id);
  await locked(id, () => removeSession(id));
}

/**
 * Turns finished sessions into upload files ({ path, originalname, relativePath, size })
 * owned by the caller; the session records are removed. Fails if any chunk is missing.
 */
export async function takeCompletedUploads(userId, ids) {
  if (!Array.isArray(ids) || !ids.length || ids.length > 2_000)
    throw new ValidationError('Send between 1 and 2,000 finished uploads.');
  const sessions = [];
  for (const id of new Set(ids)) {
    const session = await ownedSession(userId, id);
    if (session.received.length !== session.totalChunks)
      throw new ValidationError(`${session.name} has not finished uploading.`);
    const stat = await fs.stat(dataPath(id));
    if (stat.size !== session.size)
      throw new ValidationError(`${session.name} is incomplete. Upload it again.`);
    sessions.push(session);
  }
  const files = [];
  for (const session of sessions)
    await locked(session.id, async () => {
      const target = path.join(
        config.uploadDir,
        `${Date.now()}-${randomUUID()}${path.extname(session.name).toLowerCase()}`,
      );
      await fs.rename(dataPath(session.id), target);
      await fs.rm(manifestPath(session.id), { force: true });
      untrack(session.id);
      files.push({
        path: target,
        originalname: session.name,
        relativePath: session.relativePath,
        size: session.size,
        mimetype: '',
      });
    });
  return files;
}
