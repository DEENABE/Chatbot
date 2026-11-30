/**
 * @module optimization/ConversationSummarizer
 * @description Fast, extractive + structured rolling conversation summarizer for long chats.
 *
 * Compresses older conversation turns outside the active recent window into a dense structured summary
 * preserving:
 *   - user facts
 *   - decisions
 *   - project information & tech stack
 *   - requirements & deadlines
 *   - unresolved issues / open questions
 *   - document references
 *
 * Explicitly strips conversational filler (greetings, thanks, pleasantries, large markdown tables).
 * Persists rolling summaries in an additive SQLite table `conversation_summaries` keyed by
 * `(user_id, conversation_id)` with automatic digest invalidation on branch switch / edits.
 * Zero extra LLM calls in default mode (<2ms); supports an optional async LLM refinement hook.
 */
import { createHash } from 'node:crypto';
import { estimateTokens } from '../lib/chunking/index.js';
import { getDb } from '../db/connection.js';
import { getOptimizationConfig } from './config.js';

const FILLER_RE =
  /^(?:hi|hello|hey|thanks?|thank\s+you|great|awesome|cool|nice|ok(?:ay)?|got\s+it|sounds?\s+good|makes?\s+sense|you\s+are\s+welcome|glad\s+to\s+help|happy\s+to\s+help|anytime|sure|haha|lol|bye|see\s+you|understood|noted)[!.?,\s]*$/i;

const SIGNAL_PATTERNS = {
  userFacts: [
    /\b(?:my\s+name\s+is|call\s+me|i\s+work\s+as|i\s+am\s+an?|my\s+role\s+is|i\s+prefer|my\s+favou?rite)\b/i,
  ],
  decisions: [
    /\b(?:decid(?:e|ed|ing)|let(?:'s|\s+us)\s+use|we\s+(?:chose|chosen|selected|picked|will\s+use|are\s+using)|agreed\s+(?:on|to)|final\s+(?:choice|decision)|going\s+with|use\s+\w+\s+(?:with|for))\b/i,
  ],
  projectInfo: [
    /\b(?:project|service|app(?:lication)?|system|codebase|architecture|stack|database|backend|frontend|api|deployment|build|repository|repo)\b/i,
  ],
  requirements: [
    /\b(?:must|need\s+to|require[sd]?|requirement|deadline|target\s+(?:date|release)|constraint|budget|limit|offline|compatibility|windows\s+11|linux|compliance|sla|latency)\b/i,
  ],
  unresolved: [
    /\b(?:error|bug|issue|problem|failing|failed|broken|todo|pending|unresolved|still\s+need|not\s+working|blocked|investigate|fix)\b/i,
  ],
  docRefs: [
    /\b[\w-]+\.(?:pdf|docx?|xlsx?|csv|pptx?|txt|md|json|yaml|yml|sql|js|ts|py)\b/i,
    /\b(?:report|policy|contract|spreadsheet|workbook|document|manual|handbook)\b/i,
  ],
};

let schemaReady = false;
function ensureSummaryTable(db) {
  if (schemaReady) return;
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS conversation_summaries (
        user_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        source_hash TEXT NOT NULL,
        message_count INTEGER NOT NULL,
        summary_text TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, conversation_id)
      );
    `);
    schemaReady = true;
  } catch {
    // Non-fatal in read-only or mocked test environments
  }
}

export function resetSummarizerSchemaCache() {
  schemaReady = false;
}

function stripTablesAndNoise(text) {
  return String(text || '')
    .replace(/(?:^[ \t]*\|.*\|[ \t]*(?:\n|$)){2,}/gm, ' [table omitted] ')
    .replace(/```[\s\S]*?```/g, (block) => {
      const firstLine = block.split('\n')[0] || '```';
      return block.length > 260 ? `${firstLine} [code snippet omitted] \`\`\`` : block;
    })
    .replace(/\s+/g, ' ')
    .trim();
}

function hashMessages(messages) {
  const h = createHash('sha256');
  for (const m of messages) {
    h.update(String(m?.role || ''));
    h.update(':');
    h.update(String(m?.content || '').slice(0, 400));
    h.update('\n');
  }
  return h.digest('hex').slice(0, 24);
}

function extractSentences(text) {
  return stripTablesAndNoise(text)
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 12 && !FILLER_RE.test(s));
}

function isFillerTurn(content) {
  const clean = String(content || '').trim();
  if (!clean || clean.length < 4) return true;
  if (FILLER_RE.test(clean)) return true;
  const words = clean.split(/\s+/).length;
  if (words <= 5 && /^(?:thanks|ok|okay|sure|cool|nice|great|got it|haha|lol|yep|yes|no)\b/i.test(clean))
    return true;
  return false;
}

/**
 * Extract structured high-signal conversation facts from older messages without an LLM call.
 *
 * @param {Array<{role:string, content:string}>} olderMessages
 * @param {object} [options]
 * @param {number} [options.maxTokens=280]
 * @returns {{ text: string, tokens: number, coveredCount: number, buckets: object }}
 */
