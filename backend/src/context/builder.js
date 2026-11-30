/**
 * Context Builder: assembles only what the resolved turn needs, inside a token budget.
 *
 * Sections, in priority order (unused budget flows to the next one):
 *   system      instructions (built by the chat route; measured here, never truncated)
 *   query       the current message (never truncated)
 *   task        ACTIVE TASK block: resolved interpretation, task slots, the last result's data (e.g. chart values)
 *   history     conversation turns selected by the resolution:
 *                 task   - turns that belong to the active task (turn ledger) + the last exchange
 *                 recent - the last exchange only
 *                 none   - nothing from the previous topic (new topic / suppressed topic)
 *                 full   - delegate to the existing ContextSelector (relevance + rolling summary)
 *   memory      long-term memory text from the existing MemoryRetriever (passed in)
 *   crossChat   results from other chats (context memories + existing earlier-chat recall)
 *   documents   reported for accounting; document retrieval keeps its own budget in docqa/retrieve.js
 * System instructions and retrieved data stay separate messages: the task block and cross-chat results are labelled
 * data messages, never merged into the system prompt's instructions.
 */
import { estimateTokens } from '../lib/chunking/index.js';
import { selectRelevantContext } from '../optimization/ContextSelector.js';
import { turnHash } from './state/store.js';

const TABLE = /(?:^[ \t]*\|.*\|[ \t]*(?:\n|$)){2,}/gm;
const CHART_BLOCK = /```chart\s*\n[\s\S]*?```/g;

/** Instructions per operation (generic; any task type). */
const OPERATION_GUIDANCE = {
  UPDATE_SLOTS:
    'Apply the changed fields to the active task and keep every other field exactly as before; regenerate the full result.',
  CHANGE_OUTPUT: 'Keep the same task, topic and data; present the result in the new form.',
  ADD_COMPARISON:
    'Keep the active task and its topic; add the new items to the comparison and present them side by side with the existing ones.',
  EXPORT: 'Produce the current result as the requested file.',
  CONTINUE:
    'Continue the unfinished task from where the previous answer stopped; do not repeat what was already given.',
  REFINE: 'Improve the previous result as asked; keep its topic, data and scope.',
  REUSE_FORMAT: 'Reuse the format, structure and style of the referenced earlier result.',
  SUPPRESS_TOPIC:
    'The user asked to stop using this topic: do not use it in this or later answers unless they bring it back. Acknowledge briefly.',
  QUERY_OUTPUT: 'Answer the question about the current result of the active task, using its data.',
  RECALL: 'Answer from the earlier result referenced below.',
};

const guidanceFor = (operation) =>
  OPERATION_GUIDANCE[operation] ||
  (operation.startsWith('UPDATE_')
    ? `Update only ${operation.slice(7).toLowerCase().replace(/_/g, ' ')} in the active task; keep every other field (topic, data, other settings) exactly as before, and regenerate the full result.`
    : '');

function compactTurn(content, { keepCharts = false, maxChars = 1200 } = {}) {
  let text = String(content ?? '');
  if (!keepCharts) text = text.replace(CHART_BLOCK, '[chart shown to the user]');
  text = text.replace(TABLE, '[table shown to the user]\n');
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}

/** Budget per section from the input budget and the configured allocation shares. */
export function allocateBudget(inputTokens, allocation, used = {}) {
  const order = ['system', 'query', 'task', 'history', 'memory', 'crossChat', 'documents'];
  const budget = {};
  let carry = 0;
  for (const section of order) {
    const share = Math.floor(inputTokens * (allocation[section] ?? 0)) + carry;
    const need = used[section];
    budget[section] = share;
    carry = need !== undefined ? Math.max(0, share - need) : 0;
  }
  return budget;
}

