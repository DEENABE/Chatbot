/**
 * @module optimization/MemoryRouter
 * @description Multi-layer memory router optimizing Chanakya AI's existing MemoryManager
 * and legacy `memories` table into 4 explicit logical layers:
 *
 *   1. USER_PROFILE_MEMORY  — user identity, role, language, core preferences
 *   2. SEMANTIC_MEMORY      — saved long-term facts, preferences, workflows
 *   3. PROJECT_MEMORY       — project facts (`category='project'`) + legacy project/pinned memories
 *   4. EPISODIC_MEMORY      — task checkpoints + non-duplicate short-term conversation observations
 *
 * Scoring combines 6 signals (zero LLM calls):
 *   - exact match (key/attribute & exact query phrase)
 *   - offline semantic similarity (token + character-trigram cosine similarity)
 *   - recency decay
 *   - importance
 *   - confidence (with MEM-02 conflict transparency preserved via withUncertainty)
 *   - project/intent scope alignment
 *
 * Eliminates:
 *   - duplicating USER_PROFILE_MEMORY in both system prompt and <memory_context>
 *   - duplicating recent conversation messages already sent in `history`
 *   - sending empty <memory_context><short_term>[]...</memory_context> XML shells
 */
import { createHash } from 'node:crypto';
import { estimateTokens } from '../lib/chunking/index.js';
import {
  formatUserProfile,
  isProfileMemory,
  withUncertainty,
} from '../memory/MemoryRetriever.js';
import { containsSecret } from '../memory/validation.js';
import { getMemories as getLegacyMemories } from '../services/memoryService.js';
import { CANONICAL_INTENTS as I } from './IntentTaxonomy.js';

export const MEMORY_LAYERS = Object.freeze({
  USER_PROFILE: 'USER_PROFILE_MEMORY',
  SEMANTIC: 'SEMANTIC_MEMORY',
  PROJECT: 'PROJECT_MEMORY',
  EPISODIC: 'EPISODIC_MEMORY',
});

const STOP = new Set(
  'the a an is are was were be been of in on to and or for with from at by as it this that these those my your our their what who when where which how why can could would should do does did have has had me tell know remember about'.split(
    ' ',
  ),
);

// Direct profile-key cues ("What is my name?" -> exact match boost on profile.name)
const PROFILE_EXACT_CUES = [
  { key: 'profile.name', re: /\b(?:my\s+name|who\s+am\s+i|call\s+me|peru|name)\b/i },
  { key: 'profile.role', re: /\b(?:my\s+(?:role|job|profession|designation|title)|what\s+do\s+i\s+do|work\s+as)\b/i },
  { key: 'preferred_language', re: /\b(?:my\s+(?:language|preferred\s+language)|reply\s+in)\b/i },
  { key: 'preferred_application', re: /\b(?:preferred\s+app|usually\s+use|default\s+app)\b/i },
];

const PROJECT_QUERY_RE =
  /\b(?:project|atlas|stack|database|architecture|backend|frontend|repo|codebase|service|deploy|deployment|deadline|windows\s+11|workspace|build|app)\b/i;

const SYSTEM_QUERY_RE =
  /\b(?:computer|system|windows|hardware|ram|cpu|gpu|vram|disk|model|installed\s+models|pc|laptop)\b/i;

function tokenize(text) {
  return (String(text || '').toLowerCase().match(/[\p{L}\p{N}_]{2,}/gu) || []).filter(
    (w) => !STOP.has(w),
  );
}

