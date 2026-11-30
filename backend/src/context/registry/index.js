/**
 * Context-engine registry: the intents the engine can resolve (intents.json) and the vocabulary it reasons with
 * (lexicon.json). Both are configuration. A deployment adds an intent, a slot, an operation cue or a Tamil synonym by
 * editing JSON — or at runtime with registerIntent()/registerOperation() — and the classifier retrains from the new
 * seeds on next use (its cache key is a digest of this registry). Nothing here executes anything.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const INTENTS_FILE = path.join(here, 'intents.json');
export const LEXICON_FILE = path.join(here, 'lexicon.json');

const ID = /^[A-Z][A-Z0-9_]{1,47}$/;
const SLOT = /^[a-z][a-z0-9_]{0,47}$/;
const KINDS = new Set(['task', 'conversational', 'action', 'meta']);
const OUTPUT_KINDS = new Set(['text', 'chart', 'table', 'file', 'code', 'number', 'none']);

/** Validate an intents document; throws with every problem listed. */
export function validateIntents(doc) {
  const problems = [];
  if (!doc || !Array.isArray(doc.intents))
    throw new Error('intents.json must have an "intents" array');
  const slotTypes = new Set(Object.keys(doc.slotTypes || {}));
  const seen = new Set();
  for (const [i, intent] of doc.intents.entries()) {
    const where = `intents[${i}]`;
    if (!ID.test(intent?.id || '')) problems.push(`${where}.id must be UPPER_SNAKE_CASE`);
    if (seen.has(intent?.id)) problems.push(`${where}.id "${intent.id}" is duplicated`);
    seen.add(intent?.id);
    if (!KINDS.has(intent?.kind)) problems.push(`${where}.kind must be one of ${[...KINDS]}`);
    if (!OUTPUT_KINDS.has(intent?.outputKind))
      problems.push(`${where}.outputKind must be one of ${[...OUTPUT_KINDS]}`);
    if (typeof intent?.description !== 'string' || !intent.description.trim())
      problems.push(`${where}.description is required`);
    if (!Array.isArray(intent?.seeds) || intent.seeds.some((s) => typeof s !== 'string'))
      problems.push(`${where}.seeds must be an array of strings`);
    if (!Array.isArray(intent?.pipeline) || intent.pipeline.some((s) => typeof s !== 'string'))
      problems.push(`${where}.pipeline must be an array of capability ids`);
    for (const [name, slot] of Object.entries(intent?.slots || {})) {
      if (!SLOT.test(name)) problems.push(`${where}.slots.${name}: invalid slot name`);
      if (slotTypes.size && !slotTypes.has(slot?.type))
        problems.push(`${where}.slots.${name}: unknown slot type "${slot?.type}"`);
    }
    for (const name of intent?.required || [])
      if (!intent.slots?.[name]) problems.push(`${where}.required names unknown slot "${name}"`);
  }
  if (doc.fallbackIntent && !seen.has(doc.fallbackIntent))
    problems.push(`fallbackIntent "${doc.fallbackIntent}" is not registered`);
  if (problems.length)
    throw new Error(`Invalid context intent registry:\n- ${problems.join('\n- ')}`);
  return doc;
}

export function validateLexicon(doc) {
  const problems = [];
  if (!doc?.operations || typeof doc.operations !== 'object') problems.push('operations missing');
  for (const [id, op] of Object.entries(doc?.operations || {})) {
    if (!ID.test(id)) problems.push(`operation ${id} must be UPPER_SNAKE_CASE`);
    if (!Array.isArray(op.cues) || !Array.isArray(op.seeds))
      problems.push(`operation ${id} needs cues and seeds arrays`);
  }
  for (const key of ['chartTypes', 'formats', 'canonical', 'datasetPools'])
    if (!doc?.[key] || typeof doc[key] !== 'object') problems.push(`${key} missing`);
  if (problems.length) throw new Error(`Invalid context lexicon:\n- ${problems.join('\n- ')}`);
  return doc;
}

const lower = (list) =>
  [...new Set((list || []).map((s) => String(s).toLowerCase().trim()))].filter(Boolean);
const byLength = (list) => [...list].sort((a, b) => b.length - a.length);

