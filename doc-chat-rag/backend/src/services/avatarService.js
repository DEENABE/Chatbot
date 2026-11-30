import { db } from './db.js';
import { ValidationError } from '../lib/validate.js';

// Profile pictures: one per user, kept in SQLite next to the account so they
// are removed with it (ON DELETE CASCADE) and never written to a guessable path.
export const AVATAR_MAX_BYTES = 2 * 1024 * 1024;
export const AVATAR_TYPES = Object.freeze(['image/png', 'image/jpeg', 'image/webp']);

db.exec(`CREATE TABLE IF NOT EXISTS user_avatars (
  userId TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  mimeType TEXT NOT NULL,
  bytes BLOB NOT NULL,
  updatedAt INTEGER NOT NULL
)`);

/**
 * The image type from the file's own signature. The declared Content-Type and
 * file name are client-controlled, so they are never trusted on their own.
 */
export function detectImageType(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    return 'image/png';
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  )
    return 'image/webp';
  return null;
}

export function saveAvatar(userId, buffer, declaredType) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0)
    throw new ValidationError('Choose a PNG, JPEG or WebP image.');
  if (buffer.length > AVATAR_MAX_BYTES)
    throw Object.assign(new ValidationError('Profile pictures must be 2 MB or smaller.'), {
      status: 413,
    });
  const mimeType = detectImageType(buffer);
  if (!mimeType || (declaredType && declaredType !== mimeType && declaredType !== 'image/jpg'))
    throw new ValidationError('Choose a PNG, JPEG or WebP image.');
  const updatedAt = Date.now();
  db.prepare(
    'INSERT INTO user_avatars(userId,mimeType,bytes,updatedAt) VALUES(?,?,?,?) ON CONFLICT(userId) DO UPDATE SET mimeType=excluded.mimeType,bytes=excluded.bytes,updatedAt=excluded.updatedAt',
  ).run(userId, mimeType, buffer, updatedAt);
  return { mimeType, updatedAt };
}

export function getAvatar(userId) {
  return (
    db.prepare('SELECT mimeType, bytes, updatedAt FROM user_avatars WHERE userId=?').get(userId) ||
    null
  );
}

export function deleteAvatar(userId) {
  db.prepare('DELETE FROM user_avatars WHERE userId=?').run(userId);
}

/** When the picture last changed (a cache key for the client), or null when there is none. */
export function avatarStamp(userId) {
  return (
    db.prepare('SELECT updatedAt FROM user_avatars WHERE userId=?').get(userId)?.updatedAt ?? null
  );
}