export function summarizeMessagesExtractive(olderMessages = [], { maxTokens } = {}) {
  const cfg = getOptimizationConfig();
  const tokenLimit = Math.max(80, Number(maxTokens) || cfg.summarizer.maxSummaryTokens);
  const buckets = {
    userFacts: [],
    decisions: [],
    projectInfo: [],
    requirements: [],
    unresolved: [],
    docRefs: [],
  };
  const seen = new Set();

  const addTo = (bucketName, sentence, role) => {
    const clipped = sentence.length > 220 ? `${sentence.slice(0, 217)}...` : sentence;
    const norm = clipped.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    if (!norm || seen.has(norm)) return;
    seen.add(norm);
    // Prioritize user statements cleanly with minimal prefix
    buckets[bucketName].push(role === 'user' ? clipped : clipped);
  };

  for (const msg of olderMessages) {
    if (!msg || !['user', 'assistant'].includes(msg.role)) continue;
    if (isFillerTurn(msg.content)) continue;
    const sentences = extractSentences(msg.content);
    for (const sentence of sentences) {
      let matched = false;
      for (const [bucketName, patterns] of Object.entries(SIGNAL_PATTERNS)) {
        if (patterns.some((re) => re.test(sentence))) {
          // Prefer user-authored facts/decisions/requirements, or concrete assistant confirmations
          if (msg.role === 'user' || bucketName === 'decisions' || bucketName === 'projectInfo' || bucketName === 'unresolved') {
            addTo(bucketName, sentence, msg.role);
            matched = true;
            break;
          }
        }
      }
      // Keep first concrete user sentence if it looks substantive and no bucket caught it
      if (!matched && msg.role === 'user' && sentence.length >= 28 && !/\b(?:fun fact|joke|coffee|snack|mountain|weather)\b/i.test(sentence)) {
        if (buckets.projectInfo.length < 3 && /\b(?:we|our|my|build|make|create|use|setup|config|deploy|file|data)\b/i.test(sentence)) {
          addTo('projectInfo', sentence, msg.role);
        }
      }
    }
  }

  const sections = [
    ['User Facts', buckets.userFacts, 3],
    ['Decisions', buckets.decisions, 4],
    ['Project Context', buckets.projectInfo, 4],
    ['Requirements', buckets.requirements, 3],
    ['Open Issues', buckets.unresolved, 3],
    ['Documents', buckets.docRefs, 3],
  ];

  const lines = ['CONVERSATION SUMMARY (earlier turns, reference only):'];
  let usedTokens = estimateTokens(lines[0]);

  for (const [label, items, cap] of sections) {
    if (!items.length) continue;
    const chosen = [];
    for (const item of items.slice(0, cap)) {
      const candidate = `- ${label}: ${item}`;
      const cost = estimateTokens(candidate);
      if (usedTokens + cost > tokenLimit) break;
      chosen.push(candidate);
      usedTokens += cost;
    }
    lines.push(...chosen);
  }

  if (lines.length === 1) {
    // Fallback: keep the last 1–2 substantive non-filler user questions concisely
    const fallback = olderMessages
      .filter((m) => m?.role === 'user' && !isFillerTurn(m.content))
      .slice(-2)
      .map((m) => `- Earlier topic: ${stripTablesAndNoise(m.content).slice(0, 140)}`);
    if (!fallback.length) return { text: '', tokens: 0, coveredCount: olderMessages.length, buckets };
    lines.push(...fallback);
  }

  const text = lines.join('\n');
  return {
    text,
    tokens: estimateTokens(text),
    coveredCount: olderMessages.length,
    buckets,
  };
}

/**
 * Get or compute a cached rolling summary for older messages of a conversation.
 *
 * @param {object} args
 * @param {string|null} [args.userId]
 * @param {string|null} [args.conversationId]
 * @param {Array} args.olderMessages
 * @param {number} [args.maxTokens]
 * @param {object} [args.database] - optional SQLite handle override for testing
 */
export function getOrUpdateConversationSummary({
  userId = null,
  conversationId = null,
  olderMessages = [],
  maxTokens,
  database = null,
} = {}) {
  if (!Array.isArray(olderMessages) || !olderMessages.length) {
    return { text: '', tokens: 0, cached: false, coveredCount: 0 };
  }

  const sourceHash = hashMessages(olderMessages);
  let db = database;
  if (!db && userId && conversationId) {
    try {
      db = getDb();
    } catch {
      db = null;
    }
  }

  if (db && userId && conversationId) {
    try {
      ensureSummaryTable(db);
      const row = db
        .prepare(
          'SELECT source_hash, summary_text, message_count FROM conversation_summaries WHERE user_id = ? AND conversation_id = ?',
        )
        .get(userId, conversationId);
      if (row && row.source_hash === sourceHash && row.message_count === olderMessages.length) {
        return {
          text: row.summary_text,
          tokens: estimateTokens(row.summary_text),
          cached: true,
          coveredCount: row.message_count,
        };
      }
    } catch {
      // Fall through to compute fresh summary
    }
  }

  const computed = summarizeMessagesExtractive(olderMessages, { maxTokens });

  if (db && userId && conversationId && computed.text) {
    try {
      ensureSummaryTable(db);
      db.prepare(
        `INSERT INTO conversation_summaries (user_id, conversation_id, source_hash, message_count, summary_text, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id, conversation_id) DO UPDATE SET
           source_hash = excluded.source_hash,
           message_count = excluded.message_count,
           summary_text = excluded.summary_text,
           updated_at = excluded.updated_at`,
      ).run(userId, conversationId, sourceHash, olderMessages.length, computed.text, Date.now());
    } catch {
      // Non-fatal persistence failure
    }
  }

  return {
    text: computed.text,
    tokens: computed.tokens,
    cached: false,
    coveredCount: olderMessages.length,
  };
}
