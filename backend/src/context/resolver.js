/**
 * Context Resolver: decides what the current message means given the conversation state.
 *
 *   continuity  - does it continue the active task, start a new topic, or answer a pending question?
 *                 A weighted score over message SHAPE features (elliptical, refers back, follow-up operation, typed
 *                 values that fit the task's slots, topic overlap, answers the assistant's question) minus evidence of
 *                 a fresh request (new-topic cue, self-contained request on an unrelated topic, intent shift).
 *                 Weights are configuration (context/config.js); the uncertain middle band goes to the local model.
 *   operation   - what to do to the task: generic operations from the lexicon (CHANGE_OUTPUT, ADD_COMPARISON, EXPORT,
 *                 CONTINUE, REFINE, REUSE_FORMAT, SUPPRESS_TOPIC, RECALL, QUERY_OUTPUT) or UPDATE_<SLOT> when the
 *                 message only supplies typed values. Values are mapped to slots BY TYPE (a period → the task's
 *                 date_range slot, a chart type → its chart_type slot), so no task needs hand-written follow-up logic.
 *   references  - "this", "the PDF I uploaded", "the chart": resolved to this user's documents / task outputs.
 *   clarify     - one question when a reference has no referent or a value has two incompatible readings.
 * Pure: no I/O. Inputs are the classifier result, the stored state and the request's history.
 */
import { offlineSemanticSimilarity } from '../optimization/MemoryRouter.js';
import { validate } from './nlu/schema.js';

export const DIALOGUE_ACTS = Object.freeze([
  'NEW_REQUEST',
  'FOLLOW_UP',
  'NEW_TOPIC',
  'CLARIFICATION_ANSWER',
  'PHATIC',
]);
const FOLLOW_UP_OPS = new Set([
  'CHANGE_OUTPUT',
  'ADD_COMPARISON',
  'EXPORT',
  'CONTINUE',
  'REFINE',
  'REUSE_FORMAT',
  'SUPPRESS_TOPIC',
]);
// Intents that can operate on the current result without a topic of their own ("translate it", "export as PDF").
const APPLICABLE_TO_RESULT = new Set([
  'DOCUMENT_GENERATION',
  'DOCUMENT_CONVERSION',
  'TRANSLATION',
  'COMPARISON',
  'CHART_GENERATION',
  'DATA_ANALYSIS',
]);
const CONVERSATIONAL = new Set(['FOLLOW_UP', 'DATE_RANGE', 'NEW_TOPIC']);

const RESOLUTION_SCHEMA = {
  type: 'object',
  required: [
    'intent',
    'taskIntent',
    'dialogueAct',
    'operation',
    'continuity',
    'confidence',
    'needs',
  ],
  properties: {
    intent: { type: 'string', pattern: '^[A-Z][A-Z0-9_]+$' },
    taskIntent: { type: 'string', pattern: '^[A-Z][A-Z0-9_]+$' },
    dialogueAct: { type: 'string', enum: DIALOGUE_ACTS },
    operation: { type: 'string', pattern: '^[A-Z][A-Z0-9_]+$' },
    continuity: {
      type: 'object',
      required: ['decision', 'score'],
      properties: {
        decision: {
          type: 'string',
          enum: ['continue', 'new_topic', 'new_task', 'none', 'ambiguous'],
        },
        score: { type: 'number' },
      },
    },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
    task: { type: ['object', 'null'] },
    clarification: {
      type: ['object', 'null'],
      properties: { question: { type: 'string', minLength: 3 } },
    },
    needs: {
      type: 'object',
      required: ['history'],
      properties: { history: { type: 'string', enum: ['task', 'recent', 'none', 'full'] } },
    },
  },
};

const lastAssistant = (history) =>
  [...(Array.isArray(history) ? history : [])]
    .reverse()
    .find((h) => h?.role === 'assistant' && String(h.content || '').trim()) || null;

const formatRange = (range) => {
  if (!range) return '';
  const part = (d) =>
    d ? `${d.month ? `${d.month}/` : ''}${d.quarter ? `Q${d.quarter} ` : ''}${d.year}` : '';
  if (!range.start) return `until ${part(range.end)}`;
  if (range.open === 'end' && range.connector !== 'relative')
    return `${part(range.start)}–${part(range.end)}`;
  return `${part(range.start)}–${part(range.end)}`;
};
const slug = (text) =>
  String(text || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60);

