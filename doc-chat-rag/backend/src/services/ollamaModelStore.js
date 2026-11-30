// Where Ollama keeps its models, for one diagnosis: the server is running but lists no models
// while its configured models folder has some. That happens after the models folder is moved
// (for example to D:\.ollama\models with OLLAMA_MODELS): Ollama reads OLLAMA_MODELS only when
// it starts, so a server started before the change still looks in the old, now-empty folder.
// The app never reads or writes model files itself; it only talks to Ollama over HTTP.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const REGISTRY_KEYS = [
  'HKCU\\Environment',
  'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment',
];

/** OLLAMA_MODELS as saved in the Windows user/system environment (new processes see it). */
export function savedOllamaModelsSetting({ run = spawnSync, platform = process.platform } = {}) {
  if (platform !== 'win32') return [];
  const folders = [];
  for (const key of REGISTRY_KEYS) {
    try {
      const result = run('reg', ['query', key, '/v', 'OLLAMA_MODELS'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 3000,
      });
      const value = String(result.stdout || '').match(
        /OLLAMA_MODELS\s+REG_(?:EXPAND_)?SZ\s+(.+)/i,
      )?.[1];
      if (value?.trim())
        folders.push(
          value.trim().replace(/%([^%]+)%/g, (_, name) => process.env[name] ?? `%${name}%`),
        );
    } catch {
      /* not readable: ignore */
    }
  }
  return folders;
}

/** Candidate models folders: this process's OLLAMA_MODELS, the saved setting, the default. */
export function ollamaModelFolders(options = {}) {
  const candidates = [
    process.env.OLLAMA_MODELS,
    ...savedOllamaModelsSetting(options),
    path.join(options.home || os.homedir(), '.ollama', 'models'),
  ].filter(Boolean);
  return [...new Set(candidates.map((folder) => path.resolve(folder)))];
}

/** Number of model tags in a models folder (one manifest file per tag). */
export function countModelManifests(folder, { maxEntries = 5000 } = {}) {
  const root = path.join(folder, 'manifests');
  let count = 0;
  let seen = 0;
  const walk = (dir, depth) => {
    if (depth > 6 || seen > maxEntries) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      seen++;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), depth + 1);
      else if (entry.isFile()) count++;
    }
  };
  walk(root, 0);
  return count;
}

let cached = null;
/**
 * A sentence explaining an empty model list when a models folder does contain models, else ''.
 * Cached for a minute: it runs only on the "no installed model" error path.
 */
export function emptyModelListHint(options = {}) {
  if (!options.refresh && cached && Date.now() - cached.at < 60_000) return cached.hint;
  let hint = '';
  for (const folder of ollamaModelFolders(options)) {
    const count = countModelManifests(folder);
    if (count) {
      hint = `Ollama is running but lists no models, while ${folder} contains ${count}. Ollama reads its models folder (OLLAMA_MODELS) only when it starts: quit Ollama from the system tray and start it again.`;
      break;
    }
  }
  cached = { at: Date.now(), hint };
  return hint;
}
