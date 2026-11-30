/**
 * Model versioning, activation and rollback for the intent classifier.
 *
 * Two locations:
 *   - BUNDLED (src/router/ml/models/<version>/model.json): shipped with the app, read-only at runtime.
 *   - USER (<APP_DATA_PATH>/storage/intent-router/models/<version>/model.json): models retrained on this PC by the
 *     explicit admin retrain operation.
 * Each location has an active.json ({version, previous, activatedAt}). The USER pointer wins when it names a model
 * that exists and loads; otherwise the bundled active model is used. A model that fails its integrity check is
 * never used; the router then runs on heuristics + fallback only (and says so in its status).
 *
 * The classifier is loaded once and cached; activation/rollback swap the cached instance atomically.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../../config.js';
import { loadClassifier, validateModelDocument } from './classifier.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const BUNDLED_MODELS_DIR = path.join(here, 'models');
export const userModelsDir = () =>
  process.env.INTENT_ROUTER_MODELS_DIR ||
  path.join(config.appDataPath, 'storage', 'intent-router', 'models');

const VERSION = /^v\d{1,6}$/;
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const modelFile = (dir, version) => path.join(dir, version, 'model.json');

function writeAtomic(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temp, content);
  fs.renameSync(temp, file);
}

export function versionsIn(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() &&
        VERSION.test(entry.name) &&
        fs.existsSync(modelFile(dir, entry.name)),
    )
    .map((entry) => entry.name)
    .sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
}

export function nextVersionName(...dirs) {
  const all = [BUNDLED_MODELS_DIR, userModelsDir(), ...dirs].flatMap((dir) => versionsIn(dir));
  const max = all.reduce((best, version) => Math.max(best, Number(version.slice(1))), 0);
  return `v${max + 1}`;
}

export function saveModelVersion(model, dir = userModelsDir()) {
  if (!VERSION.test(model.version || ''))
    throw new Error(`invalid model version "${model.version}"`);
  validateModelDocument(model);
  const file = modelFile(dir, model.version);
  if (fs.existsSync(file)) throw new Error(`model ${model.version} already exists in ${dir}`);
  writeAtomic(file, JSON.stringify(model));
  return file;
}

export function readActivePointer(dir) {
  const file = path.join(dir, 'active.json');
  try {
    const pointer = readJson(file);
    return VERSION.test(pointer?.version || '') ? pointer : null;
  } catch {
    return null;
  }
}

/** Point `dir`'s active.json at `version`. The version must exist in `dir` or in the bundled directory. */
export function setActiveVersion(version, dir = userModelsDir()) {
  if (!VERSION.test(version || '')) throw new Error(`invalid model version "${version}"`);
  if (
    !fs.existsSync(modelFile(dir, version)) &&
    !fs.existsSync(modelFile(BUNDLED_MODELS_DIR, version))
  )
    throw new Error(`model ${version} does not exist`);
  const current =
    readActivePointer(dir) ||
    (dir !== BUNDLED_MODELS_DIR ? readActivePointer(BUNDLED_MODELS_DIR) : null);
  writeAtomic(
    path.join(dir, 'active.json'),
    JSON.stringify(
      {
        version,
        previous:
          current?.version && current.version !== version
            ? current.version
            : (current?.previous ?? null),
        activatedAt: new Date().toISOString(),
      },
      null,
      2,
    ),
  );
  resetClassifierCache();
  return { version, previous: current?.version ?? null };
}

/** Where a version's file lives (user copy first). */
export function locateVersion(version) {
  for (const dir of [userModelsDir(), BUNDLED_MODELS_DIR])
    if (fs.existsSync(modelFile(dir, version))) return modelFile(dir, version);
  return null;
}

export function listModelVersions() {
  const active = activeVersionName();
  const seen = new Map();
  for (const [source, dir] of [
    ['bundled', BUNDLED_MODELS_DIR],
    ['user', userModelsDir()],
  ])
    for (const version of versionsIn(dir)) {
      try {
        const model = readJson(modelFile(dir, version));
        seen.set(version, {
          version,
          source,
          createdAt: model.createdAt,
          metrics: model.metrics,
          thresholds: model.thresholds,
          active: version === active,
        });
      } catch (error) {
        seen.set(version, { version, source, error: error.message, active: version === active });
      }
    }
  return [...seen.values()].sort((a, b) => Number(a.version.slice(1)) - Number(b.version.slice(1)));
}

export function activeVersionName() {
  const user = readActivePointer(userModelsDir());
  if (user && locateVersion(user.version)) return user.version;
  return readActivePointer(BUNDLED_MODELS_DIR)?.version ?? null;
}

/** Roll back to `version`, or to the previously active version. */
export function rollbackModel(version) {
  const target =
    version ||
    readActivePointer(userModelsDir())?.previous ||
    readActivePointer(BUNDLED_MODELS_DIR)?.version;
  if (!target) throw new Error('there is no previous model version to roll back to');
  return setActiveVersion(target, userModelsDir());
}

// ---- cached runtime classifier ------------------------------------------------------------------------------------
let cache = null; // { key, classifier, error }

export function resetClassifierCache() {
  cache = null;
}

/**
 * The active classifier, loaded once. Falls back to the bundled active model if the user's model is unusable.
 * @returns {{classifier: object|null, error: string|null, version: string|null}}
 */
export function activeClassifier({ enabledIntents = null } = {}) {
  const version = activeVersionName();
  const key = `${version}|${enabledIntents ? [...enabledIntents].sort().join(',') : '*'}`;
  if (cache?.key === key) return cache;
  const attempts = [];
  const candidates = [version, readActivePointer(BUNDLED_MODELS_DIR)?.version].filter(Boolean);
  for (const candidate of [...new Set(candidates)]) {
    const file = locateVersion(candidate);
    if (!file) {
      attempts.push(`${candidate}: missing`);
      continue;
    }
    try {
      const classifier = loadClassifier(readJson(file), { enabledIntents });
      cache = {
        key,
        classifier,
        error: attempts.length ? attempts.join('; ') : null,
        version: candidate,
      };
      if (attempts.length) console.warn(`[intent-router] using ${candidate}; ${cache.error}`);
      return cache;
    } catch (error) {
      attempts.push(`${candidate}: ${error.message}`);
    }
  }
  cache = {
    key,
    classifier: null,
    error: attempts.join('; ') || 'no model installed',
    version: null,
  };
  console.warn(`[intent-router] classifier unavailable: ${cache.error}`);
  return cache;
}