function trigramMap(text) {
  const norm = ` ${String(text || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
  const map = new Map();
  if (norm.length < 3) return map;
  for (let i = 0; i <= norm.length - 3; i++) {
    const tri = norm.slice(i, i + 3);
    map.set(tri, (map.get(tri) || 0) + 1);
  }
  return map;
}

/** Fast offline lexical + character-trigram semantic similarity in [0, 1]. */
export function offlineSemanticSimilarity(query, text) {
  const qTokens = new Set(tokenize(query));
  const tTokens = new Set(tokenize(text));
  let tokOverlap = 0;
  if (qTokens.size && tTokens.size) {
    let shared = 0;
    for (const w of qTokens) {
      if (tTokens.has(w)) {
        shared++;
      } else if (w.length >= 4) {
        const stem = w.slice(0, 4);
        for (const tw of tTokens) {
          if (tw.startsWith(stem)) {
            shared += 0.7;
            break;
          }
        }
      }
    }
    tokOverlap = Math.min(1, shared / Math.max(1, qTokens.size));
  }

  const a = trigramMap(query);
  const b = trigramMap(text);
  let triCos = 0;
  if (a.size && b.size) {
    let dot = 0;
    let na = 0;
    let nb = 0;
    for (const [k, v] of a) {
      na += v * v;
      if (b.has(k)) dot += v * b.get(k);
    }
    for (const v of b.values()) nb += v * v;
    triCos = na && nb ? dot / Math.sqrt(na * nb) : 0;
  }

  return Math.min(1, tokOverlap * 0.72 + triCos * 0.28);
}

function recencyScore(updatedAtMs, now = Date.now()) {
  if (!Number.isFinite(updatedAtMs) || updatedAtMs <= 0) return 0.5;
  const ageDays = Math.max(0, (now - updatedAtMs) / (24 * 3600_000));
  return Math.exp(-ageDays / 30); // half-life ~21 days
}

function normalizeRecord(item, layer) {
  const updatedAt =
    typeof item.updatedAt === 'number'
      ? item.updatedAt
      : item.createdAt
        ? Date.parse(item.createdAt) || Date.now()
        : Date.now();
  return {
    type: layer,
    key: String(item.key || item.id || 'memory'),
    value: item.status ? withUncertainty(item) : String(item.value ?? item.content ?? ''),
    confidence: typeof item.confidence === 'number' ? item.confidence : item.type === 'pinned' ? 0.95 : 0.85,
    importance: typeof item.importance === 'number' ? item.importance : item.userCorrection ? 1.0 : layer === MEMORY_LAYERS.PROJECT ? 0.85 : 0.7,
    source: item.source || (item.type ? `legacy_${item.type}` : 'conversation'),
    updatedAt,
    ...(item.sourceConversationId ? { sourceConversationId: item.sourceConversationId } : {}),
    ...(item.sourceMessageId ? { sourceMessageId: item.sourceMessageId } : {}),
    ...(item.status === 'uncertain' ? { status: 'uncertain' } : {}),
  };
}

function scoreRecord(record, { query, intent, hasWorkspace, now }) {
  const haystack = `${record.key} ${record.value}`;
  const sem = offlineSemanticSimilarity(query, haystack);
  const rec = recencyScore(record.updatedAt, now);
  const conf = Math.max(0, Math.min(1, record.confidence ?? 0.8));
  const imp = Math.max(0, Math.min(1, record.importance ?? 0.7));

  let exact = 0;
  for (const cue of PROFILE_EXACT_CUES) {
    if (record.key === cue.key && cue.re.test(query)) {
      exact = 1.0;
      break;
    }
  }
  const qNorm = String(query || '').toLowerCase().trim();
  if (!exact && qNorm.length >= 4 && record.value.toLowerCase().includes(qNorm)) {
    exact = 0.8;
  }

  let scopeBoost = 0;
  if (record.type === MEMORY_LAYERS.PROJECT) {
    if (
      intent === I.CODING ||
      intent === I.KNOWLEDGE_QA ||
      intent === I.MEMORY_QA ||
      hasWorkspace ||
      PROJECT_QUERY_RE.test(query)
    ) {
      scopeBoost = 0.2;
    }
  }
  if (record.type === MEMORY_LAYERS.USER_PROFILE && intent === I.MEMORY_QA) {
    scopeBoost = 0.25;
  }

  // Uncertain conflict records remain visible but slightly below verified exact facts
  const conflictAdj = record.status === 'uncertain' ? -0.05 : 0;

  const total =
    exact * 0.45 +
    sem * 0.35 +
    conf * 0.08 +
    imp * 0.06 +
    rec * 0.06 +
    scopeBoost +
    conflictAdj;

  return {
    record,
    score: Number(total.toFixed(4)),
    signals: { exact, semantic: Number(sem.toFixed(3)), recency: Number(rec.toFixed(3)), confidence: conf, importance: imp, scopeBoost },
  };
}

/**
 * Retrieve minimal, layered, deduplicated memory context for the current turn.
 *
 * @param {object} args
 * @param {object} args.memoryManager - existing backend/src/memory/MemoryManager instance
 * @param {string} args.userId
 * @param {string} [args.conversationId]
 * @param {string} args.query
 * @param {string} [args.intent='GENERAL_QA']
 * @param {object} [args.budget] - TokenBudgetManager output
 * @param {Array} [args.selectedHistory] - already-selected conversation history (used for dedup!)
 * @param {Array} [args.freshEvidence]
 * @param {string|null} [args.workspaceId]
 * @param {string|null} [args.requestId]
 * @param {boolean} [args.hasTools=false]
 */
export async function retrieveLayeredMemory({
  memoryManager,
  userId,
  conversationId = null,
  query = '',
  intent = I.GENERAL_QA,
  budget = {},
  selectedHistory = [],
  freshEvidence = [],
  workspaceId = null,
  requestId = null,
  hasTools = false,
} = {}) {
  const now = Date.now();
  const topK = Math.max(0, Number(budget.memoryTopK ?? 3));
  const budgetTokens = Math.max(0, Number(budget.memoryBudgetTokens ?? 300));

  // 1. Load existing user profile facts (always compact, used once in system prompt `ABOUT THE USER`)
  let profileFacts = [];
  let longRows = [];
  try {
    longRows = memoryManager.longTerm.getLongTermMemories(userId);
    profileFacts = memoryManager.retriever.profile(userId);
  } catch {
    // Graceful degradation if memory store fails
    return {
      userProfileText: '',
      memoryContextText: '',
      layers: { USER_PROFILE_MEMORY: [], SEMANTIC_MEMORY: [], PROJECT_MEMORY: [], EPISODIC_MEMORY: [] },
      memoryTokens: 0,
      memoryHash: 'empty',
      itemCount: 0,
    };
  }

  // Format USER_PROFILE_MEMORY (preserve `ABOUT THE USER` header for crossChatMemory contract)
  const userProfileText = formatUserProfile(profileFacts);

  if (topK === 0 || budgetTokens === 0) {
    const profileTokens = estimateTokens(userProfileText);
    return {
      userProfileText,
      memoryContextText: '',
      layers: {
        USER_PROFILE_MEMORY: profileFacts.map((f) => ({ type: 'user_profile', key: f.key, value: f.value })),
        SEMANTIC_MEMORY: [],
        PROJECT_MEMORY: [],
        EPISODIC_MEMORY: [],
      },
      memoryTokens: profileTokens,
      memoryHash: hashMemories(profileFacts, []),
      itemCount: profileFacts.length,
    };
  }

  const freshKeys = new Set((freshEvidence || []).map((e) => e.key).filter(Boolean));
  const historyContentSet = new Set(
    (selectedHistory || []).map((m) => String(m?.content || '').trim().toLowerCase()),
  );
  historyContentSet.add(String(query || '').trim().toLowerCase());

  // 2. Partition long-term memories into SEMANTIC_MEMORY and PROJECT_MEMORY (excluding already-injected profile keys!)
  const profileKeySet = new Set(profileFacts.map((f) => f.key));
  const semanticCandidates = [];
  const projectCandidates = [];

  for (const row of longRows) {
    if (containsSecret(row) || freshKeys.has(row.key)) continue;
    if (isProfileMemory(row) && profileKeySet.has(row.key)) continue; // Already in system prompt!
    if (row.category === 'project') {
      projectCandidates.push(normalizeRecord(row, MEMORY_LAYERS.PROJECT));
    } else {
      semanticCandidates.push(normalizeRecord(row, MEMORY_LAYERS.SEMANTIC));
    }
  }

  // Also include legacy `memories` table entries (project / pinned) — preserving existing /api/memory feature!
  try {
    const legacy = await getLegacyMemories(userId);
    for (const item of legacy) {
      if (!item?.content || containsSecret(item.content)) continue;
      if (item.type === 'project' || item.type === 'pinned') {
        projectCandidates.push(
          normalizeRecord(
            {
              key: `project.${item.type}.${String(item.id).slice(0, 8)}`,
              value: item.content,
              type: item.type,
              createdAt: item.createdAt,
            },
            MEMORY_LAYERS.PROJECT,
          ),
        );
      }
    }
  } catch {
    // Non-fatal if legacy memories unavailable
  }

  // 3. Episodic memory: task checkpoints (only when relevant or tools active) + non-duplicate short-term
  const episodicCandidates = [];
  if (conversationId && (hasTools || intent === I.WINDOWS_ACTION || intent === I.WINDOWS_REPAIR || intent === I.FILE_OPERATION)) {
    try {
      const tasks = memoryManager.task.listTaskMemory(userId, conversationId);
      for (const t of tasks.slice(0, 2)) {
        episodicCandidates.push(
          normalizeRecord(
            {
              key: `task.${t.taskId}`,
              value: `${t.goal || 'Task'} (phase: ${t.phase}${t.result?.summary ? `, result: ${t.result.summary.slice(0, 120)}` : ''})`,
              source: 'checkpoint_projection',
              confidence: 0.9,
              updatedAt: t.updatedAt || now,
            },
            MEMORY_LAYERS.EPISODIC,
          ),
        );
      }
    } catch {}
  }

  // 4. System memory ONLY when query asks about the computer/hardware/models or tools are active
  const systemItems = [];
  if (hasTools || SYSTEM_QUERY_RE.test(query) || intent === I.WINDOWS_REPAIR) {
    try {
      const sysRows = memoryManager.system.getSystemMemory();
      for (const r of sysRows) {
        if (freshKeys.has(r.key) || containsSecret(r)) continue;
        if (offlineSemanticSimilarity(query, `${r.key} ${r.value}`) >= 0.12 || SYSTEM_QUERY_RE.test(query)) {
          systemItems.push({
            type: 'system',
            key: r.key,
            value: String(r.value).slice(0, 200),
            confidence: 0.9,
            source: r.source,
          });
        }
      }
    } catch {}
  }

  // 5. Score & select top-K non-profile memory items within token budget
  const allCandidates = [...projectCandidates, ...semanticCandidates, ...episodicCandidates];
  const minScoreThreshold =
    intent === I.MEMORY_QA || intent === I.KNOWLEDGE_QA
      ? 0.22
      : PROJECT_QUERY_RE.test(query)
        ? 0.28
        : 0.34;

  const scored = allCandidates
    .map((rec) => scoreRecord(rec, { query, intent, hasWorkspace: Boolean(workspaceId), now }))
    .filter((entry) => {
      const valNorm = entry.record.value.trim().toLowerCase();
      if (historyContentSet.has(valNorm)) return false;
      return entry.score >= minScoreThreshold || entry.signals.exact > 0;
    })
    .sort((a, b) => b.score - a.score);

  const selectedExtra = [];
  let usedTokens = 0;
  const seenVals = new Set();

  for (const entry of scored) {
    if (selectedExtra.length >= topK) break;
    const valNorm = entry.record.value.trim().toLowerCase();
    if (seenVals.has(valNorm)) continue;
    const line = `- [${entry.record.type === MEMORY_LAYERS.PROJECT ? 'Project' : entry.record.type === MEMORY_LAYERS.EPISODIC ? 'Task' : 'Memory'}] ${entry.record.value}`;
    const cost = estimateTokens(line);
    if (usedTokens + cost > budgetTokens && selectedExtra.length > 0) continue;
    selectedExtra.push({ ...entry.record, score: entry.score, formatted: line });
    usedTokens += cost;
    seenVals.add(valNorm);
  }

  // Append up to 2 concise system memory lines if relevant and within budget
  const keptSystem = [];
  for (const sys of systemItems.slice(0, 2)) {
    const line = `- [System:${sys.key}] ${sys.value}`;
    const cost = estimateTokens(line);
    if (usedTokens + cost <= budgetTokens) {
      keptSystem.push({ ...sys, formatted: line });
      usedTokens += cost;
    }
  }

  // Build compact memory context message ONLY when non-profile items actually matched!
  const memoryLines = [...selectedExtra.map((i) => i.formatted), ...keptSystem.map((i) => i.formatted)];
  const memoryContextText = memoryLines.length
    ? `<memory_context>\n${memoryLines.join('\n')}\n</memory_context>`
    : '';

  try {
    memoryManager.repository.audit(userId, 'MEMORY_RETRIEVED', 'layered_context', {
      requestId,
      conversationId,
    });
  } catch {}

  const layers = {
    USER_PROFILE_MEMORY: profileFacts.map((f) => ({
      type: 'user_profile',
      key: f.key,
      value: f.value,
      confidence: 0.99,
      source: 'profile',
    })),
    SEMANTIC_MEMORY: selectedExtra.filter((i) => i.type === MEMORY_LAYERS.SEMANTIC),
    PROJECT_MEMORY: selectedExtra.filter((i) => i.type === MEMORY_LAYERS.PROJECT),
    EPISODIC_MEMORY: selectedExtra.filter((i) => i.type === MEMORY_LAYERS.EPISODIC),
  };

  const memoryTokens = estimateTokens(userProfileText) + estimateTokens(memoryContextText);

  return {
    userProfileText,
    memoryContextText,
    layers,
    memoryTokens,
    memoryHash: hashMemories(profileFacts, memoryLines),
    itemCount: profileFacts.length + memoryLines.length,
  };
}

function hashMemories(profileFacts, memoryLines) {
  if (!profileFacts.length && !memoryLines.length) return 'empty';
  const h = createHash('sha256');
  for (const f of profileFacts) h.update(`${f.key}=${f.value}\n`);
  for (const l of memoryLines) h.update(`${l}\n`);
  return h.digest('hex').slice(0, 16);
}
