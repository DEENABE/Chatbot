/**
 * Context Orchestrator — one chat turn:
 *
 *   message ─► normalise ─► classify (rules + TF-IDF/SVM) ─► extract entities
 *           ─► resolve against conversation state (immediate / active task / long-term / cross-chat / documents)
 *           ─► plan (capabilities → existing services) ─► validate (pre)
 *           ─► [route executes: deterministic math, docintel, RAG, model]   (routes/chat.js, unchanged services)
 *           ─► validate answer (post, with one safe repair) ─► commit state (task, ledger, memories)
 *
 * begin() is synchronous apart from storage reads and never throws into the chat route: on any internal failure it
 * returns null and the route behaves exactly as it did before this module existed. In `shadow` mode every stage
 * runs and is logged, but the turn object reports active=false and the route ignores its decisions.
 */
import { contextConfig } from './config.js';
import { contextRegistry } from './registry/index.js';
import { toolRegistry } from './tools.js';
import { createContextClassifier, llmClassify } from './nlu/classifier.js';
import { resolveTurn } from './resolver.js';
import { buildContext } from './builder.js';
import { planTurn, publicPlanSteps } from './planner.js';
import {
  validateBeforeExecution,
  validateAnswer,
  chartRepairPrompt,
  repairedChartBlock,
  extractCharts,
} from './validator.js';
import { ContextStore, turnHash } from './state/store.js';
import { formatNumber } from '../intelligence/deterministic.js';

