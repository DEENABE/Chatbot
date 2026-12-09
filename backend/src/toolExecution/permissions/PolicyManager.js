/**
 * @module toolExecution/permissions/PolicyManager
 * @description Manages security policies, permission level hierarchy, path
 * restrictions, protected Windows directories/processes/services, and
 * anti-escalation rules.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as appConfig } from '../../config.js';
import { PERMISSION_LEVELS, PERMISSION_RANK } from '../registry/ToolDefinition.js';
import { validateWindowsPath } from '../validation/SchemaValidator.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

const PROTECTED_SYSTEM_DIRS =
  /^[a-z]:[\\/](?:windows|program files(?: \(x86\))?|programdata|\$recycle\.bin|system volume information|recovery|boot)(?:[\\/]|$)/i;

const SENSITIVE_FILE_PATTERNS =
  /(?:^|[\\/])(?:\.ssh|\.aws|\.azure|\.gnupg|\.kube|credentials?|secrets?|tokens?|vault|sam|security|protect|login data|local state|cookies|web data|key[34]\.db|logins\.json|\.env(?:\..*)?|id_rsa|id_ed25519|id_ecdsa|id_dsa|\.npmrc|\.pypirc|\.netrc|\.git-credentials|password-reset-token\.txt|db\.sqlite(?:-wal|-shm)?|db_store\.json|confirmations\.json|explorer-approved-roots\.json|app-permissions\.json|app-registry\.json)(?:[\\/]|$)|[\\/]start menu[\\/]programs[\\/]startup(?:[\\/]|$)|\.(?:pem|key|pfx|p12|kdbx|jks|keystore)$/i;

const PROTECTED_SERVICES = new Set([
  'windefend',
  'mpssvc',
  'sense',
  'wscsvc',
  'securityhealthservice',
  'wuauserv',
  'eventlog',
  'lsass',
  'rpcss',
  'dcomlaunch',
]);

const PROTECTED_PROCESSES = new Set([
  'wininit',
  'csrss',
  'winlogon',
  'services',
  'lsass',
  'smss',
  'system',
  'ntoskrnl',
  'svchost',
  'wininit.exe',
  'csrss.exe',
  'winlogon.exe',
  'services.exe',
  'lsass.exe',
  'smss.exe',
]);

const BLOCKED_SHELL_APPS = new Set([
  'powershell',
  'powershell.exe',
  'pwsh',
  'pwsh.exe',
  'cmd',
  'cmd.exe',
  'command prompt',
  'wt',
  'wt.exe',
  'windows terminal',
  'regedit',
  'regedit.exe',
  'registry editor',
  'wscript',
  'wscript.exe',
  'cscript',
  'cscript.exe',
  'mshta',
  'mshta.exe',
]);

function isInsideRoot(rootDir, targetPath) {
  const normRoot = path.resolve(rootDir).toLowerCase().replace(/[\\/]+$/, '');
  const normTarget = path.resolve(targetPath).toLowerCase();
  return normTarget === normRoot || normTarget.startsWith(normRoot + path.sep);
}

export class PolicyManager {
  /**
   * @param {Object} [options={}]
   * @param {string[]} [options.readRoots=[]] - Allowed read directory roots (if non-empty, enforces root containment).
   * @param {string[]} [options.writeRoots=[]] - Allowed write directory roots (if non-empty, enforces root containment).
   * @param {boolean} [options.requireModifyConfirmation=false] - Whether MODIFY level also requires user confirmation.
   * @param {Set<string>} [options.disabledTools]
   */
  constructor(options = {}) {
    this.readRoots = Array.isArray(options.readRoots) ? [...options.readRoots] : [];
    this.writeRoots = Array.isArray(options.writeRoots) ? [...options.writeRoots] : [];
    this.requireRoots = Boolean(options.requireRoots);
    this.protectedRoots = Array.isArray(options.protectedRoots)
      ? [...options.protectedRoots]
      : [
          path.join(appConfig.appDataPath, 'storage'),
          path.join(REPO_ROOT, 'backend'),
          path.join(REPO_ROOT, 'frontend'),
        ];
    this.requireModifyConfirmation = Boolean(options.requireModifyConfirmation);
  }

  /**
   * Check a Windows filesystem path against protected directories, sensitive files,
   * symlink/traversal rules, and optional read/write roots.
   *
   * @param {string} inputPath
   * @param {Object} [options={}]
   * @param {boolean} [options.write=false]
   * @returns {{ allowed: boolean, reasonCode?: string, message?: string, resolvedPath?: string }}
   */
  checkPath(inputPath, { write = false } = {}) {
    const basic = validateWindowsPath(inputPath, { allowUnc: false });
    if (!basic.valid) {
      return {
        allowed: false,
        reasonCode: 'DISALLOWED_PATH',
        message: basic.error || 'Invalid or unsafe file path.',
      };
    }

    // Reject Windows 8.3 short names (~) and environment variable syntax (%) which can evade path filters
    if (/[~%]/.test(inputPath)) {
      return {
        allowed: false,
        reasonCode: 'DISALLOWED_PATH',
        message: 'Short 8.3 file names and environment variable placeholders are not permitted.',
      };
    }

    const resolved = path.win32.resolve(inputPath);

    if (SENSITIVE_FILE_PATTERNS.test(resolved)) {
      return {
        allowed: false,
        reasonCode: write ? 'DISALLOWED_PATH' : 'SENSITIVE_READ',
        message: 'Access to credential, key, or secret locations is blocked by policy.',
      };
    }

    if (PROTECTED_SYSTEM_DIRS.test(resolved)) {
      return {
        allowed: false,
        reasonCode: 'PROTECTED_DIRECTORY',
        message: `Access to protected Windows system directory is denied: '${resolved}'.`,
      };
    }

    if (this.protectedRoots.some((root) => root && isInsideRoot(root, resolved))) {
      return {
        allowed: false,
        reasonCode: 'PROTECTED_DIRECTORY',
        message: 'Access to application code or internal storage directories is denied.',
      };
    }

    // Check symlink, realpath containment, and hardlink traversal on existing path components
    if (process.platform === 'win32') {
      let current = path.win32.parse(resolved).root;
      const parts = resolved.slice(current.length).split(/[\\/]/).filter(Boolean);
      for (const part of parts) {
        current = path.win32.join(current, part);
        try {
          const stat = fs.lstatSync(current);
          if (stat.isSymbolicLink()) {
            return {
              allowed: false,
              reasonCode: 'DISALLOWED_PATH',
              message: 'Symbolic links are not permitted in tool file paths.',
            };
          }
          if (stat.isFile() && stat.nlink > 1) {
            return {
              allowed: false,
              reasonCode: 'DISALLOWED_PATH',
              message: 'Hard-linked files are not permitted in tool file paths.',
            };
          }
          const real = fs.realpathSync.native(current);
          if (real.toLowerCase() !== current.toLowerCase()) {
            return {
              allowed: false,
              reasonCode: 'DISALLOWED_PATH',
              message: 'Aliased or reparse-point file paths are not permitted.',
            };
          }
        } catch (err) {
          if (err.code !== 'ENOENT') {
            return {
              allowed: false,
              reasonCode: 'DISALLOWED_PATH',
              message: 'Unable to verify file path safety.',
            };
          }
        }
      }
    }

    const roots = write ? this.writeRoots : this.readRoots;
    if (this.requireRoots && roots.length === 0) {
      return {
        allowed: false,
        reasonCode: 'DISALLOWED_PATH',
        message: 'No approved workspace or document roots are configured for filesystem access.',
      };
    }
    if (roots.length > 0 && !roots.some((root) => isInsideRoot(root, resolved))) {
      return {
        allowed: false,
        reasonCode: 'DISALLOWED_PATH',
        message: 'Path is outside the approved workspace or document roots.',
      };
    }

    return { allowed: true, resolvedPath: resolved };
  }

  /**
   * Evaluate domain-specific security policies on tool parameters.
   *
   * @param {import('../registry/ToolDefinition.js').ToolDefinition} toolDef
   * @param {Object} params
   * @returns {{ allowed: boolean, reasonCode?: string, message?: string }}
   */
  checkParametersPolicy(toolDef, params = {}) {
    const name = toolDef.name;
    const isWrite =
      PERMISSION_RANK[toolDef.permissionLevel] >= PERMISSION_RANK[PERMISSION_LEVELS.WRITE];

    // 1. File path checks
    if (name.startsWith('file.') || name === 'document.generate') {
      for (const key of ['path', 'source', 'destination']) {
        if (params[key] !== undefined) {
          const writeTarget =
            key === 'destination' ||
            (key === 'source' ? ['file.move', 'file.moveFile'].includes(name) : isWrite);
          const pathCheck = this.checkPath(params[key], { write: writeTarget });
          if (!pathCheck.allowed) {
            return pathCheck;
          }
        }
      }
      if (['file.delete', 'file.deleteFile'].includes(name) && params.recursive === true) {
        return {
          allowed: false,
          reasonCode: 'CRITICAL_OPERATION',
          message: 'Recursive directory deletion is blocked by central policy.',
        };
      }
    }

    // 2. Application launch checks (prevent launching interactive shells via app.open)
    if (name.startsWith('app.')) {
      const targetApp = String(params.app_name || params.query || params.app || '')
        .trim()
        .toLowerCase();
      if (targetApp && BLOCKED_SHELL_APPS.has(targetApp)) {
        return {
          allowed: false,
          reasonCode: 'SHELL_EXECUTION_BLOCKED',
          message: `Launching interactive shell or registry editor '${targetApp}' via app tools is forbidden.`,
        };
      }
    }

    // 3. Windows service protection
    if (
      (name.startsWith('services.') || name.startsWith('windows.service.')) &&
      toolDef.permissionLevel !== PERMISSION_LEVELS.READ
    ) {
      const svc = String(params.name || '')
        .trim()
        .toLowerCase();
      if (PROTECTED_SERVICES.has(svc)) {
        return {
          allowed: false,
          reasonCode: 'CRITICAL_OPERATION',
          message: `Windows service '${params.name}' is a protected critical system service and cannot be modified.`,
        };
      }
    }

    // 4. Process protection
    if (name === 'process.kill' && params.name) {
      const proc = String(params.name).trim().toLowerCase();
      if (PROTECTED_PROCESSES.has(proc)) {
        return {
          allowed: false,
          reasonCode: 'CRITICAL_OPERATION',
          message: `Process '${params.name}' is a protected Windows system process.`,
        };
      }
    }
    if (name === 'process.kill' && params.pid !== undefined && params.pid <= 4) {
      return {
        allowed: false,
        reasonCode: 'CRITICAL_OPERATION',
        message: 'Terminating kernel/system PIDs is forbidden.',
      };
    }

    // 5. Registry protection
    if (name.startsWith('registry.')) {
      const keyPath = String(params.keyPath || '');
      if (!/^HKCU\\Software\\Chanakya(?:\\[A-Za-z0-9 _.-]+)*$/i.test(keyPath)) {
        return {
          allowed: false,
          reasonCode:
            toolDef.permissionLevel === PERMISSION_LEVELS.READ
              ? 'SENSITIVE_READ'
              : 'CRITICAL_OPERATION',
          message: 'Registry access outside HKCU\\Software\\Chanakya is forbidden.',
        };
      }
    }

    // 6. Browser URL scheme protection
    if (name.startsWith('browser.') && params.url !== undefined) {
      try {
        const parsed = new URL(params.url);
        if (!['http:', 'https:'].includes(parsed.protocol)) {
          return {
            allowed: false,
            reasonCode: 'DISALLOWED_URL_SCHEME',
            message: `Browser navigation only permits http: and https: URLs (received '${parsed.protocol}').`,
          };
        }
      } catch {
        return {
          allowed: false,
          reasonCode: 'INVALID_URL',
          message: 'Browser navigation requires a valid HTTP/HTTPS URL.',
        };
      }
    }

    return { allowed: true };
  }

  /**
   * Determine if a tool requires explicit human confirmation under current policy.
   *
   * @param {import('../registry/ToolDefinition.js').ToolDefinition} toolDef
   * @returns {boolean}
   */
  requiresConfirmation(toolDef) {
    if (toolDef.confirmationRequired) return true;
    if (toolDef.permissionLevel === PERMISSION_LEVELS.DANGEROUS) return true;
    if (this.requireModifyConfirmation && toolDef.permissionLevel === PERMISSION_LEVELS.MODIFY) {
      return true;
    }
    return false;
  }
}
