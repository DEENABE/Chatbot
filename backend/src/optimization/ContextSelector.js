/**
 * @module optimization/ContextSelector
 * @description Selects only the minimal relevant conversation history and context
 * needed to answer the current user query within TokenBudgetManager limits.
 *
 * Guarantees:
 *   - Never dumps 50–500 irrelevant old messages into Ollama.
 *   - Preserves active tool-call/tool-result chains intact during multi-step tool execution.
 *   - Compresses long histories into: [Rolling Summary] + [Query-Relevant Earlier Turns] + [Recent Window].
 *   - Drops unrelated noisy history for direct MEMORY_QA ("What is my name?").
 *   - Compacts giant markdown tables and verbose old assistant turns cleanly.
 */
import { estimateTokens } from '../lib/chunking/index.js';
import { getOrUpdateConversationSummary } from './ConversationSummarizer.js';
import { CANONICAL_INTENTS as I } from './IntentTaxonomy.js';
import { isFeatureEnabled } from './config.js';

const STOP_WORDS = new Set(
  'the a an is are was were be been of in on to and or for with from at by as it this that these those my your our their what who when where which how why can could would should do does did have has had tell me give show please about'.split(
    ' ',
  ),
);

const extractKeywords = (text) =>
  [
    ...new Set(
      (String(text || '').toLowerCase().match(/[\p{L}\p{N}_]{3,}/gu) || []).filter(
        (w) => !STOP_WORDS.has(w),
      ),
    ),
  ];

const FOLLOW_UP_RE =
  /^\s*(?:and|also|but|so|then|what\s+about|how\s+about|why|more|continue|elaborate|explain\s+(?:that|it|this|more|further)|simpler|shorter|same|can\s+you|when\s+was\s+it|who\s+made\s+it)\b|\b(?:previous|last|above|earlier|that|it|they|them|second\s+point|first\s+point)\b/i;

const FILLER_MSG_RE =
  /^(?:hi|hello|hey|thanks?|thank\s+you|ok(?:ay)?|cool|nice|great|awesome|got\s+it|sounds?\s+good|haha|lol|bye)[!.?,\s]*$/i;

function compactMessageContent(content, maxChars) {
  let text = String(content ?? '').replace(
    /(?:^[ \t]*\|.*\|[ \t]*(?:\n|$)){2,}/gm,
    '[table shown to the user]\n',
  );
  if (text.length > maxChars) {
    text = `${text.slice(0, maxChars - 1)}…`;
  }
  return text;
}

function normalizeMessage(item, { maxChars = 1200, keepTools = false } = {}) {
  const role =
    item.role === 'assistant' ? 'assistant' : item.role === 'tool' ? 'tool' : 'user';
  return {
    role,
    content: role === 'tool' ? String(item.content ?? '') : compactMessageContent(item.content, maxChars),
    ...(keepTools && role === 'assistant' && Array.isArray(item.tool_calls)
      ? { tool_calls: item.tool_calls.map(({ routeGrant, ...call }) => call) }
      : {}),
    ...(keepTools && role === 'tool' && item.tool_call_id != null
      ? { tool_call_id: item.tool_call_id }
      : {}),
    ...(keepTools && role === 'tool' && typeof item.tool_name === 'string'
      ? { tool_name: item.tool_name }
      : {}),
  };
}

/**
 * Select minimal relevant conversation history within budget.
 *
 * @param {object} input
 * @param {string} input.query
 * @param {Array} input.history
 * @param {string} [input.intent='GENERAL_QA']
 * @param {object} [input.budget] - output of TokenBudgetManager.calculateTokenBudget
 * @param {boolean} [input.hasTools=false]
 * @param {boolean} [input.hasDocuments=false]
 * @param {string|null} [input.userId=null]
 * @param {string|null} [input.conversationId=null]
 * @param {boolean} [input.useSummarizer=true]
 * @returns {{
 *   selectedHistory: Array,
 *   summaryMessage: {role:string, content:string}|null,
 *   stats: {
 *     originalCount: number,
 *     selectedCount: number,
 *     summarizedCount: number,
 *     originalTokens: number,
 *     selectedTokens: number,
 *     summaryTokens: number,
 *   }
 * }}
 */