/** Cross-chat memory is best effort: a failed write never loses the conversation state saved with it. */
function remember(write) {
  try {
    return write();
  } catch (error) {
    console.warn('[context] memory not saved:', error.message);
    return null;
  }
}
const ms = (start) => Math.round((performance.now() - start) * 1000) / 1000;
const FILE_LINK = /\[([^\]]+)\]\(#chanakya-(?:output|docintel)=([^)]+)\)/;
const DAY = 86_400_000;

/** What a produced answer contains, in a form the next turn can reuse (generic by output kind). */
export function describeAnswer(answer) {
  const text = String(answer || '');
  const charts = extractCharts(text).filter((c) => c.ok);
  const chart = charts.at(-1)?.chart || null;
  const file = text.match(FILE_LINK);
  const code = text.match(/```([a-z0-9+#-]+)\n/i);
  const table = text.match(/^\s*\|(.+)\|\s*$/m);
  const headings = [...text.matchAll(/^#{1,4}\s+(.+)$/gm)].map((m) => m[1].trim()).slice(0, 12);
  const prose = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/(?:^[ \t]*\|.*\|[ \t]*(?:\n|$)){2,}/gm, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const kind = chart
    ? 'chart'
    : file
      ? 'file'
      : code && code[1] !== 'chart'
        ? 'code'
        : table
          ? 'table'
          : 'text';
  return {
    kind,
    chart: chart
      ? {
          chartType: chart.chartType,
          title: chart.title,
          labels: chart.labels.slice(0, 40),
          series: chart.series
            .slice(0, 6)
            .map((s) => ({ name: s.name, values: s.values.slice(0, 40) })),
        }
      : null,
    file: file
      ? {
          name: file[1],
          link: file[2].slice(0, 200),
          format: (file[1].match(/\.([a-z0-9]{2,5})$/i)?.[1] || '').toLowerCase() || null,
        }
      : null,
    codeLanguage: kind === 'code' ? code[1] : null,
    tableHeader: table
      ? table[1]
          .split('|')
          .map((c) => c.trim())
          .filter(Boolean)
          .slice(0, 12)
      : null,
    headings,
    summary: prose.slice(0, 600),
    askedQuestion: /\?\s*$/.test(prose.slice(-200)),
    length: text.length,
  };
}

export function createContextOrchestrator({
  db,
  registry = contextRegistry(),
  tools = toolRegistry(),
  cacheDir = null,
  now = () => new Date(),
  uploads = null,
  classifier: sharedClassifier = null,
} = {}) {
  let store = null;
  const getStore = () => {
    if (!store) {
      const config = contextConfig();
      store = new ContextStore(db, { maxTasks: config.maxTasks, maxMemories: config.maxMemories });
    }
    return store;
  };
  const classifier = sharedClassifier || createContextClassifier(registry, { cacheDir });
  const recent = [];
  const record = (entry) => {
    recent.push(entry);
    if (recent.length > 200) recent.shift();
  };

  /** Earlier uploads of this user (other chats), by name or kind; null when none. Isolation: uploads() is per user. */
  function earlierUploadsFor(userId, conversationId) {
    if (typeof uploads !== 'function') return null;
    let cached = null;
    return ({ name, kind }) => {
      cached ||= uploads(userId, conversationId) || [];
      const recentEnough = (doc) =>
        !doc.createdAt || Date.parse(doc.createdAt) >= Date.now() - 60 * DAY;
      if (name) {
        const stem = name.toLowerCase().replace(/\.[a-z0-9]+$/, '');
        return (
          cached.find((d) => String(d.name || '').toLowerCase() === name.toLowerCase()) ||
          cached.find((d) =>
            String(d.name || '')
              .toLowerCase()
              .includes(stem),
          ) ||
          null
        );
      }
      const ofKind = cached.filter(recentEnough).filter(
        (d) =>
          !kind ||
          String(d.name || '')
            .toLowerCase()
            .endsWith(`.${kind}`) ||
          d.kind === kind ||
          (kind === 'docx' && /\.docx?$/i.test(d.name || '')) ||
          (kind === 'xlsx' && /\.(?:xlsx?|csv)$/i.test(d.name || '')),
      );
      return ofKind[0] || null;
    };
  }

  /**
   * Start a turn. Returns null when the orchestrator is off or anything fails (the route then keeps its old path).
   */
  function begin({
    userId,
    conversationId,
    message,
    history = [],
    chatDocuments = [],
    computerRequest = null,
    hasAttachments = false,
  }) {
    const config = contextConfig();
    if (config.mode === 'off' || typeof message !== 'string' || !message.trim()) return null;
    const started = performance.now();
    try {
      const s = getStore();
      const owned = s.owns(userId, conversationId);
      const state = {
        context: owned ? s.getContext(userId, conversationId) : s.emptyContext(conversationId),
        tasks: owned ? s.listTasks(userId, conversationId) : [],
      };
      const loadMs = ms(started);
      const t1 = performance.now();
      const classification = classifier.classify(message, {
        computerRequest,
        minConfidence: config.minConfidence,
        now: now(),
      });
      const classifyMs = ms(t1);
      const t2 = performance.now();
      const documents = {
        chatDocuments,
        earlierUploads:
          config.crossChatDocuments && !chatDocuments.length && !hasAttachments
            ? earlierUploadsFor(userId, conversationId)
            : null,
      };
      let resolution = resolveTurn({ classification, state, history, registry, config, documents });
      // A reference with nothing to refer to in this chat may point at work from another chat.
      let crossChatAnchor = null;
      if (
        (resolution.clarification?.reason === 'no-referent' || resolution.softReference) &&
        config.crossChatMemory
      ) {
        // The subject named in the message decides which earlier result is meant; without one, the newest output of
        // the kind referred to ("the chart") is.
        const e = classification.entities;
        const query = (e.topics.length ? e.topics : [e.references.output, ...e.shape.contentTokens])
          .filter(Boolean)
          .join(' ');
        const hit = query.trim()
          ? s.searchMemories(userId, query, {
              types: ['task_result'],
              excludeConversationId: conversationId,
              limit: 1,
            })[0]
          : null;
        if (
          hit &&
          hit.score >= 0.45 &&
          hit.metadata?.taskType &&
          registry.has(hit.metadata.taskType)
        ) {
          crossChatAnchor = hit;
          const pseudo = {
            id: `xchat:${hit.id}`,
            type: hit.metadata.taskType,
            title: hit.title,
            slots: hit.metadata.slots || {},
            topicKeywords: String(hit.metadata.keywords || '').split(' '),
            lastOutput: hit.metadata.output || null,
            history: [],
          };
          resolution = resolveTurn({
            classification,
            state: { context: { ...state.context, activeTaskId: pseudo.id }, tasks: [pseudo] },
            history,
            registry,
            config,
            documents,
          });
          resolution.references = {
            ...resolution.references,
            crossChat: { conversationId: hit.conversationId, title: hit.title },
          };
        }
      }
      const resolveMs = ms(t2);
      const t3 = performance.now();
      let plan = planTurn(resolution, { registry, tools });
      let pre = validateBeforeExecution(resolution, plan, { now: now() });
      resolution = pre.resolution;
      // A request that names nothing to work on ("draw a pie chart") is asked about instead of invented. Never in a
      // chat with files (they are the subject), and only for content-producing requests the classifier is sure of.
      const e = classification.entities;
      const underspecified =
        !chatDocuments.length &&
        !hasAttachments &&
        !e.topics.length &&
        !e.properNouns.length &&
        !e.documents.length &&
        classification.confidence >= 0.75;
      const ASK = {
        CHART_GENERATION:
          'What should the chart show — which data or topic (and, if you have them, the figures)?',
        DOCUMENT_GENERATION: 'What should the document be about?',
        COMPARISON: 'What would you like me to compare?',
      };
      if (
        !resolution.clarification &&
        plan.missing.length &&
        underspecified &&
        ASK[resolution.taskIntent] &&
        resolution.dialogueAct !== 'FOLLOW_UP' &&
        resolution.operation === 'CREATE_TASK'
      ) {
        resolution = {
          ...resolution,
          operation: 'CLARIFY',
          clarification: {
            reason: 'missing-slot',
            question: ASK[resolution.taskIntent],
            options: [],
          },
        };
        plan = planTurn(resolution, { registry, tools });
        pre = validateBeforeExecution(resolution, plan, { now: now() });
      }
      const planMs = ms(t3);
      const needsModel =
        config.llmFallback !== 'off' &&
        resolution.continuity?.decidedBy === 'fallback-rule' &&
        (config.llmFallback === 'on' || state.tasks.length > 0);
      const turn = createTurn({
        config,
        userId,
        conversationId,
        message,
        history,
        state,
        classification,
        resolution,
        plan,
        pre,
        needsModel,
        crossChatAnchor,
        timings: { loadMs, classifyMs, resolveMs, planMs },
      });
      console.log(
        `[context] ${resolution.intent}${resolution.taskIntent !== resolution.intent ? `→${resolution.taskIntent}` : ''} · ${resolution.operation} · ${resolution.dialogueAct} · ${resolution.continuity.decision}(${resolution.continuity.score}) · conf ${resolution.confidence?.toFixed?.(2)} · ${ms(started)}ms${config.mode === 'shadow' ? ' · shadow' : ''}`,
      );
      return turn;
    } catch (error) {
      console.warn('[context] orchestration skipped:', error.message);
      return null;
    }
  }

  function createTurn({
    config,
    userId,
    conversationId,
    message,
    history,
    state,
    classification,
    resolution,
    plan,
    pre,
    needsModel,
    crossChatAnchor,
    timings,
  }) {
    const active = config.mode === 'on';
    const turn = {
      mode: config.mode,
      active,
      classification,
      resolution,
      plan,
      pre,
      needsModel,
      timings,
      built: null,
      validation: null,
      crossChatAnchor,

      /** Resolve the uncertain band with the model already serving this chat (same num_ctx: no reload). */
      async refine({ complete, signal } = {}) {
        if (!active || !this.needsModel || typeof complete !== 'function') return false;
        const started = performance.now();
        const decision = await llmClassify({
          message,
          registry,
          activeTask: state.tasks[0] || null,
          lastAssistant: [...history].reverse().find((h) => h?.role === 'assistant')?.content || '',
          complete,
          timeoutMs: config.llmTimeoutMs,
          signal,
        });
        this.timings.modelMs = ms(started);
        this.needsModel = false;
        if (!decision || decision.confidence < 0.6) return false;
        const documents = { chatDocuments: [], earlierUploads: null };
        this.resolution = resolveTurn({
          classification,
          state,
          history,
          registry,
          config,
          documents,
          modelDecision: decision,
        });
        this.plan = planTurn(this.resolution, { registry, tools });
        this.pre = validateBeforeExecution(this.resolution, this.plan, { now: now() });
        this.resolution = this.pre.resolution;
        console.log(
          `[context] model tie-break → ${this.resolution.intent} · ${this.resolution.operation} · ${this.resolution.continuity.decision} (${this.timings.modelMs}ms)`,
        );
        return true;
      },

      /** May the route answer this message with the deterministic arithmetic shortcut? */
      allowsDirectMath() {
        return !active || this.resolution.allowDirectMath === true;
      },

      /** A calculation the route's own parser cannot read ("2023 minus 2026"), answered exactly. */
      directMathAnswer() {
        if (!active || !this.resolution.allowDirectMath || !this.resolution.math) return null;
        const { expression, value } = this.resolution.math;
        return `**${expression} = ${formatNumber(value)}**`;
      },

      /** One clarification question instead of a guess, or null. */
      clarificationAnswer() {
        return active && this.resolution.clarification
          ? this.resolution.clarification.question
          : null;
      },

      /** Uploads from other chats this message explicitly refers to (owned by the same user). */
      earlierUploads() {
        if (!active) return [];
        return (this.resolution.references?.documents || []).filter(
          (d) => d.source === 'earlier_chat',
        );
      },

      /** Retrieval text for an elliptical follow-up ("and for 2025?") — the resolved, self-contained request. */
      searchText() {
        if (!active || this.resolution.dialogueAct !== 'FOLLOW_UP') return undefined;
        return this.resolution.standaloneQuery;
      },

      crossChatMemories() {
        if (!active || !config.crossChatMemory || !this.resolution.needs?.crossChat) return [];
        const query = [this.resolution.standaloneQuery, ...classification.entities.topics].join(
          ' ',
        );
        return getStore().searchMemories(userId, query, {
          excludeConversationId: conversationId,
          limit: 4,
          minConfidence: 0.3,
        });
      },

      /** Select history and assemble the context blocks within the budget. */
      build({
        systemContent = '',
        memoryText = '',
        inputTokens,
        selectorInput = null,
        historyBudget = null,
      } = {}) {
        if (!active) return null;
        const started = performance.now();
        const crossChat = this.crossChatMemories();
        const suppressedTaskIds = getStore()
          .listTasks(userId, conversationId, { statuses: ['cancelled'], limit: 20 })
          .map((t) => t.id);
        this.built = buildContext({
          resolution: this.resolution,
          history,
          message,
          state: { ...state, suppressedTaskIds },
          inputTokens: inputTokens || config.defaultInputTokens,
          allocation: config.allocation,
          systemContent,
          memoryText,
          crossChat,
          selectorInput,
          historyBudget,
          expects: this.plan?.expects || null,
        });
        this.timings.buildMs = ms(started);
        return this.built;
      },

      /**
       * Post-execution validation with one safe repair. `complete` is a JSON completion bound to the routed model.
       * Returns the (possibly extended) answer; extensions are also streamed with `emit`.
       */
      async validateAnswer(
        answer,
        { emit = () => {}, hasSources = false, complete = null, signal } = {},
      ) {
        if (!active || !answer) return answer;
        const started = performance.now();
        let text = answer;
        const result = validateAnswer(text, {
          resolution: this.resolution,
          plan: this.plan,
          hasSources,
          now: now(),
        });
        if (result.retag) {
          // Right content, wrong fence: the chat already draws the streamed block (frontend/src/chat/chatCharts.js
          // reads the same layouts), so nothing is emitted — that would draw the chart twice. The saved message
          // holds the canonical ```chart block in place of the mis-tagged one, for history and export. No model call.
          text = text.replace(result.retag.fence, () => result.retag.block);
          result.repaired = 'chart-retag';
        }
        if (
          result.needsChartRepair &&
          config.chartRetry &&
          typeof complete === 'function' &&
          !signal?.aborted
        ) {
          try {
            const repaired = repairedChartBlock(
              await complete({ ...chartRepairPrompt(this.resolution), signal }),
              this.resolution,
            );
            if (repaired) {
              const note = repaired.estimated
                ? '\n_Figures are model estimates, not verified data._'
                : '';
              text += repaired.block + note;
              emit(repaired.block + note);
              result.repaired = 'chart';
            }
          } catch {
            // The note below is the honest fallback.
          }
        }
        if (result.needsChartRepair && !result.repaired) {
          const note =
            '\n\n_No chart was drawn: I could not produce chart data I can stand behind for this request. Tell me the figures or a source and I will chart them._';
          text += note;
          emit(note);
        }
        const notes = result.notes.filter(
          (n) => !text.includes(n) && !(result.repaired && /estimates/.test(n)),
        );
        if (notes.length) {
          const block = `\n\n${notes.join('\n')}`;
          text += block;
          emit(block);
        }
        this.validation = { ...result, charts: undefined, ms: ms(started) };
        return text;
      },

      /** Persist what this turn changed. `saved` is the stored assistant message (or null). */
      commit({ answer = '', savedMessageId = null, userMessage = message } = {}) {
        if (!active) return null;
        const started = performance.now();
        try {
          const s = getStore();
          if (!s.owns(userId, conversationId)) return null;
          const r = this.resolution;
          const context = s.getContext(userId, conversationId);
          const output = answer ? describeAnswer(answer) : null;
          let taskId = context.activeTaskId;
          let task = null;
          if (r.clarification) {
            context.pendingClarification = {
              question: r.clarification.question,
              options: r.clarification.options || [],
              originalMessage: message,
              at: Date.now(),
            };
            taskId = r.task?.id || context.activeTaskId;
          } else {
            if (r.clearClarification || context.pendingClarification)
              context.pendingClarification = null;
            const status = output?.askedQuestion
              ? 'awaiting_input'
              : output && output.kind !== 'text'
                ? 'completed'
                : 'active';
            if (r.operation === 'SUPPRESS_TOPIC') {
              if (r.task?.id)
                s.updateTask(userId, r.task.id, {
                  status: 'cancelled',
                  operation: 'SUPPRESS_TOPIC',
                  message,
                });
              if (r.task?.id) s.forgetMemories(userId, { taskId: r.task.id });
              context.suppressedTopics = [
                ...(context.suppressedTopics || []),
                ...(r.suppress?.topics || []),
              ];
              context.activeTaskId = null;
              context.activeTopic = null;
              taskId = null;
            } else if (r.dialogueAct === 'FOLLOW_UP' && r.task?.id && !r.task.implicit) {
              task = s.updateTask(userId, r.task.id, {
                slots: Object.fromEntries(
                  Object.entries(r.task.changes || {}).map(([k, [, v]]) => [k, v]),
                ),
                status: r.operation === 'CONTINUE' && output?.kind === 'text' ? 'active' : status,
                lastOutput:
                  output && output.kind !== 'text'
                    ? output
                    : output
                      ? {
                          ...(r.task.lastOutput || {}),
                          summary: output.summary,
                          kind: r.task.lastOutput?.kind || 'text',
                          headings: output.headings,
                        }
                      : undefined,
                operation: r.operation,
                message,
              })?.task;
              taskId = r.task.id;
            } else if (
              (r.dialogueAct === 'FOLLOW_UP' && r.task && (!r.task.id || r.task.implicit)) ||
              (r.createTask && r.task)
            ) {
              task = s.createTask(userId, conversationId, {
                type: r.task.type,
                title: r.task.title,
                slots: r.task.slots,
                pendingAction: r.task.pendingAction || null,
                steps: this.plan.steps.map((step) => ({
                  capability: step.detail ? `${step.capability}:${step.detail}` : step.capability,
                  status: output ? 'done' : 'pending',
                })),
                originRequest: r.task.id ? null : r.standaloneQuery || message,
                topicKeywords:
                  [...classification.entities.topics, ...(r.task.slots?.subjects || [])]
                    .join(' ')
                    .toLowerCase()
                    .match(/[\p{L}\p{N}]{3,}/gu)
                    ?.slice(0, 24) || [],
                status,
              });
              if (task && output)
                s.updateTask(userId, task.id, { lastOutput: output, operation: 'OUTPUT' });
              // The task that was active before a new topic stays resumable, but is no longer the active one.
              if (
                task &&
                context.activeTaskId &&
                context.activeTaskId !== task.id &&
                r.dialogueAct === 'NEW_TOPIC'
              )
                s.updateTask(userId, context.activeTaskId, {
                  status: 'paused',
                  operation: 'PAUSED_BY_NEW_TOPIC',
                });
              taskId = task?.id || taskId;
            } else if (!r.keepActive && r.dialogueAct === 'NEW_TOPIC') {
              taskId = null;
            }
            context.activeTaskId = taskId;
            const current = taskId ? s.getTask(userId, taskId) : null;
            context.activeTopic =
              current?.slots?.topic ||
              current?.title ||
              (r.dialogueAct === 'NEW_TOPIC' ? null : context.activeTopic);
            context.topicKeywords = current?.topicKeywords || context.topicKeywords;
            // Cross-chat memory: results worth recalling, never every message.
            if (
              config.crossChatMemory &&
              current &&
              output &&
              (output.kind !== 'text' || output.length >= 300)
            ) {
              const keywords = [
                ...(current.topicKeywords || []),
                ...Object.values(current.slots || {})
                  .flat()
                  .filter((v) => typeof v === 'string'),
              ];
              const chartText = output.chart
                ? ` Chart (${output.chart.chartType}): ${output.chart.labels.map((l, i) => `${l}=${output.chart.series.map((s) => s.values[i]).join('/')}`).join(', ')}`
                : '';
              remember(() =>
                s.addMemory(userId, {
                  conversationId,
                  type: 'task_result',
                  title: current.title || current.type,
                  content: `${output.summary}${chartText}`.slice(0, 3000),
                  keywords,
                  metadata: {
                    taskType: current.type,
                    slots: current.slots,
                    output: {
                      kind: output.kind,
                      chart: output.chart,
                      file: output.file,
                      headings: output.headings,
                    },
                    keywords: keywords.join(' '),
                  },
                  confidence: output.kind === 'text' ? 0.5 : 0.7,
                  source: 'assistant_output',
                  sourceMessageId: savedMessageId,
                  taskId: current.id,
                }),
              );
            }
            for (const doc of r.references?.documents || []) {
              context.referencedDocuments = [...(context.referencedDocuments || []), doc.id];
              if (config.crossChatMemory)
                remember(() =>
                  s.addMemory(userId, {
                    conversationId,
                    type: 'document_ref',
                    title: doc.name || 'document',
                    content: `Document ${doc.name} referred to in this conversation for ${r.taskIntent.toLowerCase()}.`,
                    keywords: [doc.name, doc.kind].filter(Boolean),
                    metadata: { documentId: doc.id, kind: doc.kind },
                    confidence: 0.6,
                    source: 'upload',
                  }),
                );
            }
          }
          context.lastIntent = r.intent;
          context.turns = [
            ...(context.turns || []),
            { h: turnHash(userMessage), role: 'user', taskId, intent: r.intent, at: Date.now() },
            ...(answer ? [{ h: turnHash(answer), role: 'assistant', taskId, at: Date.now() }] : []),
          ];
          s.saveContext(userId, conversationId, context);
          this.timings.commitMs = ms(started);
          record({
            at: Date.now(),
            intent: r.intent,
            taskIntent: r.taskIntent,
            operation: r.operation,
            act: r.dialogueAct,
            decision: r.continuity.decision,
            decidedBy: r.continuity.decidedBy,
            confidence: r.confidence,
            timings: { ...this.timings },
            tokens: this.built?.tokens || null,
            baseline: this.built?.baseline || null,
            validation: this.validation
              ? {
                  ok: this.validation.ok,
                  issues: this.validation.issues.map((i) => i.code),
                  repaired: this.validation.repaired || null,
                }
              : null,
          });
          return { taskId };
        } catch (error) {
          console.warn('[context] state not saved:', error.message);
          return null;
        }
      },

      /** Labels for the client's route event (no internals, no model names). */
      publicInfo() {
        const r = this.resolution;
        return {
          mode: config.mode,
          intent: r.intent,
          taskIntent: r.taskIntent,
          operation: r.operation,
          dialogueAct: r.dialogueAct,
          continuity: r.continuity.decision,
          confidence: Math.round((r.confidence || 0) * 1000) / 1000,
          ...(r.task?.title ? { task: r.task.title } : {}),
          plan: publicPlanSteps(this.plan),
          ...(r.clarification ? { clarification: true } : {}),
          ...(r.steps ? { steps: r.steps.map((s) => s.intent) } : {}),
        };
      },
    };
    return turn;
  }

  return {
    begin,
    classifier,
    registry,
    tools,
    store: getStore,
    warmup: () => classifier.warmup(),
    stats() {
      const n = recent.length || 1;
      const avg = (pick) =>
        Math.round((recent.reduce((sum, r) => sum + (pick(r) || 0), 0) / n) * 1000) / 1000;
      return {
        turns: recent.length,
        avgClassifyMs: avg((r) => r.timings.classifyMs),
        avgResolveMs: avg((r) => r.timings.resolveMs),
        avgBuildMs: avg((r) => r.timings.buildMs),
        avgHistoryTokens: avg((r) => r.tokens?.history),
        avgBaselineHistoryTokens: avg((r) => r.baseline?.historyTokens),
        modelTieBreaks: recent.filter((r) => r.decidedBy === 'model').length,
        recent: recent.slice(-20),
        classifier: classifier.info(),
      };
    },
  };
}
