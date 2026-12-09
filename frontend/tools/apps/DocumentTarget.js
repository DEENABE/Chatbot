import fs from 'node:fs/promises';
import path from 'node:path';
import { isBlockedBrowserHost } from '../browser/BrowserPolicy.js';

const fail = (code) => {
  throw Object.assign(new Error(code), { code });
};

const SENSITIVE_TARGET_PATH =
  /(?:^|[\\/])(?:\.ssh|\.aws|\.azure|\.gnupg|\.kube|\.docker|credentials?(?:\..*)?|secrets?(?:\..*)?|tokens?(?:\..*)?|vault(?:\..*)?|id_rsa|id_ed25519|id_ecdsa|id_dsa|\.npmrc|\.pypirc|\.netrc|\.git-credentials|\.env(?:\.[^\\/]*)?|ntds\.dit|password-reset-token\.txt|db\.sqlite(?:-wal|-shm)?|db_store\.json|confirmations\.json|explorer-approved-roots\.json|app-permissions\.json|app-registry\.json|backend\.log|local state|login data|cookies|web data|key[34]\.db|logins\.json)(?:[\\/]|$)|\.(?:pem|key|pfx|p12|kdbx|jks|keystore)$|[\\/]appdata[\\/][^\\/]+[\\/](?:chanakya(?:\s+ai)?|microsoft[\\/](?:credentials|protect))(?:[\\/]|$)|[\\/]config[\\/](?:sam|security|system|software)$/i;
const PROTECTED_SYSTEM_TARGET =
  /^[a-z]:[\\/](?:windows|program files(?: \(x86\))?|programdata|\$recycle\.bin|system volume information|recovery|boot)(?:[\\/]|$)/i;

export const targetSchema = {
  type: { type: 'string', required: true, maxLength: 20 },
  path: { type: 'string', maxLength: 4096 },
  value: { type: 'string', maxLength: 4096 },
};
export async function resolveDocumentTarget(target) {
  if (
    !target ||
    typeof target !== 'object' ||
    Array.isArray(target) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(target)) ||
    Object.keys(target).some((k) => !['type', 'path', 'value'].includes(k))
  )
    fail('TARGET_TYPE_UNSUPPORTED');
  const type = String(target.type).toUpperCase();
  if (type === 'URL') {
    if (
      typeof target.value !== 'string' ||
      target.value.length > 4096 ||
      /[\x00-\x1f]/.test(target.value) ||
      target.path !== undefined
    )
      fail('TARGET_TYPE_UNSUPPORTED');
    let url;
    try {
      url = new URL(target.value);
    } catch {
      fail('TARGET_TYPE_UNSUPPORTED');
    }
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      isBlockedBrowserHost(url.hostname)
    )
      fail('TARGET_TYPE_UNSUPPORTED');
    return { type, value: url.href };
  }
  if (!['FILE', 'FOLDER', 'MEDIA', 'WORKSPACE', 'DOCUMENT', 'UNKNOWN'].includes(type))
    fail('TARGET_TYPE_UNSUPPORTED');
  if (target.value !== undefined) fail('TARGET_TYPE_UNSUPPORTED');
  const p = target.path;
  if (
    typeof p !== 'string' ||
    !/^[A-Za-z]:[\\/]/.test(p) ||
    /[\x00-\x1f"<>|?*%]/.test(p) ||
    p.slice(2).includes(':') ||
    p.split(/[\\/]/).includes('..')
  )
    fail('TARGET_NOT_FOUND');
  let real, stat;
  try {
    // Reject symlinks/junctions on every ancestor component while permitting Windows 8.3 short paths (e.g. ADMINI~1) to expand via realpath.
    const normalizedInput = path.win32.normalize(p);
    const root = path.win32.parse(normalizedInput).root;
    let current = root;
    for (const segment of normalizedInput.slice(root.length).split(/[\\/]+/).filter(Boolean)) {
      current = path.win32.join(current, segment);
      const segStat = await fs.lstat(current);
      if (segStat.isSymbolicLink()) fail('TARGET_TYPE_UNSUPPORTED');
    }
    real = await fs.realpath(p);
    stat = await fs.lstat(real);
  } catch (err) {
    if (err?.code === 'TARGET_TYPE_UNSUPPORTED') throw err;
    fail('TARGET_NOT_FOUND');
  }
  if (
    !/^[A-Za-z]:[\\/]/.test(real) ||
    stat.isSymbolicLink() ||
    (stat.isFile() && stat.nlink !== undefined && stat.nlink > 1)
  )
    fail('TARGET_TYPE_UNSUPPORTED');
  if (SENSITIVE_TARGET_PATH.test(real) || PROTECTED_SYSTEM_TARGET.test(real))
    fail('TARGET_TYPE_UNSUPPORTED');
  if (/\.(exe|com|bat|cmd|ps1|psm1|msi|msp|scr|lnk|url|vbs|vbe|js|jse|wsf|hta|reg|msc|dll|sys|py|sh)$/i.test(real))
    fail('TARGET_TYPE_UNSUPPORTED');
  if (
    (type === 'FOLDER' && !stat.isDirectory()) ||
    (type !== 'FOLDER' && type !== 'UNKNOWN' && !stat.isFile()) ||
    (!stat.isFile() && !stat.isDirectory())
  )
    fail('TARGET_TYPE_UNSUPPORTED');
  return {
    type: type === 'UNKNOWN' ? (stat.isDirectory() ? 'FOLDER' : 'FILE') : type,
    path: path.win32.normalize(real),
  };
}