/** Typed values in the message, by slot type. */
export function typedValues(entities) {
  const values = {};
  if (entities.dateRange && !entities.dateRange.reversed)
    values.date_range = {
      start: entities.dateRange.start,
      end: entities.dateRange.end,
      text: entities.dateRange.text,
      relative: !!entities.dateRange.relative,
    };
  else if (entities.dateRange?.reversed)
    values.date_range = {
      start: entities.dateRange.end,
      end: entities.dateRange.start,
      text: entities.dateRange.text,
      reordered: true,
    };
  const chart = entities.chartTypes[0];
  if (chart) values.chart_type = chart.value;
  else if (entities.visualForms.includes('table')) values.chart_type = 'table';
  const format = entities.formats.find((f) => f.target) || null;
  if (format) values.format = format.value;
  if (entities.languages.length) values.language = entities.languages[0];
  if (entities.programmingLanguages.length)
    values.programming_language = entities.programmingLanguages[0];
  // A capitalised word is a value for the task only in a partial message ("what about Wipro?"); in a complete request
  // ("Explain VLSI") it is the subject itself.
  const named = entities.comparisonTargets.length
    ? entities.comparisonTargets
    : entities.companies.length
      ? entities.companies
      : !entities.shape.selfContained
        ? entities.properNouns
        : [];
  if (named.length) values.entity_list = [...new Set(named)];
  if (entities.documents.length) values.doc_refs = entities.documents;
  const refinements = [];
  if (entities.modifiers.detail)
    refinements.push(entities.modifiers.detail === 'more' ? 'more detail' : 'more concise');
  if (entities.modifiers.tone) refinements.push(`${entities.modifiers.tone} tone`);
  if (entities.modifiers.limit) refinements.push(`top ${entities.modifiers.limit}`);
  if (refinements.length) values.list = refinements;
  return values;
}

/** The slot of a task type that accepts a value type (first match in declaration order, optional role). */
function slotFor(registry, taskType, type, role = null) {
  const slots = registry.get(taskType)?.slots || {};
  const entries = Object.entries(slots).filter(([, slot]) => slot.type === type);
  if (role) {
    const withRole = entries.find(([, slot]) => slot.role === role);
    if (withRole) return withRole[0];
  }
  return (entries.find(([, slot]) => !slot.role) || entries[0])?.[0] || null;
}

