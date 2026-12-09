import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

/**
 * Execution-knowledge substrate: what worked (and what failed) when automating an app.
 *
 * Concept adapted from Microsoft UFO² `ufo/experience/summarizer.py` + `ufo/rag/retriever.py`
 * (ExperienceRetriever / DemonstrationRetriever), MIT License, Copyright (c) Microsoft Corporation.
 * Re-implemented for Chanakya; no UFO code copied.
 *
 * Rules (from the integration brief):
 *  - Execution knowledge only. Personal memory (backend/src/memory) and project/document RAG
 *    (vectorService, docqa) stay separate; this store refuses any other scope.
 *  - Unverified traces are never trusted procedures: search returns them only on request and always
 *    with `trusted: false`. Only verified successes are `trusted: true`, and even those are hints that
 *    need a fresh observation (same stance as frontend/tools/apps/AppKnowledgeRegistry.js).
 *  - No field values, typed text, document content, coordinates or credentials are stored: steps keep
 *    tool + action + provider layer + error code only.
 *  - Per-owner isolation; bounded size; atomic file writes.
 *  - Hybrid retrieval: keyword (BM25-style) + metadata (app, outcome) + optional vector similarity
 *    when an `embed` function (e.g. local Ollama nomic-embed-text) is injected. Works fully offline
 *    without it.
 */

const STOP = new Set(
  'a an the to of in on for and or with my me please can you could would it this that then and'.split(
    ' ',
  ),
);
const SECRET = /pass(?:word|code)?|secret|token|api.?key|credential|\botp\b|\bpin\b/i;
export const tokenize = (text) =>
  String(text || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s.]/gu, ' ')
    .split(/\s+/)
    .filter((w) => w && !STOP.has(w) && w.length < 40);

const cleanTask = (task) =>
  String(task || '')
    .replace(/"[^"]*"|'[^']*'/g, '"…"') // quoted user content is never retained
    .replace(/\b[A-Za-z]:\\[^\s]*/g, '<path>')
    .replace(/\S+@\S+\.\S+/g, '<email>')
    .trim()
    .slice(0, 300);

const STEP_FIELDS = ['tool', 'action', 'layer', 'code'];
const NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
function cleanSteps(steps) {
  if (!Array.isArray(steps)) return [];
  return steps.slice(0, 50).map((s) => {
    const out = {};
    for (const k of STEP_FIELDS) if (typeof s?.[k] === 'string' && NAME.test(s[k])) out[k] = s[k];
    if (typeof s?.success === 'boolean') out.success = s.success;
    return out;
  });
}

const cosine = (a, b) => {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0,
    na = 0,
    nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
};

