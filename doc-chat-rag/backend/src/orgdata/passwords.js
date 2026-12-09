import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { OrgDataError } from './errors.js';

/**
 * Checks a typed password against the hash the organization's HR system already stores, in that
 * system's own format (auth.password.scheme), so nobody has to set a new password for the chatbot.
 * The chatbot never stores the organization password.
 *
 *   bcrypt                         $2a$/$2b$/$2y$ hashes (needs the bcryptjs package)
 *   pbkdf2-sha256 / -sha512 / -sha1  with a salt column, iterations, keyLength
 *   scrypt                         with a salt column, keyLength (N/r/p optional)
 *   sha256 / sha512 / sha1 / md5   hash(salt + password) (saltPosition "suffix": password + salt)
 *   sql                            the lookup query compares the password itself and returns a row only on a match
 *   plaintext                      only with allowPlaintext: true; strongly discouraged
 */

const scrypt = promisify(crypto.scrypt);
const pbkdf2 = promisify(crypto.pbkdf2);

let bcryptLib;
async function bcrypt() {
  if (bcryptLib) return bcryptLib;
  try {
    const mod = await import('bcryptjs');
    bcryptLib = mod.default ?? mod;
    return bcryptLib;
  } catch {
    throw new OrgDataError(
      'The bcryptjs package is not installed. Run "npm install bcryptjs" in the backend folder.',
      { status: 503, code: 'ORG_DRIVER_MISSING' },
    );
  }
}

/** A stored hash as text in the configured encoding; SQL Server HASHBYTES and similar return bytes. */
function storedText(value, encoding) {
  if (value == null) return '';
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return Buffer.from(value).toString(encoding);
  return String(value).trim();
}

function equalText(a, b, encoding) {
  const left = encoding === 'hex' ? a.toLowerCase().replace(/^0x/, '') : a;
  const right = encoding === 'hex' ? b.toLowerCase().replace(/^0x/, '') : b;
  const bufA = Buffer.from(left);
  const bufB = Buffer.from(right);
  if (bufA.length !== bufB.length || !bufA.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * @param {string} password what the person typed
 * @param {{ hash: any, salt: any }} stored values from the lookup row
 * @param {object} scheme auth.password from the config
 */
export async function verifyPassword(password, stored, scheme) {
  if (typeof password !== 'string' || !password) return false;
  if (scheme.scheme === 'sql') return true; // the lookup only returned the row because the password matched
  const encoding = scheme.encoding;
  const hash = storedText(stored.hash, encoding);
  if (!hash) return false;
  const salt = stored.salt == null ? '' : storedText(stored.salt, 'utf8');

  switch (scheme.scheme) {
    case 'bcrypt':
      return (await bcrypt()).compare(password, hash);
    case 'scrypt': {
      const key = await scrypt(password, salt, scheme.keyLength, {
        N: scheme.N || 16384,
        r: scheme.r || 8,
        p: scheme.p || 1,
        maxmem: 256 * 1024 * 1024,
      });
      return equalText(key.toString(encoding), hash, encoding);
    }
    case 'pbkdf2-sha256':
    case 'pbkdf2-sha512':
    case 'pbkdf2-sha1': {
      const digest = scheme.scheme.slice('pbkdf2-'.length);
      const key = await pbkdf2(password, salt, scheme.iterations, scheme.keyLength, digest);
      return equalText(key.toString(encoding), hash, encoding);
    }
    case 'sha256':
    case 'sha512':
    case 'sha1':
    case 'md5': {
      const input = scheme.saltPosition === 'suffix' ? password + salt : salt + password;
      const digest = crypto.createHash(scheme.scheme).update(input, 'utf8').digest(encoding);
      return equalText(digest, hash, encoding);
    }
    case 'plaintext':
      return scheme.allowPlaintext === true && equalText(password, hash, 'utf8');
    default:
      return false;
  }
}
