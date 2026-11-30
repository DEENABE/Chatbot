/**
 * Hybrid intent + operation classifier for the context engine.
 *
 *   1. Rule evidence  - typed entities (an explicit calculation, a stated period, a target file format, a document
 *                       reference, ...) and the configurable cue lexicon (lexicon.json → intentCues). Cheap and
 *                       precise, but only for the shapes it knows.
 *   2. TF-IDF + LinearSVC with Platt-calibrated probabilities (the router's own CPU-only implementation, reused),
 *      trained on rows generated from the registry seeds. It generalises to wording the rules do not know,
 *      including typos and Tanglish.
 *   3. LLM fallback    - only when 1+2 are uncertain AND the decision matters; done by the orchestrator with the model
 *                       that already serves the chat (see llmClassify below).
 *
 * The classifier is context-free on purpose ("what kind of message is this?"). Whether a message continues the
 * active task is the resolver's job (resolver.js), which has the conversation state.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fitTfidf, compileTfidf, transform } from '../../router/ml/tfidf.js';
import { fitLinearSvm, decisionFunction } from '../../router/ml/linearSvm.js';
import { fitPlatt, stratifiedFolds, calibratedProbabilities } from '../../router/ml/calibration.js';
import { seededRandom } from '../../router/ml/dataset/datasetTools.js';
import { splitClauses } from '../../router/services/multiIntent.js';
import { buildContextDataset } from './dataset.js';
import { normalizeMessage } from './normalizer.js';
import { extractEntities } from './entities.js';
import { validate } from './schema.js';
import { computeDeterministic } from '../../intelligence/deterministic.js';

export const MODEL_FORMAT = 'chanakya-context-classifier';
export const MODEL_VERSION = 3;
const TFIDF_OPTIONS = {
  word: { ngram: [1, 2], minDf: 1, maxFeatures: 8000 },
  char: { ngram: [3, 5], minDf: 2, maxFeatures: 15000 },
};
// Looser than the router's offline training (tol 1e-4, 1000 iterations): same held-out accuracy on this data, ~2x faster.
const SVM_OPTIONS = { tol: 1e-3, maxIter: 200 };

const encode = (array) => Buffer.from(Float32Array.from(array).buffer).toString('base64');
const decode = (text) => {
  const buffer = Buffer.from(text, 'base64');
  const copy = new Uint8Array(buffer.length);
  copy.set(buffer);
  return new Float32Array(copy.buffer);
};

function fitHead(rows, { C = 1, seed = 7, folds = 2 } = {}) {
  const texts = rows.map((row) => row.text);
  const labels = rows.map((row) => row.label);
  const classes = [...new Set(labels)].sort();
  // Out-of-fold margins → per-class Platt sigmoids (CalibratedClassifierCV(method='sigmoid') semantics).
  const fold = stratifiedFolds(labels, folds, seededRandom(seed));
  const margins = new Array(rows.length);
  for (let k = 0; k < folds; k++) {
    const train = [];
    const held = [];
    fold.forEach((f, i) => (f === k ? held : train).push(i));
    const tfidf = compileTfidf(
      fitTfidf(
        train.map((i) => texts[i]),
        TFIDF_OPTIONS,
      ),
    );
    const svm = fitLinearSvm(
      train.map((i) => transform(tfidf, texts[i])),
      train.map((i) => labels[i]),
      tfidf.dimension,
      { C, classes, seed, ...SVM_OPTIONS },
    );
    for (const i of held) margins[i] = decisionFunction(svm, transform(tfidf, texts[i]));
  }
  const calibrators = classes.map((name, c) =>
    fitPlatt(
      Float64Array.from(margins, (m) => m[c]),
      labels.map((label) => label === name),
    ),
  );
  const tfidfState = fitTfidf(texts, TFIDF_OPTIONS);
  const tfidf = compileTfidf(tfidfState);
  const svm = fitLinearSvm(
    texts.map((text) => transform(tfidf, text)),
    labels,
    tfidf.dimension,
    { C, classes, seed, ...SVM_OPTIONS },
  );
  return {
    classes,
    tfidfState,
    svm: { dim: svm.dim, intercepts: Array.from(svm.intercepts), weights: svm.weights.map(encode) },
    calibrators,
    rows: rows.length,
  };
}

function compileHead(head) {
  const tfidf = compileTfidf(head.tfidfState);
  const svm = {
    classes: head.classes,
    intercepts: Float64Array.from(head.svm.intercepts),
    weights: head.svm.weights.map(decode),
  };
  return {
    classes: head.classes,
    predict(text) {
      const x = transform(tfidf, text);
      const scores = decisionFunction(svm, x);
      const { probabilities, rawMax } = calibratedProbabilities(head.calibrators, scores);
      const ranked = head.classes
        .map((label, c) => ({ label, p: probabilities[c] }))
        .sort((a, b) => b.p - a.p);
      return { ranked, rawMax, coverage: x.coverage };
    },
  };
}

/** Train both heads from the registry. Deterministic for a registry digest. */
export function trainContextClassifier(registry, { seed = 7 } = {}) {
  const started = performance.now();
  const data = buildContextDataset(registry, { seed });
  const model = {
    format: MODEL_FORMAT,
    version: MODEL_VERSION,
    digest: registry.digest(),
    createdAt: new Date().toISOString(),
    intent: fitHead(data.intent, { seed }),
    operation: fitHead(data.operation, { seed }),
  };
  model.trainingMs = Math.round(performance.now() - started);
  return model;
}

