import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';

/**
 * Append-only audit log of file-intelligence operations (what was read, what was
 * produced, success or failure). One JSON object per line; rotated at 5 MB.
 * Never contains file contents — only names, sizes, ids and outcome codes.
 */
const MAX_BYTES = 5 * 1024 * 1024;
let file = path.join(config.appDataPath, 'storage', 'docintel', 'audit.log');
let queue = Promise.resolve();

export function setAuditFile(next) {
  file = next;
}

export function audit(event) {
  const line = `${JSON.stringify({ time: new Date().toISOString(), ...event })}\n`;
  queue = queue
    .then(async () => {
      await fs.mkdir(path.dirname(file), { recursive: true });
      const stat = await fs.stat(file).catch(() => null);
      if (stat && stat.size > MAX_BYTES) await fs.rename(file, `${file}.1`).catch(() => {});
      await fs.appendFile(file, line, 'utf8');
    })
    .catch(() => {});
  return queue;
}

export async function readAudit() {
  await queue;
  try {
    return (await fs.readFile(file, 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}
