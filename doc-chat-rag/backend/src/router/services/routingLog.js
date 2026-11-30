/**
 * Routing decisions and user feedback, stored in the app's existing SQLite database (services/db.js).
 *
 * What is stored per routed message: the query (first 500 characters, local only), the heuristic, SVM and
 * fallback summaries, the final intent, source, confidence, decision, model version, router mode, the legacy
 * router's agent (for comparison) and, later, the user's correction.
 *
 * Training data safety: a fallback-model or SVM prediction is NEVER a label. Only rows whose intent a person
 * confirmed or corrected (verified = 1) are returned by verifiedFeedbackExamples(), and even those go only into
 * the TRAINING split through datasetTools.mergeVerifiedFeedback, and only when an admin explicitly retrains.
 * INTENT_ROUTER_LOG=off disables logging entirely.
 */
import { randomUUID } from 'node:crypto';
import { db } from '../../services/db.js';
import { routerConfig } from '../config.js';

const MAX_ROWS = 5000;
const MAX_QUERY = 500;
let ready = false;

function ensureTable() {
  if (ready) return;
  db.exec(`CREATE TABLE IF NOT EXISTS intent_routing_log (
    id TEXT PRIMARY KEY,
    correlationId TEXT,
    userId TEXT,
    conversationId TEXT,
    createdAt TEXT NOT NULL,
    query TEXT NOT NULL,
    mode TEXT,
    heuristic TEXT,
    svm TEXT,
    fallback TEXT,
    finalIntent TEXT,
    subIntent TEXT,
    source TEXT,
    decision TEXT,
    confidence REAL,
    requiresPlanning INTEGER DEFAULT 0,
    steps TEXT,
    legacyAgent TEXT,
    applied INTEGER DEFAULT 0,
    modelVersion TEXT,
    latencyMs REAL,
    userCorrection TEXT,
    correctedAt TEXT,
    verified INTEGER DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_intent_routing_log_user ON intent_routing_log(userId, createdAt);
  CREATE INDEX IF NOT EXISTS idx_intent_routing_log_verified ON intent_routing_log(verified);`);
  ready = true;
}

const json = (value) => (value == null ? null : JSON.stringify(value));

/** @returns {string|null} log id (null when logging is off or failed; routing never fails because of logging) */
export function logRouting(
  result,
  {
    userId = null,
    conversationId = null,
    query = '',
    mode = null,
    legacyAgent = null,
    applied = false,
  } = {},
) {
  if (!routerConfig().log || !result) return null;
  try {
    ensureTable();
    const id = randomUUID();
    db.prepare(
      `INSERT INTO intent_routing_log (id, correlationId, userId, conversationId, createdAt, query, mode, heuristic, svm, fallback,
        finalIntent, subIntent, source, decision, confidence, requiresPlanning, steps, legacyAgent, applied, modelVersion, latencyMs)
       VALUES (@id, @correlationId, @userId, @conversationId, @createdAt, @query, @mode, @heuristic, @svm, @fallback,
        @finalIntent, @subIntent, @source, @decision, @confidence, @requiresPlanning, @steps, @legacyAgent, @applied, @modelVersion, @latencyMs)`,
    ).run({
      id,
      correlationId: result.correlationId || null,
      userId,
      conversationId,
      createdAt: new Date().toISOString(),
      query: String(query || '').slice(0, MAX_QUERY),
      mode,
      heuristic: json(result.stages?.heuristic),
      svm: json(result.stages?.svm),
      fallback: json(result.stages?.qwen),
      finalIntent: result.intent,
      subIntent: result.subIntent,
      source: result.source,
      decision: result.decision,
      confidence: result.confidence,
      requiresPlanning: result.requiresPlanning ? 1 : 0,
      steps: result.steps?.length
        ? json(result.steps.map(({ intent, subIntent }) => ({ intent, subIntent })))
        : null,
      legacyAgent,
      applied: applied ? 1 : 0,
      modelVersion: result.modelVersion,
      latencyMs: result.latencyMs,
    });
    // Bounded retention: keep the newest MAX_ROWS rows, but never drop verified feedback.
    db.prepare(
      `DELETE FROM intent_routing_log WHERE verified = 0 AND id IN (
         SELECT id FROM intent_routing_log WHERE verified = 0 ORDER BY createdAt DESC LIMIT -1 OFFSET ?)`,
    ).run(MAX_ROWS);
    return id;
  } catch (error) {
    console.warn('[intent-router] could not log routing decision:', error.message);
    return null;
  }
}

/**
 * A person confirms or corrects the intent of one of THEIR routed messages.
 * @returns {{ok:boolean, error?:string}}
 */
export function recordFeedback({ id, userId, intent, knownIntents }) {
  ensureTable();
  if (typeof id !== 'string' || !id) return { ok: false, error: 'id is required' };
  if (!knownIntents.has(intent)) return { ok: false, error: 'unknown intent' };
  const result = db
    .prepare(
      'UPDATE intent_routing_log SET userCorrection = ?, correctedAt = ?, verified = 1 WHERE id = ? AND userId = ?',
    )
    .run(intent, new Date().toISOString(), id, userId);
  return result.changes ? { ok: true } : { ok: false, error: 'routing decision not found' };
}

/** Verified examples only: {text, intent, verified: true}. */
export function verifiedFeedbackExamples() {
  ensureTable();
  return db
    .prepare(
      'SELECT query AS text, userCorrection AS intent FROM intent_routing_log WHERE verified = 1 AND userCorrection IS NOT NULL',
    )
    .all()
    .map((row) => ({ ...row, verified: true }));
}

export function recentRoutings(userId, limit = 50) {
  ensureTable();
  return db
    .prepare(
      `SELECT id, createdAt, query, mode, finalIntent, subIntent, source, decision, confidence, requiresPlanning, legacyAgent,
              applied, modelVersion, latencyMs, userCorrection, verified
       FROM intent_routing_log WHERE userId = ? ORDER BY createdAt DESC LIMIT ?`,
    )
    .all(userId, Math.min(200, Math.max(1, limit)));
}

export function routingStats() {
  ensureTable();
  const total = db.prepare('SELECT COUNT(*) AS n FROM intent_routing_log').get().n;
  const bySource = db
    .prepare(
      'SELECT source, COUNT(*) AS n, AVG(latencyMs) AS avgLatencyMs FROM intent_routing_log GROUP BY source',
    )
    .all();
  const corrections = db
    .prepare('SELECT COUNT(*) AS n FROM intent_routing_log WHERE verified = 1')
    .get().n;
  const disagreed = db
    .prepare(
      'SELECT COUNT(*) AS n FROM intent_routing_log WHERE verified = 1 AND userCorrection != finalIntent',
    )
    .get().n;
  return {
    total,
    bySource,
    verifiedFeedback: corrections,
    correctionsThatChangedTheIntent: disagreed,
  };
}