// ------------------------------------------------------------------------------------------- rules

const has = (padded, phrase) => padded.includes(` ${phrase} `);

/**
 * Rule evidence per intent (0..1) from typed entities and cue phrases. Shapes, not sentences.
 * @returns {Record<string, number>}
 */
export function ruleEvidence(entities, normalized, registry, { computerRequest = null } = {}) {
  const lexicon = registry.lexicon();
  const padded = ` ${normalized.canonical} `;
  const e = entities;
  const s = {};
  const add = (intent, score) => {
    if (registry.has(intent)) s[intent] = Math.max(s[intent] || 0, score);
  };
  const cue = (intent) => (lexicon.intentCues[intent] || []).find((phrase) => has(padded, phrase));

  if (e.shape.phatic) {
    add('GENERAL_QA', 0.8);
    return s;
  }
  if (e.arithmetic) {
    if (e.arithmetic.explicit) add('MATH', 0.95);
    else if (e.arithmetic.yearsOnly) add('MATH', 0.3);
    else if (e.arithmetic.pure) add('MATH', 0.75);
  }
  if (e.dateRange) add('DATE_RANGE', e.shape.elliptical || e.shape.valueOnly ? 0.85 : 0.25);
  if (e.wantsChart && !e.shape.objectIsReference && e.shape.hasVerb) add('CHART_GENERATION', 0.75);
  else if (e.wantsChart) add('CHART_GENERATION', 0.35);
  const targetFormat = e.formats.some((f) => f.target);
  const convertVerb = /\b(?:convert|export|save|turn|change|transform)\b/.test(padded);
  // A file that exists (named, referred to, or a source format) plus a wanted format is a conversion, whatever the verb.
  const sourceFile = e.documents.length > 0 || e.formats.some((f) => !f.target);
  if (targetFormat && (sourceFile || (convertVerb && e.references.anaphora.length)))
    add('DOCUMENT_CONVERSION', 0.8);
  else if (targetFormat && !convertVerb)
    add('DOCUMENT_GENERATION', e.shape.elliptical ? 0.85 : 0.8);
  // Unit conversions and percentages the app computes exactly (intelligence/deterministic.js).
  if (!e.arithmetic) {
    const computed = computeDeterministic(normalized.original);
    if (
      computed &&
      !(
        computed.kind === 'calculation' &&
        /^\s*(?:19|20)\d{2}\s*[-–]\s*(?:19|20)\d{2}\s*$/.test(computed.expression || '')
      )
    )
      add('MATH', computed.kind === 'conversion' ? 0.9 : 0.75);
  }
  if (e.documents.length && (e.shape.isQuestion || cue('DOCUMENT_QUERY')))
    add('DOCUMENT_QUERY', 0.7);
  if (cue('MEMORY_RETRIEVAL'))
    add(
      'MEMORY_RETRIEVAL',
      e.shape.isQuestion || /\b(?:remember|forget)\b/.test(padded) ? 0.85 : 0.55,
    );
  if (cue('CROSS_CHAT_RETRIEVAL')) add('CROSS_CHAT_RETRIEVAL', 0.7);
  if (
    e.comparisonTargets.length >= 2 ||
    (has(padded, 'compare') && e.properNouns.length >= 2) ||
    /\b(?:vs|versus)\b/.test(padded)
  )
    add('COMPARISON', 0.75);
  // "React or Vue for a small dashboard?": two named options offered as alternatives in a question.
  else if (e.properNouns.length >= 2 && has(padded, 'or') && e.shape.isQuestion)
    add('COMPARISON', 0.7);
  else if (e.comparisonTargets.length === 1) add('COMPARISON', 0.45);
  if (cue('TRANSLATION')) add('TRANSLATION', 0.85);
  // "how do you write thank you in Tamil", 'what is "good luck" in Telugu': a target language plus a verb of saying
  // or a quoted phrase.
  else if (
    e.languages.length &&
    (/\b(?:say|write|spell|pronounce|call|mean|meaning|translate)\b/.test(padded) ||
      /["“'][^"”']{2,80}["”']/.test(normalized.original))
  )
    add('TRANSLATION', 0.75);
  else if (e.languages.length && e.shape.elliptical) add('TRANSLATION', 0.35);
  // Code to write, fix or read is coding; a language named in a history or trivia question ("who invented Python")
  // is only weak evidence.
  if (/```/.test(normalized.original) || cue('CODING')) add('CODING', 0.7);
  else if (e.programmingLanguages.length)
    add(
      'CODING',
      /\b(?:write|code|implement|debug|fix|refactor|build|create|script|program|function|run|compile|install)\b/.test(
        padded,
      )
        ? 0.7
        : 0.3,
    );
  if (computerRequest) add('WINDOWS_AUTOMATION', 0.97);
  else if (
    cue('WINDOWS_AUTOMATION') &&
    e.shape.mainVerb &&
    !e.documents.length &&
    !targetFormat &&
    e.shape.tokenCount <= 8
  )
    add('WINDOWS_AUTOMATION', 0.4);
  if (e.newTopicCue) add('NEW_TOPIC', 0.8);
  if (cue('DATA_ANALYSIS')) add('DATA_ANALYSIS', 0.55);
  const followUpOps = e.operations.filter((op) => op.id !== 'NONE' && op.id !== 'QUERY_OUTPUT');
  // A short message with a subject of its own ("React or Vue for a small dashboard?") is weaker follow-up evidence
  // than one made only of references and values ("same for 2024", "make it shorter").
  const ownSubject =
    e.topics.length > 0 && !e.shape.objectIsReference && !e.references.anaphora.length;
  if (
    e.shape.elliptical ||
    e.shape.objectIsReference ||
    e.shape.startsWithContinuation ||
    followUpOps.length
  )
    add('FOLLOW_UP', (e.shape.elliptical || e.shape.objectIsReference) && !ownSubject ? 0.6 : 0.35);
  if (cue('GENERAL_QA') || e.shape.isQuestion) add('GENERAL_QA', 0.4);
  return s;
}

/**
 * Evidence types present in the message (see intents.json → evidenceTypes). An intent that declares evidence is
 * only likely when at least one of its types is present.
 */
export function evidenceOf(e, normalized, registry, { computerRequest = null } = {}) {
  const lexicon = registry.lexicon();
  const padded = ` ${normalized.canonical} `;
  const cue = (intent) => (lexicon.intentCues[intent] || []).some((phrase) => has(padded, phrase));
  return {
    document: e.documents.length > 0,
    target_format: e.formats.some((f) => f.target),
    language: e.languages.length > 0 || cue('TRANSLATION'),
    chart: e.wantsChart || e.chartTypes.length > 0,
    calculation: !!e.arithmetic || !!computeDeterministic(normalized.original),
    names:
      e.properNouns.length >= 2 ||
      e.comparisonTargets.length > 0 ||
      /\b(?:vs|versus|compare|comparison|better|difference|or)\b/.test(padded),
    memory_cue: cue('MEMORY_RETRIEVAL'),
    cross_chat_cue: cue('CROSS_CHAT_RETRIEVAL') || e.references.previous,
    code: e.programmingLanguages.length > 0 || cue('CODING') || /```/.test(normalized.original),
    desktop: !!computerRequest || cue('WINDOWS_AUTOMATION'),
    date: !!e.dateRange || e.years.length > 0,
    analysis_cue: cue('DATA_ANALYSIS'),
  };
}