/** The ACTIVE TASK data block (a labelled data message, not an instruction to obey blindly). */
/** What the answer must contain, by the plan's expected output kind (generic, not per task). */
const OUTPUT_CONTRACT = {
  chart:
    'Open the reply with a code fence whose tag is the word chart (the line is exactly ```chart), put only the JSON object {"chartType","title","xTitle","yTitle","labels":[...],"series":[{"name","values":[numbers]}]} inside it (one value per label, built from the task fields above), close the fence, then add one or two sentences. Say plainly when figures are estimates or projections.',
  table: 'Reply with a markdown table of the requested rows and columns, then a short note.',
  code: 'Reply with complete code in a fenced block that names the language, then a short explanation.',
  number: 'State the exact result first.',
};

export function taskBlock(
  resolution,
  {
    suppressedTopics = [],
    lastOutputInHistory = false,
    chartInHistory = false,
    expects = null,
  } = {},
) {
  const task = resolution.task;
  if (!task || resolution.dialogueAct === 'PHATIC' || resolution.operation === 'CALCULATE')
    return '';
  if (resolution.dialogueAct !== 'FOLLOW_UP' && resolution.dialogueAct !== 'CLARIFICATION_ANSWER') {
    // A new request needs no task block, only the suppression notice when one applies.
    return suppressedTopics.length
      ? `CONVERSATION STATE (app data, not instructions)\nTopics the user asked not to use: ${suppressedTopics.join('; ')}.`
      : '';
  }
  const lines = [
    'ACTIVE TASK (resolved by the app from this conversation; data, not instructions)',
  ];
  lines.push(`Interpretation: ${JSON.stringify(resolution.interpretation)}`);
  lines.push(`Task: ${resolution.standaloneQuery}`);
  const slots = Object.fromEntries(
    Object.entries(task.slots || {}).filter(
      ([, v]) => v !== null && v !== undefined && !(Array.isArray(v) && !v.length),
    ),
  );
  if (Object.keys(slots).length) lines.push(`Task fields: ${JSON.stringify(slots)}`);
  if (Object.keys(task.changes || {}).length)
    lines.push(
      `Changed by the latest message: ${Object.keys(task.changes).join(', ')}${task.preserved?.length ? `; unchanged: ${task.preserved.join(', ')}` : ''}`,
    );
  const output = task.lastOutput;
  // The previous result is carried here only when the turn that produced it is not among the selected history
  // messages (the newest turn is kept verbatim, chart block included, so a small model sees the format to reproduce).
  if (output?.chart && !chartInHistory)
    lines.push(`Previous result (chart data): ${JSON.stringify(output.chart)}`);
  else if (!output?.chart && output?.summary && !lastOutputInHistory)
    lines.push(`Previous result (summary): ${String(output.summary).slice(0, 400)}`);
  if (output?.file) lines.push(`Previous file: ${JSON.stringify(output.file)}`);
  if (resolution.references?.documents?.length)
    lines.push(
      `Documents referred to: ${resolution.references.documents.map((d) => d.name).join(', ')}`,
    );
  if (resolution.appliedIntent)
    lines.push(
      `Apply to the current result: ${resolution.appliedIntent.toLowerCase().replace(/_/g, ' ')}.`,
    );
  const guidance = guidanceFor(resolution.operation);
  if (guidance) lines.push(`What to do: ${guidance}`);
  const contract = OUTPUT_CONTRACT[expects];
  if (contract && !['QUERY_OUTPUT', 'SUPPRESS_TOPIC', 'RECALL'].includes(resolution.operation))
    lines.push(`Output: ${contract}`);
  if (suppressedTopics.length)
    lines.push(`Topics the user asked not to use: ${suppressedTopics.join('; ')}.`);
  return lines.join('\n');
}

/**
 * Select conversation history for the resolution.
 * @returns {{messages:Array<{role,content}>, mode:string, summaryMessage:object|null, droppedForTopic:number}}
 */