/** Phrase lookups compiled once per registry version. */
function compileLexicon(lexicon) {
  const synonymMap = (groups) => {
    const out = [];
    for (const [canonical, phrases] of Object.entries(groups || {}))
      for (const phrase of lower(phrases)) out.push({ phrase, canonical });
    return out.sort((a, b) => b.phrase.length - a.phrase.length);
  };
  const operations = Object.fromEntries(
    Object.entries(lexicon.operations).map(([id, op]) => [
      id,
      { ...op, id, cues: byLength(lower(op.cues)), needs: op.needs || [] },
    ]),
  );
  return {
    operations,
    chartTypes: synonymMap(lexicon.chartTypes),
    formats: synonymMap(lexicon.formats),
    chartNouns: lower(lexicon.chartNouns),
    visualForms: byLength(lower(lexicon.visualForms)),
    documentNouns: byLength(lower(lexicon.documentNouns)),
    outputNouns: lower(lexicon.outputNouns),
    languages: lower(lexicon.languages),
    programmingLanguages: lower(lexicon.programmingLanguages),
    referenceWords: new Set(lower(lexicon.referenceWords)),
    continuationStarters: byLength(lower(lexicon.continuationStarters)),
    newTopicCues: byLength(lower(lexicon.newTopicCues)),
    mathLeads: byLength(lower(lexicon.mathLeads)),
    mathWords: Object.fromEntries(
      Object.entries(lexicon.mathWords || {}).map(([op, words]) => [op, byLength(lower(words))]),
    ),
    rangeConnectors: byLength(lower(lexicon.rangeConnectors)),
    rangeStarters: byLength(lower(lexicon.rangeStarters)),
    months: lower(lexicon.months),
    companySuffixes: new Set(lower(lexicon.companySuffixes)),
    personCues: new Set(lower(lexicon.personCues)),
    canonicalPhrases: Object.entries(lexicon.canonical?.phrases || {})
      .map(([from, to]) => [String(from).toLowerCase(), String(to).toLowerCase()])
      .sort((a, b) => b[0].length - a[0].length),
    canonicalWords: new Map(
      Object.entries(lexicon.canonical?.words || {}).map(([from, to]) => [
        String(from).toLowerCase(),
        String(to).toLowerCase(),
      ]),
    ),
    stopwords: new Set(lower(lexicon.stopwords)),
    nonTopicWords: new Set(lower(lexicon.nonTopicWords)),
    phatic: new Set(lower(lexicon.phatic)),
    additiveWords: new Set(lower(lexicon.additiveWords)),
    phaticWords: new Set(
      lower(lexicon.phatic)
        .flatMap((p) => p.split(' '))
        .concat(['bro', 'da', 'sir', 'madam', 'friend', 'buddy', 'so', 'much', 'very']),
    ),
    intentCues: Object.fromEntries(
      Object.entries(lexicon.intentCues || {})
        .filter(([id, list]) => ID.test(id) && Array.isArray(list))
        .map(([id, list]) => [id, byLength(lower(list))]),
    ),
    pools: lexicon.datasetPools || {},
  };
}

export function createContextRegistry(intentsDoc, lexiconDoc) {
  validateIntents(intentsDoc);
  validateLexicon(lexiconDoc);
  const intents = intentsDoc.intents.map((intent) => ({
    required: [],
    slots: {},
    ...intent,
  }));
  const operationsDoc = { ...lexiconDoc.operations };
  let compiled = compileLexicon({ ...lexiconDoc, operations: operationsDoc });
  const byId = new Map(intents.map((intent) => [intent.id, intent]));
  let version = 0;
  const digest = () =>
    crypto
      .createHash('sha256')
      .update(
        JSON.stringify({ intents, operations: operationsDoc, pools: lexiconDoc.datasetPools }),
      )
      .digest('hex')
      .slice(0, 16);
  let currentDigest = digest();
  const listeners = new Set();
  const changed = () => {
    version += 1;
    compiled = compileLexicon({ ...lexiconDoc, operations: operationsDoc });
    currentDigest = digest();
    for (const listener of listeners) listener();
  };

  return {
    fallbackIntent: intentsDoc.fallbackIntent || 'GENERAL_QA',
    slotTypes: { ...(intentsDoc.slotTypes || {}) },
    intents: () => intents,
    ids: () => intents.map((intent) => intent.id),
    get: (id) => byId.get(id) || null,
    has: (id) => byId.has(id),
    /** Task intents keep state across turns (charts, conversions, analyses, answers). */
    isTaskIntent: (id) => ['task'].includes(byId.get(id)?.kind),
    lexicon: () => compiled,
    operations: () => compiled.operations,
    operationIds: () => Object.keys(compiled.operations),
    version: () => version,
    digest: () => currentDigest,
    onChange: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /**
     * Add (or replace) an intent at runtime. The definition is validated exactly like intents.json; the classifier
     * retrains on next use because the registry digest changes.
     */
    registerIntent(definition) {
      const next = { required: [], slots: {}, ...definition };
      validateIntents({
        slotTypes: intentsDoc.slotTypes,
        intents: [...intents.filter((i) => i.id !== next.id), next],
      });
      const index = intents.findIndex((intent) => intent.id === next.id);
      if (index >= 0) intents[index] = next;
      else intents.push(next);
      byId.set(next.id, next);
      changed();
      return next;
    },
    registerOperation(id, definition) {
      validateLexicon({ ...lexiconDoc, operations: { [id]: definition } });
      operationsDoc[id] = definition;
      changed();
      return compiled.operations[id];
    },
  };
}

let shared = null;
export function contextRegistry() {
  if (!shared)
    shared = createContextRegistry(
      JSON.parse(fs.readFileSync(INTENTS_FILE, 'utf8')),
      JSON.parse(fs.readFileSync(LEXICON_FILE, 'utf8')),
    );
  return shared;
}
/** Tests only: a fresh registry (optionally from documents). */
export function resetContextRegistry(intentsDoc = null, lexiconDoc = null) {
  shared =
    intentsDoc || lexiconDoc
      ? createContextRegistry(
          intentsDoc || JSON.parse(fs.readFileSync(INTENTS_FILE, 'utf8')),
          lexiconDoc || JSON.parse(fs.readFileSync(LEXICON_FILE, 'utf8')),
        )
      : null;
  return shared;
}