export function selectRelevantContext({
  query = '',
  history = [],
  intent = I.GENERAL_QA,
  budget = {},
  hasTools = false,
  hasDocuments = false,
  userId = null,
  conversationId = null,
  useSummarizer = isFeatureEnabled('conversationSummarizer'),
} = {}) {
  const raw = Array.isArray(history) ? history : [];
  const originalTokens = raw.reduce(
    (sum, item) => sum + estimateTokens(String(item?.content ?? '')),
    0,
  );

  if (!raw.length) {
    return {
      selectedHistory: [],
      summaryMessage: null,
      stats: {
        originalCount: 0,
        selectedCount: 0,
        summarizedCount: 0,
        originalTokens: 0,
        selectedTokens: 0,
        summaryTokens: 0,
      },
    };
  }

  // Filter empty / malformed entries; strip trailing duplicate of the current user message
  const cleaned = raw.filter((item) => {
    if (!item || !item.role) return false;
    if (!hasTools && item.role === 'tool') return false;
    if (item.role === 'assistant' && !String(item.content ?? '').trim() && !item.tool_calls?.length)
      return false;
    return true;
  });
  const trimmedQuery = String(query || '').trim();
  const tail = cleaned.at(-1);
  if (tail?.role === 'user' && String(tail.content ?? '').trim() === trimmedQuery) {
    cleaned.pop();
  }

  if (!cleaned.length) {
    return {
      selectedHistory: [],
      summaryMessage: null,
      stats: {
        originalCount: raw.length,
        selectedCount: 0,
        summarizedCount: 0,
        originalTokens,
        selectedTokens: 0,
        summaryTokens: 0,
      },
    };
  }

  const historyBudget = Math.max(160, Number(budget.conversationHistoryBudget) || 800);
  const maxRecent = Math.max(2, Number(budget.maxRecentMessages) || 6);
  const maxCharsPerMsg = hasDocuments ? 900 : 1200;

  // Special case 1: Active tool-execution loop — keep the active tool turn chain intact!
  const hasActiveToolLoop = hasTools && cleaned.some((m) => m.role === 'tool' || m.tool_calls?.length);
  if (hasActiveToolLoop) {
    // Keep from the last user turn that initiated the tool sequence onward, plus up to 2 prior turns
    let startIdx = cleaned.length - 1;
    while (startIdx > 0 && cleaned[startIdx].role !== 'user') startIdx--;
    const anchor = Math.max(0, startIdx - 2);
    const slice = cleaned
      .slice(anchor)
      .map((m) => normalizeMessage(m, { maxChars: maxCharsPerMsg, keepTools: true }));
    const selectedTokens = slice.reduce((s, m) => s + estimateTokens(m.content), 0);
    return {
      selectedHistory: slice,
      summaryMessage: null,
      stats: {
        originalCount: raw.length,
        selectedCount: slice.length,
        summarizedCount: 0,
        originalTokens,
        selectedTokens,
        summaryTokens: 0,
      },
    };
  }

  // Special case 2: Direct memory/profile query ("What is my name?") with no follow-up reference
  const isFollowUp = FOLLOW_UP_RE.test(trimmedQuery);
  if (intent === I.MEMORY_QA && !isFollowUp) {
    // Only keep up to 2 most recent non-filler messages if they overlap query keywords; otherwise 0!
    const qWords = extractKeywords(trimmedQuery);
    const matchingRecent = cleaned
      .slice(-4)
      .filter((m) => {
        if (FILLER_MSG_RE.test(String(m.content || '').trim())) return false;
        const lower = String(m.content || '').toLowerCase();
        return qWords.some((w) => lower.includes(w));
      })
      .slice(-2)
      .map((m) => normalizeMessage(m, { maxChars: 400 }));
    const selectedTokens = matchingRecent.reduce((s, m) => s + estimateTokens(m.content), 0);
    return {
      selectedHistory: matchingRecent,
      summaryMessage: null,
      stats: {
        originalCount: raw.length,
        selectedCount: matchingRecent.length,
        summarizedCount: 0,
        originalTokens,
        selectedTokens,
        summaryTokens: 0,
      },
    };
  }

  // Standard path: split into older messages + recent window
  const recentStart = Math.max(0, cleaned.length - maxRecent);
  const older = cleaned.slice(0, recentStart);
  const recentRaw = cleaned.slice(recentStart);

  // Drop pure small-talk filler from the recent window when history is long and it's not the very last turn
  const recentFiltered =
    cleaned.length > 4
      ? recentRaw.filter((m, idx) => idx >= recentRaw.length - 2 || !FILLER_MSG_RE.test(String(m.content || '').trim()))
      : recentRaw;

  const recentNormalized = recentFiltered.map((m) =>
    normalizeMessage(m, { maxChars: maxCharsPerMsg }),
  );

  // Summarize older messages when history exceeds the recent window
  let summaryMessage = null;
  let summaryTokens = 0;
  let summarizedCount = 0;
  let relevantOlder = [];

  if (older.length > 0) {
    const qWords = extractKeywords(trimmedQuery);

    // 1. Rolling structured summary of older turns
    if (useSummarizer) {
      const summaryBudget = Math.min(280, Math.floor(historyBudget * 0.35));
      const summary = getOrUpdateConversationSummary({
        userId,
        conversationId,
        olderMessages: older,
        maxTokens: summaryBudget,
      });
      if (summary.text) {
        summaryMessage = { role: 'user', content: summary.text };
        summaryTokens = summary.tokens;
        summarizedCount = summary.coveredCount;
      }
    }

    // 2. Also rescue up to 2 high-relevance older messages if query mentions specific entities/terms from earlier turns
    if (qWords.length > 0) {
      const scored = [];
      for (let i = 0; i < older.length; i++) {
        const text = String(older[i].content || '').toLowerCase();
        if (FILLER_MSG_RE.test(text.trim())) continue;
        let hits = 0;
        for (const w of qWords) if (text.includes(w)) hits++;
        if (hits >= Math.min(2, qWords.length)) {
          scored.push({ index: i, hits, msg: older[i] });
        }
      }
      scored.sort((a, b) => b.hits - a.hits || b.index - a.index);
      const topIndices = scored
        .slice(0, 2)
        .map((s) => s.index)
        .sort((a, b) => a - b);
      // Skip older message if its key terms are already present in the summary text
      const summaryLower = (summaryMessage?.content || '').toLowerCase();
      for (const idx of topIndices) {
        const m = older[idx];
        const mLower = String(m.content || '').toLowerCase();
        const uncovered = qWords.filter((w) => mLower.includes(w) && !summaryLower.includes(w));
        if (!summaryMessage || uncovered.length > 0) {
          relevantOlder.push(normalizeMessage(m, { maxChars: 500 }));
        }
      }
    }
  }

  // Enforce total conversationHistoryBudget strictly (keeping newest recent messages first)
  let remaining = Math.max(120, historyBudget - summaryTokens);
  const keptRecent = [];
  for (let i = recentNormalized.length - 1; i >= 0; i--) {
    const msg = recentNormalized[i];
    const cost = estimateTokens(msg.content);
    if (cost <= remaining || keptRecent.length < 2) {
      keptRecent.unshift(msg);
      remaining = Math.max(0, remaining - cost);
    } else {
      break;
    }
  }

  const keptRelevantOlder = [];
  for (const msg of relevantOlder) {
    const cost = estimateTokens(msg.content);
    if (cost <= remaining) {
      keptRelevantOlder.push(msg);
      remaining -= cost;
    }
  }

  const selectedHistory = [...keptRelevantOlder, ...keptRecent];
  const selectedTokens =
    summaryTokens + selectedHistory.reduce((s, m) => s + estimateTokens(m.content), 0);

  return {
    selectedHistory,
    summaryMessage,
    stats: {
      originalCount: raw.length,
      selectedCount: selectedHistory.length,
      summarizedCount,
      originalTokens,
      selectedTokens,
      summaryTokens,
    },
  };
}