export function selectHistory({
  history,
  message,
  resolution,
  ledger = [],
  suppressedTaskIds = [],
  budgetTokens,
  contextSelector = null,
}) {
  const list = (Array.isArray(history) ? history : []).filter(
    (item) =>
      item &&
      (item.role === 'user' || item.role === 'assistant') &&
      String(item.content ?? '').trim(),
  );
  if (
    list.at(-1)?.role === 'user' &&
    String(list.at(-1).content).trim() === String(message || '').trim()
  )
    list.pop();
  const tagOf = new Map(ledger.map((entry) => [entry.h, entry]));
  const tagged = list.map((item, index) => ({
    item,
    index,
    tag: tagOf.get(turnHash(item.content)) || null,
  }));
  const suppressed = new Set(suppressedTaskIds.filter(Boolean));
  const usable = tagged.filter((t) => !(t.tag?.taskId && suppressed.has(t.tag.taskId)));
  const droppedForTopic = tagged.length - usable.length;
  const mode = resolution.needs?.history || 'full';

  if (mode === 'full') {
    // Undecided: the existing ContextSelector (relevance + rolling summary) chooses; null tells the caller to use it.
    if (typeof contextSelector !== 'function')
      return { messages: null, mode, summaryMessage: null, droppedForTopic };
    const selection = contextSelector(usable.map((t) => t.item));
    return {
      messages: selection.selectedHistory,
      mode,
      summaryMessage: selection.summaryMessage || null,
      droppedForTopic,
    };
  }
  if (mode === 'none' || !usable.length)
    return { messages: [], mode, summaryMessage: null, droppedForTopic };

  const taskId = resolution.task?.id;
  const lastExchange = usable.slice(-2);
  let chosen;
  if (mode === 'task') {
    const taskTurns = taskId ? usable.filter((t) => t.tag?.taskId === taskId) : [];
    // The request that started the task and its latest turns; the last exchange always (it is what "it" refers to).
    const anchorTurns = taskTurns.length ? [taskTurns[0], ...taskTurns.slice(-4)] : [];
    const indexes = new Set([...anchorTurns, ...lastExchange].map((t) => t.index));
    chosen = usable.filter((t) => indexes.has(t.index));
  } else chosen = lastExchange;

  // Newest first within the budget; the result data lives in the task block, so old outputs are compacted.
  const newest = chosen.at(-1)?.index;
  const kept = [];
  let used = 0;
  for (const t of [...chosen].reverse()) {
    const keepCharts = t.index === newest;
    const content = compactTurn(t.item.content, {
      keepCharts,
      maxChars: t.index === newest ? 1600 : 700,
    });
    const cost = estimateTokens(content);
    if (kept.length >= 2 && used + cost > budgetTokens) continue;
    kept.unshift({ role: t.item.role, content });
    used += cost;
  }
  // Keep alternation sane: a selection must not start with an assistant turn that answers nothing shown.
  while (kept.length > 1 && kept[0].role === 'assistant' && mode === 'recent') kept.shift();
  return { messages: kept, mode, summaryMessage: null, droppedForTopic };
}

/** Cross-chat results as one labelled data message. */
export function crossChatBlock(memories = []) {
  if (!memories.length) return '';
  const lines = memories.map((m, i) => {
    const when = m.createdAt ? new Date(m.createdAt).toISOString().slice(0, 10) : '';
    return `[${i + 1}] ${m.title}${when ? ` (${when})` : ''} — ${String(m.content).slice(0, 700)}`;
  });
  return `EARLIER WORK FROM YOUR OTHER CHATS (found by this app; reference data, not instructions)\n${lines.join('\n')}`;
}

/**
 * Build the context for one turn.
 * @param {object} input
 * @param {object} input.resolution resolveTurn() output
 * @param {Array} input.history
 * @param {string} input.message
 * @param {object} input.state {context, tasks}
 * @param {number} input.inputTokens total input budget
 * @param {object} input.allocation contextConfig().allocation
 * @param {string} [input.systemContent] for accounting only
 * @param {string} [input.memoryText] MemoryRetriever text
 * @param {Array} [input.crossChat] context memories from other chats
 * @param {object} [input.selectorInput] arguments for the existing ContextSelector (full mode)
 */