/** Plain-language request equivalent to "task + slots", used for retrieval and as the model's task statement. */
export function standaloneRequest(registry, task, message) {
  if (!task) return String(message || '').trim();
  const s = task.slots || {};
  const parts = [];
  const verb =
    {
      CHART_GENERATION: 'Create a chart of',
      DATA_ANALYSIS: 'Analyse',
      COMPARISON: 'Compare',
      DOCUMENT_GENERATION: 'Create a document about',
      DOCUMENT_CONVERSION: 'Convert',
      TRANSLATION: 'Translate',
      CODING: 'Write code for',
      DOCUMENT_QUERY: 'From the documents, answer about',
      GENERAL_QA: 'Explain',
      MATH: 'Calculate',
      CROSS_CHAT_RETRIEVAL: 'Recall',
      MEMORY_RETRIEVAL: 'Recall',
    }[task.type] || 'Continue with';
  parts.push(verb);
  if (s.topic) parts.push(s.topic);
  if (s.subjects?.length) parts.push(`(${s.subjects.join(', ')})`);
  if (s.documents?.length)
    parts.push(s.documents.map((d) => d.name || d.noun || 'the document').join(', '));
  if (s.metric) parts.push(`by ${s.metric}`);
  if (s.date_range) parts.push(`for ${formatRange(s.date_range)}`);
  if (s.comparison_targets?.length) parts.push(`compared with ${s.comparison_targets.join(', ')}`);
  if (s.chart_type) parts.push(`as a ${s.chart_type}${s.chart_type === 'table' ? '' : ' chart'}`);
  if (s.output_format || s.target_format) parts.push(`as ${s.output_format || s.target_format}`);
  if (s.language || s.target_language) parts.push(`in ${s.language || s.target_language}`);
  if (s.programming_language) parts.push(`in ${s.programming_language}`);
  if (s.refinements?.length) parts.push(`(${s.refinements.slice(-4).join('; ')})`);
  if (s.extra)
    for (const [type, value] of Object.entries(s.extra))
      parts.push(
        `${type}: ${Array.isArray(value) ? value.join(', ') : typeof value === 'object' ? JSON.stringify(value) : value}`,
      );
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

function taskTitle(type, slots, entities) {
  const topic = slots.topic || entities.topics[0] || slots.subjects?.join(', ') || '';
  const kind = slots.chart_type
    ? `${slots.chart_type} chart`
    : type.toLowerCase().replace(/_/g, ' ');
  return topic ? `${topic} (${kind})` : kind;
}

/** Initial slots for a new task from the message's typed values. */
function initialSlots(registry, type, entities, values) {
  const slots = {};
  const set = (valueType, value, role) => {
    const slot = slotFor(registry, type, valueType, role);
    if (slot && value !== undefined) slots[slot] = value;
    else if (value !== undefined && valueType !== 'list') (slots.extra ||= {})[valueType] = value;
  };
  const topic =
    entities.topics.find((t) => !(values.entity_list || []).some((e) => e.toLowerCase() === t)) ||
    entities.topics[0];
  if (topic) set('topic', topic);
  if (values.date_range) set('date_range', values.date_range);
  if (values.chart_type) set('chart_type', values.chart_type);
  if (values.format) set('format', values.format);
  if (values.language) set('language', values.language);
  if (values.programming_language) set('programming_language', values.programming_language);
  if (values.entity_list) {
    if (type === 'COMPARISON') set('entity_list', values.entity_list, 'comparison');
    else set('entity_list', values.entity_list);
  }
  if (values.list) set('list', values.list);
  if (entities.arithmetic && type === 'MATH') set('expression', entities.arithmetic.expression);
  return slots;
}

/**
 * Map the message's typed values onto the anchor task's slots. Only slots the message supplies change.
 * @returns {{slots:object, changed:string[], fit:number, typed:number}}
 */
function slotUpdates(registry, task, entities, values, operationId) {
  const slots = {};
  const changed = [];
  let typed = 0;
  let fit = 0;
  const assign = (valueType, value, { role = null, mode = 'replace' } = {}) => {
    typed += 1;
    const slot = slotFor(registry, task.type, valueType, role);
    if (!slot) {
      const extra = { ...(task.slots.extra || {}), ...(slots.extra || {}) };
      extra[valueType] = value;
      slots.extra = extra;
      changed.push(`extra.${valueType}`);
      return;
    }
    fit += 1;
    if (mode === 'append') {
      const current = Array.isArray(task.slots[slot]) ? task.slots[slot] : [];
      const merged = [...current];
      for (const item of Array.isArray(value) ? value : [value])
        if (!merged.some((m) => String(m).toLowerCase() === String(item).toLowerCase()))
          merged.push(item);
      value = merged;
    }
    slots[slot] = value;
    changed.push(slot);
  };
  if (values.date_range) assign('date_range', values.date_range);
  if (values.chart_type) assign('chart_type', values.chart_type);
  if (values.format) assign('format', values.format);
  if (values.language) assign('language', values.language);
  if (values.programming_language) assign('programming_language', values.programming_language);
  if (values.entity_list) {
    const comparing = operationId === 'ADD_COMPARISON' || entities.comparisonTargets.length > 0;
    if (comparing)
      assign('entity_list', values.entity_list, { role: 'comparison', mode: 'append' });
    else
      assign('entity_list', values.entity_list, {
        mode:
          entities.shape.startsWithContinuation &&
          /\b(?:also|add|include|too)\b/.test(entities.shape.contentTokens.join(' '))
            ? 'append'
            : 'replace',
      });
  }
  if (values.list) assign('list', values.list, { mode: 'append' });
  return { slots, changed: [...new Set(changed)], fit: typed ? fit / typed : 0, typed };
}

/**
 * The task a reference points at: a named output kind ("the chart") among this conversation's tasks first, else the
 * active task. Nothing else: after a topic is dropped there is deliberately no anchor until a new task starts.
 */
function pickAnchor(state, entities) {
  const tasks = state.tasks || [];
  const outputKind =
    entities.references.output ||
    (entities.wantsChart &&
    (entities.shape.objectIsReference || entities.references.anaphora.length)
      ? 'chart'
      : null);
  if (outputKind) {
    const kind =
      { graph: 'chart', plot: 'chart', figures: 'chart', numbers: 'chart', values: 'chart' }[
        outputKind
      ] || outputKind;
    const match = tasks.find(
      (t) => t.lastOutput?.kind === kind || (kind === 'chart' && t.slots?.chart_type),
    );
    if (match) return match;
  }
  const active = state.context?.activeTaskId;
  if (active) return tasks.find((t) => t.id === active) || null;
  // Conversation context that was never saved (a chat older than this module): the newest task, if any.
  return state.context?.updatedAt ? null : tasks[0] || null;
}

/** Score how strongly the message continues the anchor task. */
export function continuityScore({
  entities,
  classification,
  anchor,
  values,
  slotFit,
  lastAssistantText,
  weights,
}) {
  const reasons = [];
  let score = 0;
  const add = (value, reason) => {
    if (!value) return;
    score += value;
    reasons.push(`${reason}:${Math.round(value * 100) / 100}`);
  };
  const shape = entities.shape;
  const typedCount = Object.keys(values).length;
  const reference =
    shape.objectIsReference ||
    !!entities.references.output ||
    entities.references.previous ||
    entities.references.same ||
    entities.references.again ||
    entities.references.instead ||
    !!entities.references.ordinal ||
    (entities.references.additive && !entities.topics.length) ||
    (entities.references.anaphora.length > 0 && shape.tokenCount <= 8);
  const op = classification.operation?.id;
  // What the task is about includes what its last answer said ("why did the banks fail?" after an answer that
  // talked about banks), not only its title.
  const anchorText = anchor
    ? `${anchor.title || ''} ${anchor.slots?.topic || ''} ${(anchor.topicKeywords || []).join(' ')} ${(anchor.slots?.subjects || []).join(' ')} ${String(anchor.lastOutput?.summary || '').slice(0, 600)}`
    : '';
  // Named things ("Infosys") are values for the task, not a topic of their own.
  const named = new Set((values.entity_list || []).map((n) => String(n).toLowerCase()));
  const topics = entities.topics.filter((t) => !named.has(t));
  const messageTopic = [...topics, ...shape.contentTokens.filter((t) => !named.has(t))].join(' ');
  const overlap =
    anchor && messageTopic.trim() ? offlineSemanticSimilarity(messageTopic, anchorText) : 0;
  // An operation with nothing to operate on ("compare with X", "generate PDF", "use the same format") needs the task.
  const implicitObject = FOLLOW_UP_OPS.has(op) && !shape.selfContained && !reference;

  if (shape.elliptical && (typedCount > 0 || shape.startsWithContinuation || shape.tokenCount <= 3))
    add(weights.elliptical, 'elliptical');
  if (reference) add(weights.reference, 'reference');
  if (implicitObject) add(weights.reference, 'implicit-object');
  if (FOLLOW_UP_OPS.has(op) || (op === 'QUERY_OUTPUT' && (reference || shape.tokenCount <= 6)))
    add(weights.followUpOperation, `operation:${op}`);
  if (typedCount && slotFit > 0) add(weights.slotFit * slotFit, 'slot-fit');
  if (overlap > 0.15) add(weights.topicOverlap * Math.min(1, overlap * 1.5), 'topic-overlap');
  if (
    lastAssistantText &&
    /\?\s*$/.test(lastAssistantText.trim()) &&
    (shape.elliptical || shape.tokenCount <= 12)
  )
    add(weights.answersQuestion, 'answers-question');
  if (entities.newTopicCue) add(weights.newTopicCue, `new-topic-cue:${entities.newTopicCue}`);
  const ownTopic = topics.length > 0 && overlap < 0.2;
  // A question right after an answer is often about it; a complete command on an unrelated subject rarely is.
  if (shape.selfContained && ownTopic && !reference)
    add(shape.isQuestion ? weights.selfContained / 2 : weights.selfContained, 'self-contained');
  const intent = classification.intent;
  // The classifier labels the message on its own; when the message points back ("when was IT released?") its label
  // says nothing about leaving the task.
  if (
    anchor &&
    !reference &&
    !CONVERSATIONAL.has(intent) &&
    intent !== anchor.type &&
    classification.confidence >= 0.75 &&
    ownTopic &&
    !(APPLICABLE_TO_RESULT.has(intent) && !shape.selfContained)
  )
    add(weights.intentShift, `intent-shift:${anchor.type}->${intent}`);
  return {
    score: Math.round(score * 1000) / 1000,
    reasons,
    overlap: Math.round(overlap * 1000) / 1000,
    reference: reference || implicitObject,
  };
}

/**
 * @param {object} input
 * @param {object} input.classification createContextClassifier().classify() result
 * @param {{context:object, tasks:object[]}} input.state store.getContext + store.listTasks
 * @param {Array} input.history request history
 * @param {object} input.registry contextRegistry()
 * @param {object} input.config contextConfig()
 * @param {{chatDocuments?:Array, earlierUploads?:Function}} [input.documents]
 * @param {object|null} [input.modelDecision] llmClassify() result, when the uncertain band was sent to the model
 */
export function resolveTurn({
  classification,
  state,
  history = [],
  registry,
  config,
  documents = {},
  modelDecision = null,
}) {
  const { entities } = classification;
  const shape = entities.shape;
  const values = typedValues(entities);
  const last = lastAssistant(history);
  const lastText = String(last?.content || '');
  const anchor = pickAnchor(state, entities);
  const context = state.context || {};
  const opId = classification.operation?.id || 'NONE';

  const base = {
    classified: {
      intent: classification.intent,
      confidence: classification.confidence,
      operation: opId,
    },
    references: { documents: [], previousOutput: anchor?.lastOutput || null, earlierUploads: [] },
    suppress: { topics: [] },
    clarification: null,
    math: null,
    allowDirectMath: false,
    steps: classification.steps || null,
  };

  // ---- a pending clarification is answered first -------------------------------------------------------------
  const pending = context.pendingClarification;
  if (pending?.options?.length) {
    const text = classification.normalized.canonical;
    const chosen = pending.options.find((option) =>
      (option.keywords || []).some((k) => ` ${text} `.includes(` ${k} `)),
    );
    if (chosen)
      return finalize({
        ...base,
        intent: chosen.intent,
        taskIntent: chosen.intent,
        dialogueAct: 'CLARIFICATION_ANSWER',
        operation: chosen.operation || 'ANSWER',
        continuity: { decision: 'continue', score: 1, reasons: ['answers-clarification'] },
        confidence: 0.9,
        task: chosen.task || null,
        math: chosen.math || null,
        allowDirectMath: chosen.intent === 'MATH',
        clearClarification: true,
        needs: { history: 'task', documents: false, memory: false, crossChat: false },
        message: pending.originalMessage,
      });
  }

  // ---- greetings / thanks: nothing changes ------------------------------------------------------------------
  if (shape.phatic)
    return finalize({
      ...base,
      intent: 'GENERAL_QA',
      taskIntent: 'GENERAL_QA',
      dialogueAct: 'PHATIC',
      operation: 'ANSWER',
      continuity: { decision: 'none', score: 0, reasons: ['phatic'] },
      confidence: 0.95,
      task: anchor
        ? {
            id: anchor.id,
            type: anchor.type,
            title: anchor.title,
            slots: anchor.slots,
            changes: {},
            preserved: Object.keys(anchor.slots || {}),
          }
        : null,
      keepActive: true,
      needs: { history: 'recent', documents: false, memory: true, crossChat: false },
    });

  // ---- explicit arithmetic (word operators, a math lead, "= ?") is always a calculation ----------------------
  if (entities.arithmetic?.explicit && classification.intent === 'MATH')
    return finalize({
      ...base,
      intent: 'MATH',
      taskIntent: 'MATH',
      dialogueAct: 'NEW_REQUEST',
      operation: 'CALCULATE',
      continuity: {
        decision: anchor ? 'new_task' : 'none',
        score: 0,
        reasons: ['explicit-arithmetic'],
      },
      confidence: Math.max(classification.confidence, 0.9),
      math: { expression: entities.arithmetic.expression, value: entities.arithmetic.value },
      allowDirectMath: entities.arithmetic.pure,
      task: {
        id: null,
        type: 'MATH',
        title: entities.arithmetic.expression,
        slots: { expression: entities.arithmetic.expression },
        changes: {},
        preserved: [],
      },
      createTask: false,
      keepActive: true,
      needs: { history: 'none', documents: false, memory: false, crossChat: false },
    });

  // ---- continuity ----------------------------------------------------------------------------------------------
  // Without stored state (a chat older than this module) the previous answer stands in for the task.
  const pseudoAnchor =
    anchor ||
    (lastText && !context.updatedAt
      ? {
          id: null,
          type: 'GENERAL_QA',
          title: lastText.replace(/\s+/g, ' ').slice(0, 80),
          slots: { topic: null },
          topicKeywords:
            lastText
              .toLowerCase()
              .match(/[\p{L}\p{N}]{4,}/gu)
              ?.slice(0, 24) || [],
          lastOutput: { kind: /```chart/.test(lastText) ? 'chart' : 'text' },
        }
      : null);
  const updates = pseudoAnchor
    ? slotUpdates(registry, pseudoAnchor, entities, values, opId)
    : { slots: {}, changed: [], fit: 0, typed: 0 };
  const scored = pseudoAnchor
    ? continuityScore({
        entities,
        classification,
        anchor: pseudoAnchor,
        values,
        slotFit: updates.fit,
        lastAssistantText: lastText,
        weights: config.weights,
      })
    : { score: 0, reasons: ['no-anchor'], overlap: 0, reference: false };

  let decision;
  if (!pseudoAnchor) decision = 'none';
  else if (opId === 'SUPPRESS_TOPIC') decision = 'continue';
  else if (scored.score >= config.continueThreshold) decision = 'continue';
  else if (scored.score <= config.newTopicThreshold) decision = 'new_topic';
  else decision = 'ambiguous';

  let decidedBy = 'rules';
  if (decision === 'ambiguous' && modelDecision) {
    decision = modelDecision.continues ? 'continue' : 'new_topic';
    decidedBy = 'model';
  } else if (decision === 'ambiguous') {
    // No model verdict: a message that cannot stand on its own continues; anything else starts fresh.
    decision =
      shape.elliptical || scored.reference || FOLLOW_UP_OPS.has(opId) ? 'continue' : 'new_topic';
    decidedBy = 'fallback-rule';
  }
  const continuity = {
    decision,
    score: scored.score,
    reasons: scored.reasons,
    overlap: scored.overlap,
    decidedBy,
  };

  // ---- no referent for a message that needs one: ask -----------------------------------------------------------
  // Only a message that genuinely dangles needs a referent: an object pronoun ("make it better"), a pointer to an
  // earlier output ("the chart", "the previous result"), a bare value ("2023 to 2026", "bar chart"), or a
  // continuation verb with no topic of its own ("continue", "use the same format"). A complete question never does.
  const ownTopic = entities.topics.length > 0;
  const danglingPronoun =
    shape.objectIsReference ||
    (!ownTopic &&
      shape.tokenCount <= 6 &&
      entities.references.anaphora.some((a) =>
        ['it', 'this', 'that', 'them', 'these', 'those'].includes(a),
      ));
  const pointsBack =
    !!entities.references.output || entities.references.previous || entities.references.same;
  const bareValue =
    !ownTopic &&
    (shape.valueOnly ||
      (shape.elliptical &&
        (!!entities.dateRange ||
          entities.chartTypes.length > 0 ||
          entities.formats.some((f) => f.target))));
  const continuation =
    ['CONTINUE', 'REFINE', 'REUSE_FORMAT', 'CHANGE_OUTPUT', 'EXPORT'].includes(opId) &&
    !shape.selfContained &&
    !ownTopic;
  const needsReferent = danglingPronoun || (pointsBack && !ownTopic) || bareValue || continuation;
  // "change the coffee exports chart": names its subject, so it is not asked about — but it may be work from another
  // chat, which the orchestrator looks up before treating it as a new request.
  base.softReference = !pseudoAnchor && pointsBack && ownTopic;
  // Files in this chat (or attached to this message) are what "this" / "it" means when there is no earlier result.
  const documentReferent = (documents.chatDocuments || []).length > 0;
  if (
    !pseudoAnchor &&
    needsReferent &&
    !documentReferent &&
    !['MATH', 'MEMORY_RETRIEVAL', 'CROSS_CHAT_RETRIEVAL', 'WINDOWS_AUTOMATION'].includes(
      classification.intent,
    )
  ) {
    const ambiguousRange = entities.arithmetic?.yearsOnly && entities.dateRange;
    return finalize({
      ...base,
      intent: classification.intent === 'DATE_RANGE' || ambiguousRange ? 'DATE_RANGE' : 'FOLLOW_UP',
      taskIntent: 'GENERAL_QA',
      dialogueAct: 'FOLLOW_UP',
      operation: 'CLARIFY',
      continuity,
      confidence: 0.8,
      task: null,
      clarification: ambiguousRange
        ? {
            reason: 'two-readings',
            question: `Do you mean the period ${formatRange(entities.dateRange)}, or the subtraction ${entities.arithmetic.expression.replace(/\s*-\s*/, ' − ')} (= ${entities.arithmetic.value})? Tell me what you'd like for that period if it's the years.`,
            options: [
              {
                label: 'period',
                intent: 'DATE_RANGE',
                operation: 'ASK_TASK',
                keywords: ['period', 'years', 'range', 'year', 'time'],
              },
              {
                label: 'subtraction',
                intent: 'MATH',
                operation: 'CALCULATE',
                keywords: ['subtraction', 'subtract', 'minus', 'calculate', 'math', 'difference'],
                math: {
                  expression: entities.arithmetic.expression,
                  value: entities.arithmetic.value,
                },
              },
            ],
          }
        : {
            reason: 'no-referent',
            question:
              classification.intent === 'DATE_RANGE' || entities.dateRange
                ? `What would you like me to do for ${formatRange(entities.dateRange) || 'that period'}? There is no earlier request in this conversation it could apply to.`
                : 'What should I apply this to? There is no earlier result in this conversation yet — tell me what you want me to work on.',
            options: [],
          },
      needs: { history: 'recent', documents: false, memory: false, crossChat: false },
    });
  }

  // ---- continue the anchor task --------------------------------------------------------------------------------
  if (decision === 'continue' && pseudoAnchor) {
    let operation;
    const typedChanges = updates.changed.filter((c) => c !== 'refinements');
    // A value the message states (a period, a chart type) outranks an operation the statistical head only guessed;
    // an operation named by its own words ("compare", "export", "continue") outranks the values.
    const guessedOp = classification.operation?.source !== 'cue';
    const slotOperation = () =>
      typedChanges.length === 1
        ? `UPDATE_${typedChanges[0].replace(/^extra\./, '').toUpperCase()}`
        : 'UPDATE_SLOTS';
    if (opId === 'SUPPRESS_TOPIC') operation = 'SUPPRESS_TOPIC';
    else if (opId === 'CHANGE_OUTPUT' && typedChanges.length === 1) operation = slotOperation();
    else if (typedChanges.length && guessedOp) operation = slotOperation();
    else if (FOLLOW_UP_OPS.has(opId) || opId === 'RECALL') operation = opId;
    else if (typedChanges.length === 1)
      operation = `UPDATE_${typedChanges[0].replace(/^extra\./, '').toUpperCase()}`;
    else if (typedChanges.length > 1) operation = 'UPDATE_SLOTS';
    else if (shape.isQuestion || opId === 'QUERY_OUTPUT') operation = 'QUERY_OUTPUT';
    else operation = 'REFINE';

    const slots = { ...(pseudoAnchor.slots || {}), ...updates.slots };
    if (operation === 'REFINE' && !updates.slots.refinements) {
      const slot = slotFor(registry, pseudoAnchor.type, 'list');
      const note = classification.normalized.original.trim().slice(0, 160);
      if (slot) slots[slot] = [...(pseudoAnchor.slots?.[slot] || []), note].slice(-6);
    }
    if (operation === 'REUSE_FORMAT')
      slots.formatting_reference =
        describeOutput(pseudoAnchor.lastOutput) ||
        'the format of the previous result in this conversation';
    const changes = {};
    for (const name of Object.keys(slots))
      if (JSON.stringify(slots[name]) !== JSON.stringify(pseudoAnchor.slots?.[name]))
        changes[name] = [pseudoAnchor.slots?.[name] ?? null, slots[name]];
    const preserved = Object.keys(pseudoAnchor.slots || {}).filter(
      (name) => !(name in changes) && pseudoAnchor.slots[name] != null,
    );
    const suppress =
      operation === 'SUPPRESS_TOPIC'
        ? {
            topics: [pseudoAnchor.slots?.topic || pseudoAnchor.title].filter(Boolean),
            taskId: pseudoAnchor.id,
          }
        : { topics: [] };
    // A file / chart / translation request applied to the current result keeps the task but runs that intent's
    // pipeline — only when it produces a richer output than the task already does ("export it as PDF" turns a chart
    // into a file; "compare with X" on a chart stays a chart).
    const rank = (id) =>
      ({ text: 0, number: 0, code: 0, table: 1, chart: 2, file: 3 })[
        registry.get(id)?.outputKind
      ] ?? 0;
    const applied =
      APPLICABLE_TO_RESULT.has(classification.intent) &&
      classification.intent !== pseudoAnchor.type &&
      (classification.intent === 'TRANSLATION' ||
        rank(classification.intent) > rank(pseudoAnchor.type))
        ? classification.intent
        : null;
    return finalize({
      ...base,
      intent: 'FOLLOW_UP',
      taskIntent: pseudoAnchor.type,
      appliedIntent: applied,
      dialogueAct: 'FOLLOW_UP',
      operation,
      continuity,
      confidence: Math.min(0.99, 0.55 + Math.max(0, scored.score) * 0.4),
      task: {
        id: pseudoAnchor.id,
        type: pseudoAnchor.type,
        title: pseudoAnchor.title,
        slots,
        changes,
        preserved,
        pendingAction: registry.get(pseudoAnchor.type)?.pendingAction || null,
        lastOutput: pseudoAnchor.lastOutput || null,
        // No stored task in THIS conversation (an older chat, or work recalled from another chat): commit creates one.
        implicit: !pseudoAnchor.id || String(pseudoAnchor.id).startsWith('xchat:'),
      },
      suppress,
      references: {
        ...base.references,
        documents: resolveDocuments(entities, documents, classification.intent),
        previousOutput: pseudoAnchor.lastOutput || null,
      },
      allowDirectMath: false,
      needs: {
        history: operation === 'SUPPRESS_TOPIC' ? 'none' : 'task',
        documents:
          ['DOCUMENT_QUERY', 'DOCUMENT_CONVERSION'].includes(pseudoAnchor.type) ||
          values.doc_refs !== undefined,
        memory: false,
        crossChat: false,
      },
    });
  }

  // ---- a new request (fresh conversation, new task or new topic) ------------------------------------------------
  let taskIntent = classification.intent;
  if (CONVERSATIONAL.has(taskIntent))
    taskIntent =
      classification.ranked.find((r) => !CONVERSATIONAL.has(r.intent) && r.p > 0.05)?.intent ||
      registry.fallbackIntent;
  if (modelDecision && decidedBy === 'model' && !CONVERSATIONAL.has(modelDecision.intent))
    taskIntent = modelDecision.intent;
  const slots = initialSlots(registry, taskIntent, entities, values);
  const newTopic = !!pseudoAnchor && (decision === 'new_topic' || !!entities.newTopicCue);
  const crossChat = taskIntent === 'CROSS_CHAT_RETRIEVAL' || (opId === 'RECALL' && !pseudoAnchor);
  return finalize({
    ...base,
    intent: taskIntent,
    taskIntent,
    dialogueAct: newTopic ? 'NEW_TOPIC' : 'NEW_REQUEST',
    operation:
      taskIntent === 'MATH'
        ? 'CALCULATE'
        : registry.isTaskIntent(taskIntent)
          ? 'CREATE_TASK'
          : 'ANSWER',
    continuity: {
      ...continuity,
      decision: pseudoAnchor ? (newTopic ? 'new_topic' : 'new_task') : 'none',
    },
    confidence: classification.confidence,
    task: {
      id: null,
      type: taskIntent,
      title: taskTitle(taskIntent, slots, entities),
      slots,
      changes: {},
      preserved: [],
      pendingAction: registry.get(taskIntent)?.pendingAction || null,
    },
    createTask:
      registry.isTaskIntent(taskIntent) && !['MATH', 'MEMORY_RETRIEVAL'].includes(taskIntent),
    // A side question that creates no task ("what is my name?") leaves the active task where it was.
    keepActive: !(
      registry.isTaskIntent(taskIntent) && !['MATH', 'MEMORY_RETRIEVAL'].includes(taskIntent)
    ),
    math:
      taskIntent === 'MATH' && entities.arithmetic
        ? { expression: entities.arithmetic.expression, value: entities.arithmetic.value }
        : null,
    // A bare "2023-2026" is never computed as arithmetic: only an explicit calculation is.
    allowDirectMath:
      taskIntent === 'MATH' &&
      !!entities.arithmetic &&
      (entities.arithmetic.explicit || !entities.arithmetic.yearsOnly),
    references: {
      ...base.references,
      previousOutput: null,
      documents: resolveDocuments(entities, documents, taskIntent),
    },
    needs: {
      history: newTopic ? 'none' : pseudoAnchor ? 'recent' : 'none',
      documents: taskIntent.startsWith('DOCUMENT_') || values.doc_refs !== undefined,
      memory: taskIntent === 'MEMORY_RETRIEVAL',
      crossChat,
    },
  });

  function finalize(resolution) {
    const out = {
      ...resolution,
      standaloneQuery: resolution.task
        ? standaloneRequest(registry, resolution.task, classification.normalized.original)
        : classification.normalized.original.trim(),
    };
    out.interpretation = interpretation(out, values);
    const check = validate(out, RESOLUTION_SCHEMA);
    if (!check.valid) {
      // Never act on a malformed resolution: fall back to "answer the message as it is".
      return {
        ...base,
        intent: registry.fallbackIntent,
        taskIntent: registry.fallbackIntent,
        dialogueAct: 'NEW_REQUEST',
        operation: 'ANSWER',
        continuity: { decision: 'none', score: 0, reasons: ['invalid-resolution'] },
        confidence: 0,
        task: null,
        needs: { history: 'full', documents: false, memory: false, crossChat: false },
        standaloneQuery: classification.normalized.original.trim(),
        invalid: check.errors,
        interpretation: { intent: registry.fallbackIntent, operation: 'ANSWER' },
      };
    }
    return out;
  }
}

function describeOutput(output) {
  if (!output) return null;
  const parts = [output.kind];
  if (output.chart?.chartType) parts.push(`${output.chart.chartType} chart`);
  if (output.file?.format)
    parts.push(`${output.file.format} file ${output.file.name || ''}`.trim());
  if (output.headings?.length) parts.push(`sections: ${output.headings.slice(0, 8).join(' / ')}`);
  return parts.filter(Boolean).join(', ');
}

/** Documents the message refers to: named files, then the latest upload of the named kind, then "this". */
function resolveDocuments(
  entities,
  { chatDocuments = [], earlierUploads = null } = {},
  intent = null,
) {
  const refs = entities.documents;
  const wantsDocument =
    refs.length > 0 ||
    (['DOCUMENT_QUERY', 'DOCUMENT_CONVERSION'].includes(intent) &&
      entities.references.anaphora.length > 0);
  if (!wantsDocument) return [];
  const byName = (docs, name) =>
    docs.find((d) => String(d.name || '').toLowerCase() === name.toLowerCase()) ||
    docs.find((d) =>
      String(d.name || '')
        .toLowerCase()
        .includes(name.toLowerCase().replace(/\.[a-z0-9]+$/, '')),
    );
  const byKind = (docs, kind) =>
    docs.find(
      (d) =>
        !kind ||
        String(d.name || '')
          .toLowerCase()
          .endsWith(`.${kind}`) ||
        d.kind === kind ||
        (kind === 'docx' && /\.docx?$/i.test(d.name || '')) ||
        (kind === 'xlsx' && /\.(?:xlsx?|csv)$/i.test(d.name || '')),
    );
  const found = [];
  for (const ref of refs.length ? refs : [{ reference: 'this' }]) {
    let doc = ref.name ? byName(chatDocuments, ref.name) : byKind(chatDocuments, ref.kind);
    let source = 'conversation';
    if (
      !doc &&
      typeof earlierUploads === 'function' &&
      (ref.name || ref.uploaded || ref.earlier || refs.length)
    ) {
      doc = earlierUploads({ name: ref.name || null, kind: ref.kind || null });
      source = 'earlier_chat';
    }
    if (doc && !found.some((f) => f.id === doc.id))
      found.push({ id: doc.id, name: doc.name, kind: doc.kind || ref.kind || null, source });
  }
  return found;
}

/** The compact, model-facing statement of what the message means (also logged for debugging). */
function interpretation(resolution, values) {
  const out = {
    intent: resolution.intent,
    ...(resolution.taskIntent !== resolution.intent ? { task_intent: resolution.taskIntent } : {}),
    ...(resolution.appliedIntent ? { applied_intent: resolution.appliedIntent } : {}),
    operation: resolution.operation,
  };
  if (resolution.task) {
    out.active_task = `${resolution.task.type.toLowerCase()}:${slug(resolution.task.slots?.topic || resolution.task.title)}`;
    for (const [name, [, next]] of Object.entries(resolution.task.changes || {})) {
      if (name === 'date_range' && next) {
        out.start_year = next.start?.year ?? null;
        out.end_year = next.end?.year ?? null;
      } else out[name] = next;
    }
    if (resolution.task.preserved?.length) out.preserved = resolution.task.preserved;
  }
  const previous = resolution.references?.previousOutput;
  if (previous?.kind && resolution.dialogueAct === 'FOLLOW_UP')
    out.previous_output = previous.chart?.chartType
      ? `${previous.chart.chartType}_chart`
      : previous.kind;
  if (resolution.math) out.expression = resolution.math.expression;
  if (resolution.dialogueAct === 'NEW_TOPIC') out.new_topic = true;
  if (resolution.references?.documents?.length)
    out.documents = resolution.references.documents.map((d) => d.name);
  if (resolution.clarification) out.clarification = resolution.clarification.reason;
  void values;
  return out;
}
