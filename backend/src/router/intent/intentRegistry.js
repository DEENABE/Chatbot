/**
 * Intent registry: the single list of intents the hybrid router may return.
 *
 * Intents live in intents.json (configuration, not code). Adding an intent means adding an entry there, adding
 * labelled examples to the dataset and retraining; the routing engine itself does not change. A disabled intent is
 * never returned: the classifier's probability for it is dropped and the remaining ones are renormalised.
 *
 * `targetAgent` must be an existing logical agent from services/agentProfiles.js. The registry never grants tools:
 * `requiresComputer` only says the intent *describes* a computer action. Whether computer tools are admitted stays
 * with the existing admission policy (orchestrator/ComputerTaskPolicy.computerTask).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENT_PROFILES } from '../../services/agentProfiles.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const REGISTRY_FILE = path.join(here, 'intents.json');

const ID = /^[A-Z][A-Z0-9_]{1,47}$/;

/** Validate a registry document. Throws with every problem listed. */
export function validateRegistry(doc) {
  const problems = [];
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.intents))
    throw new Error('Intent registry must be an object with an "intents" array.');
  const seen = new Set();
  for (const [index, intent] of doc.intents.entries()) {
    const where = `intents[${index}]`;
    if (!intent || typeof intent !== 'object') {
      problems.push(`${where} is not an object`);
      continue;
    }
    if (!ID.test(intent.id || '')) problems.push(`${where}.id must be UPPER_SNAKE_CASE`);
    if (seen.has(intent.id)) problems.push(`${where}.id "${intent.id}" is duplicated`);
    seen.add(intent.id);
    if (typeof intent.description !== 'string' || !intent.description.trim())
      problems.push(`${where}.description is required`);
    if (!Array.isArray(intent.examples)) problems.push(`${where}.examples must be an array`);
    if (!Array.isArray(intent.subIntents) || intent.subIntents.some((s) => !ID.test(s)))
      problems.push(`${where}.subIntents must be UPPER_SNAKE_CASE ids`);
    if (!AGENT_PROFILES[intent.targetAgent])
      problems.push(`${where}.targetAgent "${intent.targetAgent}" is not a known agent`);
    if (!Number.isFinite(intent.priority)) problems.push(`${where}.priority must be a number`);
    if (typeof intent.enabled !== 'boolean') problems.push(`${where}.enabled must be boolean`);
  }
  if (doc.fallbackIntent && !seen.has(doc.fallbackIntent))
    problems.push(`fallbackIntent "${doc.fallbackIntent}" is not a registered intent`);
  if (problems.length) throw new Error(`Invalid intent registry:\n- ${problems.join('\n- ')}`);
  return doc;
}

export function createRegistry(doc) {
  validateRegistry(doc);
  const all = doc.intents.map((intent) => Object.freeze({ ...intent }));
  const byId = new Map(all.map((intent) => [intent.id, intent]));
  const enabled = all.filter((intent) => intent.enabled);
  const fallbackIntent = doc.fallbackIntent || enabled[0]?.id;
  return Object.freeze({
    version: doc.version ?? 1,
    fallbackIntent,
    all: () => all,
    enabled: () => enabled,
    ids: () => enabled.map((intent) => intent.id),
    get: (id) => byId.get(id) || null,
    isEnabled: (id) => !!byId.get(id)?.enabled,
    isSubIntent: (id, sub) => !!byId.get(id)?.subIntents.includes(sub),
    /** Does carrying out this intent mean acting on the computer (as opposed to answering)? */
    requiresComputer: (id) => !!byId.get(id)?.requiresComputer,
    priority: (id) => byId.get(id)?.priority ?? 0,
  });
}

let cached = null;
export function intentRegistry() {
  if (!cached) cached = createRegistry(JSON.parse(fs.readFileSync(REGISTRY_FILE, 'utf8')));
  return cached;
}
/** Tests only. */
export function resetIntentRegistry(doc = null) {
  cached = doc ? createRegistry(doc) : null;
}