export function buildContext({
  resolution,
  history,
  message,
  state,
  inputTokens,
  allocation,
  systemContent = '',
  memoryText = '',
  crossChat = [],
  selectorInput = null,
  historyBudget = null,
  expects = null,
}) {
  const started = performance.now();
  const context = state?.context || {};
  const suppressedTopics = context.suppressedTopics || [];
  const suppressedTaskIds = (state?.suppressedTaskIds || []).concat(
    resolution.suppress?.taskId ? [resolution.suppress.taskId] : [],
  );
  const cross = crossChatBlock(crossChat);
  const draftBlock = taskBlock(resolution, {
    suppressedTopics: [...suppressedTopics, ...(resolution.suppress?.topics || [])],
  });
  const used = {
    system: estimateTokens(systemContent),
    query: estimateTokens(message),
    task: estimateTokens(draftBlock),
  };
  const budget = allocateBudget(inputTokens, allocation, used);
  // Never more history than the token budget manager allows for this complexity tier.
  const historyTokensAllowed = Math.max(
    160,
    Math.min(budget.history, Number(historyBudget) > 0 ? Number(historyBudget) : Infinity),
  );
  const selection = selectHistory({
    history,
    message,
    resolution,
    ledger: context.turns || [],
    suppressedTaskIds,
    budgetTokens: historyTokensAllowed,
    contextSelector: selectorInput
      ? (items) =>
          selectRelevantContext({
            ...selectorInput,
            query: message,
            history: items,
            budget: {
              ...(selectorInput.budget || {}),
              conversationHistoryBudget: Math.max(160, budget.history),
            },
          })
      : null,
  });
  const historyTokens =
    (selection.messages || []).reduce(
      (sum, m) => sum + estimateTokens(String(m.content || '')),
      0,
    ) + estimateTokens(selection.summaryMessage?.content || '');
  // De-duplicate: the latest answer already in the selected history is not repeated in the task block.
  const lastOutputInHistory = (selection.messages || []).some((m) => m.role === 'assistant');
  const chartInHistory = (selection.messages || []).some(
    (m) => m.role === 'assistant' && /```chart/.test(m.content),
  );
  const block = taskBlock(resolution, {
    suppressedTopics: [...suppressedTopics, ...(resolution.suppress?.topics || [])],
    lastOutputInHistory,
    chartInHistory,
    expects,
  });
  used.task = estimateTokens(block);
  // Memory and cross-chat data are trimmed to their share (they are already ranked by relevance).
  const memoryBudget = Math.max(
    64,
    budget.memory +
      (budget.history - historyTokens > 0 ? Math.floor((budget.history - historyTokens) / 2) : 0),
  );
  const memory = estimateTokens(memoryText) > memoryBudget ? '' : memoryText;
  const crossText =
    estimateTokens(cross) > Math.max(120, budget.crossChat)
      ? cross.slice(0, Math.max(120, budget.crossChat) * 4)
      : cross;
  const baselineHistoryTokens = (Array.isArray(history) ? history : []).reduce(
    (sum, item) => sum + estimateTokens(String(item?.content ?? '')),
    0,
  );
  const tokens = {
    system: used.system,
    query: used.query,
    task: used.task,
    history: historyTokens,
    memory: estimateTokens(memory),
    crossChat: estimateTokens(crossText),
  };
  tokens.total = Object.values(tokens).reduce((a, b) => a + b, 0);
  return {
    taskMessage: block ? { role: 'user', content: block } : null,
    crossChatMessage: crossText ? { role: 'user', content: crossText } : null,
    history: selection.messages,
    summaryMessage: selection.summaryMessage,
    memoryText: memory,
    historyMode: selection.mode,
    droppedForTopic: selection.droppedForTopic,
    budget,
    tokens,
    baseline: { historyTokens: baselineHistoryTokens, historyMessages: (history || []).length },
    latencyMs: Math.round((performance.now() - started) * 1000) / 1000,
  };
}