export function createExperienceStore({
  file,
  maxPerOwner = 2000,
  embed = null,
  // The embedding model behind `embed`: vectors are only ever compared with vectors of the same model.
  embedModel = null,
  now = () => new Date().toISOString(),
} = {}) {
  if (!file) throw new Error('Experience store file is required');
  let data = { schemaVersion: 1, kind: 'execution-experience', entries: [] };
  try {
    const loaded = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (loaded?.kind === 'execution-experience' && Array.isArray(loaded.entries)) data = loaded;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const persist = () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    const fd = fs.openSync(tmp, 'w', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(data));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  };

  async function record({
    ownerId,
    appId = null,
    task,
    steps,
    outcome,
    verified = false,
    failureCode = null,
    recovery = null,
    scope = 'execution',
  }) {
    if (scope !== 'execution')
      throw Object.assign(new Error('Only execution knowledge belongs here'), {
        code: 'EXPERIENCE_SCOPE',
      });
    if (ownerId === undefined || ownerId === null || ownerId === '')
      throw Object.assign(new Error('Owner required'), { code: 'EXPERIENCE_OWNER' });
    if (!['success', 'failure'].includes(outcome))
      throw Object.assign(new Error('Invalid outcome'), { code: 'EXPERIENCE_OUTCOME' });
    const text = cleanTask(task);
    if (!text) throw Object.assign(new Error('Task required'), { code: 'EXPERIENCE_TASK' });
    if (SECRET.test(text)) return null; // never learn from tasks that mention secrets
    const entry = {
      id: randomUUID(),
      ownerId: String(ownerId),
      appId: typeof appId === 'string' ? appId.slice(0, 200) : null,
      task: text,
      tokens: tokenize(text),
      steps: cleanSteps(steps),
      outcome,
      // Only a success that passed the existing Verifier counts as verified.
      verified: outcome === 'success' && verified === true,
      failureCode:
        outcome === 'failure' && typeof failureCode === 'string' && NAME.test(failureCode)
          ? failureCode
          : null,
      recovery: typeof recovery === 'string' ? recovery.slice(0, 300) : null,
      at: now(),
    };
    if (embed) {
      try {
        const v = await embed(text);
        if (Array.isArray(v) && v.length && v.length <= 4096 && v.every(Number.isFinite))
          Object.assign(entry, { vector: v, vectorModel: embedModel });
      } catch {
        /* vector is optional; keyword + metadata still work offline */
      }
    }
    data.entries.push(entry);
    const mine = data.entries.filter((e) => e.ownerId === entry.ownerId);
    if (mine.length > maxPerOwner) {
      const drop = new Set(mine.slice(0, mine.length - maxPerOwner).map((e) => e.id));
      data.entries = data.entries.filter((e) => !drop.has(e.id));
    }
    persist();
    return { ...entry, tokens: undefined, vector: undefined };
  }

  async function search({
    ownerId,
    query,
    appId = null,
    limit = 5,
    includeUnverified = false,
    includeFailures = false,
  }) {
    const owner = String(ownerId);
    const pool = data.entries.filter(
      (e) =>
        e.ownerId === owner &&
        (includeFailures || e.outcome === 'success') &&
        (includeUnverified || e.verified || e.outcome === 'failure'),
    );
    if (!pool.length) return [];
    const q = tokenize(query);
    const N = pool.length;
    const df = new Map();
    for (const e of pool) for (const t of new Set(e.tokens)) df.set(t, (df.get(t) || 0) + 1);
    const avg = pool.reduce((s, e) => s + e.tokens.length, 0) / N || 1;
    let qv = null;
    if (embed && q.length) {
      try {
        qv = await embed(String(query));
      } catch {
        qv = null;
      }
    }
    const k1 = 1.2,
      b = 0.75;
    const scored = pool.map((e) => {
      let keyword = 0;
      for (const t of q) {
        const f = e.tokens.filter((x) => x === t).length;
        if (!f) continue;
        const idf = Math.log(1 + (N - df.get(t) + 0.5) / (df.get(t) + 0.5));
        keyword += (idf * f * (k1 + 1)) / (f + k1 * (1 - b + (b * e.tokens.length) / avg));
      }
      const metadata =
        (appId && e.appId && e.appId.toLowerCase() === String(appId).toLowerCase() ? 1 : 0) +
        (e.verified ? 0.5 : 0);
      const vector = qv && e.vector && (e.vectorModel ?? null) === (embedModel ?? null) ? cosine(qv, e.vector) : 0;
      return { e, score: keyword + metadata + 2 * vector, keyword };
    });
    return scored
      .filter((s) => s.keyword > 0 || s.score >= 1.5)
      .sort((a, b2) => b2.score - a.score)
      .slice(0, Math.max(1, Math.min(limit, 20)))
      .map(({ e, score }) => ({
        id: e.id,
        appId: e.appId,
        task: e.task,
        steps: e.steps,
        outcome: e.outcome,
        verified: e.verified,
        failureCode: e.failureCode,
        recovery: e.recovery,
        at: e.at,
        score: Number(score.toFixed(4)),
        trusted: e.verified === true && e.outcome === 'success',
        requiresFreshObservation: true,
      }));
  }

  /** Most frequent failure codes for an app, with the last recorded recovery for each. */
  function failurePatterns({ ownerId, appId = null, limit = 10 }) {
    const counts = new Map();
    for (const e of data.entries)
      if (
        e.ownerId === String(ownerId) &&
        e.outcome === 'failure' &&
        e.failureCode &&
        (!appId || e.appId === appId)
      ) {
        const c = counts.get(e.failureCode) || {
          code: e.failureCode,
          count: 0,
          lastRecovery: null,
        };
        c.count++;
        if (e.recovery) c.lastRecovery = e.recovery;
        counts.set(e.failureCode, c);
      }
    return [...counts.values()].sort((a, b) => b.count - a.count).slice(0, limit);
  }

  function forget({ ownerId, id }) {
    const before = data.entries.length;
    data.entries = data.entries.filter((e) => !(e.ownerId === String(ownerId) && e.id === id));
    if (data.entries.length !== before) persist();
    return before !== data.entries.length;
  }

  return {
    record,
    search,
    failurePatterns,
    forget,
    get size() {
      return data.entries.length;
    },
  };
}