// ------------------------------------------------------------------------------------------- classifier

const CLASSIFICATION_SCHEMA = {
  type: 'object',
  required: ['intent', 'confidence', 'ranked', 'operation'],
  properties: {
    intent: { type: 'string', pattern: '^[A-Z][A-Z0-9_]+$' },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
    ranked: { type: 'array', minItems: 1 },
    operation: { type: 'object', required: ['id', 'p'] },
  },
};

export function createContextClassifier(registry, { cacheDir = null, ruleWeight = 0.5 } = {}) {
  let compiled = null;
  let modelInfo = null;
  let trainingPromise = null;

  const cacheFile = () =>
    cacheDir
      ? path.join(cacheDir, `context-classifier-v${MODEL_VERSION}-${registry.digest()}.json`)
      : null;

  function load(model) {
    compiled = {
      digest: model.digest,
      intent: compileHead(model.intent),
      operation: compileHead(model.operation),
    };
    modelInfo = {
      digest: model.digest,
      createdAt: model.createdAt,
      trainingMs: model.trainingMs,
      intentRows: model.intent.rows,
      operationRows: model.operation.rows,
      intentClasses: model.intent.classes.length,
      operationClasses: model.operation.classes.length,
    };
  }

  /** Synchronous: trained model from cache or trained now (once per registry digest). */
  function ensure() {
    if (compiled && compiled.digest === registry.digest()) return compiled;
    const file = cacheFile();
    if (file && fs.existsSync(file)) {
      try {
        const model = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (
          model.format === MODEL_FORMAT &&
          model.version === MODEL_VERSION &&
          model.digest === registry.digest()
        ) {
          load(model);
          return compiled;
        }
      } catch {
        // A corrupt cache is ignored and rebuilt.
      }
    }
    const model = trainContextClassifier(registry);
    load(model);
    if (file)
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const temp = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(temp, JSON.stringify(model));
        fs.renameSync(temp, file);
      } catch (error) {
        console.warn('[context] classifier cache not written:', error.message);
      }
    return compiled;
  }

  /** Train in the background (server start) so the first chat does not wait for it. */
  function warmup() {
    if (!trainingPromise)
      trainingPromise = new Promise((resolve) =>
        setImmediate(() => {
          try {
            ensure();
          } catch (error) {
            console.warn('[context] classifier warm-up failed:', error.message);
          }
          resolve();
        }),
      );
    return trainingPromise;
  }

  function classifyOne(text, { computerRequest = null, now } = {}) {
    const normalized = normalizeMessage(text, registry);
    const entities = extractEntities(normalized, registry, { now });
    const heads = ensure();
    const svm = heads.intent.predict(normalized.canonical);
    const rules = ruleEvidence(entities, normalized, registry, { computerRequest });
    const ids = registry.ids();
    const svmP = Object.fromEntries(svm.ranked.map((r) => [r.label, r.p]));
    // A complete request with its own subject cannot be a pure follow-up, whatever its first word ("why do onions…").
    const standsAlone =
      entities.shape.selfContained && !entities.references.output && !entities.references.previous;
    const evidence = evidenceOf(entities, normalized, registry, { computerRequest });
    const scores = ids.map((id) => {
      const rule = rules[id] || 0;
      // Without any of its declared evidence (a document question with no document, a translation with no
      // language) an intent's statistical probability is damped.
      const required = registry.get(id)?.evidence;
      const damp = required?.length && !required.some((type) => evidence[type]) ? 0.4 : 1;
      const model = (svmP[id] || 0) * (standsAlone && id === 'FOLLOW_UP' ? 0.35 : 1) * damp;
      const mix =
        rule > 0 ? (1 - ruleWeight) * model + ruleWeight * rule : (1 - ruleWeight) * model;
      // A near-certain rule (an exactly computed conversion, a bare period, an admitted desktop task) is not
      // outvoted by a confident statistical guess for another intent.
      const score = rule >= 0.85 ? Math.max(mix, rule * 0.9) : mix;
      return { intent: id, svm: model, rule, score };
    });
    const total = scores.reduce((sum, item) => sum + item.score, 0) || 1;
    for (const item of scores) item.p = item.score / total;
    scores.sort((a, b) => b.p - a.p);
    const top = scores[0];
    // Confidence: calibrated agreement of both stages, penalised for out-of-vocabulary text.
    const agreement =
      top.rule > 0 && svm.ranked[0].label === top.intent
        ? 1
        : top.rule > 0 || svm.ranked[0].label === top.intent
          ? 0.85
          : 0.7;
    const confidence = Math.min(
      1,
      Math.max(top.rule, top.p + 0.25 * (top.p - (scores[1]?.p || 0))) *
        agreement *
        (svm.coverage < 0.2 && !top.rule ? 0.8 : 1),
    );

    // Operation: lexical cues whose needed entities are present are strong; the SVM operation head covers wording
    // the cues do not list.
    const op = heads.operation.predict(normalized.canonical);
    const cueOp =
      entities.operations.find((o) => o.id !== 'QUERY_OUTPUT') || entities.operations[0] || null;
    const opP = Object.fromEntries(op.ranked.map((r) => [r.label, r.p]));
    let operation;
    // A guessed operation must have what it operates on, exactly like a cue-matched one (no ADD_COMPARISON without
    // anything named to add).
    const needsMet = (id) => {
      const needs = registry.operations()[id]?.needs || [];
      return !needs.length || needs.some((need) => entities.opSatisfied?.[need]);
    };
    if (cueOp)
      operation = {
        id: cueOp.id,
        p: Math.min(1, 0.7 + 0.3 * (opP[cueOp.id] || 0)),
        cue: cueOp.cue,
        source: 'cue',
      };
    else if (
      op.ranked[0].label !== 'NONE' &&
      op.ranked[0].p >= 0.55 &&
      needsMet(op.ranked[0].label)
    )
      operation = { id: op.ranked[0].label, p: op.ranked[0].p, source: 'svm' };
    else operation = { id: 'NONE', p: opP.NONE ?? 1 - op.ranked[0].p, source: 'svm' };

    return {
      normalized,
      entities,
      intent: top.intent,
      confidence: Math.round(confidence * 1000) / 1000,
      margin: Math.round((top.p - (scores[1]?.p || 0)) * 1000) / 1000,
      ranked: scores
        .slice(0, 5)
        .map((s) => ({
          intent: s.intent,
          p: +s.p.toFixed(3),
          svm: +s.svm.toFixed(3),
          rule: s.rule,
        })),
      rules,
      operation,
      operations: op.ranked.slice(0, 3).map((r) => ({ id: r.label, p: +r.p.toFixed(3) })),
      coverage: +svm.coverage.toFixed(3),
    };
  }

  /**
   * @param {string} message
   * @param {{computerRequest?:object, minConfidence?:number, now?:Date}} [options]
   */
  function classify(message, options = {}) {
    const started = performance.now();
    const result = classifyOne(message, options);
    // Several requests in one message ("convert it to Word and translate it to Tamil").
    const clauses = splitClauses(message);
    if (clauses.length > 1) {
      const steps = clauses.map((clause) => {
        const r = classifyOne(clause, options);
        return {
          text: clause,
          intent: r.intent,
          confidence: r.confidence,
          operation: r.operation.id,
        };
      });
      if (new Set(steps.map((s) => s.intent)).size > 1) result.steps = steps;
    }
    result.uncertain = result.confidence < (options.minConfidence ?? 0.55);
    result.latencyMs = Math.round((performance.now() - started) * 1000) / 1000;
    const check = validate(
      {
        intent: result.intent,
        confidence: result.confidence,
        ranked: result.ranked,
        operation: result.operation,
      },
      CLASSIFICATION_SCHEMA,
    );
    if (!check.valid) {
      result.intent = registry.fallbackIntent;
      result.confidence = 0;
      result.uncertain = true;
      result.invalid = check.errors;
    }
    return result;
  }

  return { classify, ensure, warmup, info: () => modelInfo };
}

// --------------------------------------------------------------------------------------------- LLM fallback

const LLM_SCHEMA = {
  type: 'object',
  required: ['intent'],
  properties: {
    intent: { type: 'string' },
    continues_active_task: { type: 'boolean' },
    operation: { type: 'string' },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
  },
};

/**
 * Ask a local model to classify an uncertain message, given the active task. Any failure, timeout, invalid JSON or
 * unknown label returns null and the local decision stands.
 */
export async function llmClassify({
  message,
  registry,
  activeTask = null,
  lastAssistant = '',
  complete,
  timeoutMs = 5000,
  signal,
}) {
  if (typeof complete !== 'function') return null;
  const intents = registry
    .intents()
    .map((intent) => `${intent.id}: ${intent.description}`)
    .join('\n');
  const operations = Object.values(registry.operations())
    .map((op) => `${op.id}: ${op.description}`)
    .join('\n');
  const task = activeTask
    ? `ACTIVE TASK: ${activeTask.type} — "${String(activeTask.title || '').slice(0, 160)}" slots ${JSON.stringify(activeTask.slots || {}).slice(0, 400)}`
    : 'ACTIVE TASK: none';
  const timeout = AbortSignal.timeout(timeoutMs);
  try {
    const result = await Promise.race([
      complete({
        system: `Classify the user's latest chat message. Reply with JSON only: {"intent": one id from INTENTS, "continues_active_task": true|false, "operation": one id from OPERATIONS, "confidence": 0..1}.\nINTENTS\n${intents}\nOPERATIONS\n${operations}`,
        prompt: `${task}\nLAST ASSISTANT REPLY (start): ${String(lastAssistant || '').slice(0, 300)}\nUSER MESSAGE: ${String(message).slice(0, 800)}`,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      }),
      new Promise((_, reject) => {
        const timer = setTimeout(() => reject(new Error('timeout')), timeoutMs);
        timer.unref?.();
      }),
    ]);
    if (!validate(result, LLM_SCHEMA).valid || !registry.has(result.intent)) return null;
    if (result.operation && !registry.operations()[result.operation]) result.operation = 'NONE';
    return {
      intent: result.intent,
      continues: result.continues_active_task === true,
      operation: result.operation || 'NONE',
      confidence: Math.max(0, Math.min(1, Number(result.confidence ?? 0.6))),
    };
  } catch {
    return null;
  }
}
