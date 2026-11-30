/**
 * ContextMemoryService: conversation context, generic task state and cross-chat context memory.
 *
 * Isolation: every query is scoped by user_id; writes first check that the conversation belongs to that user
 * (the composite foreign key to chats(id, userId) enforces the same thing at the database level). Reads for
 * another user's conversation simply return nothing. Multi-row changes run in one transaction.
 */
import { createHash, randomUUID } from 'node:crypto';
import { migrateContext } from './migrations.js';
import { validate } from '../nlu/schema.js';

export const TASK_STATUSES = Object.freeze([
  'active',
  'awaiting_input',
  'paused',
  'completed',
  'cancelled',
]);
// A completed task (its result was delivered) is still what "make it a bar chart" refers to; only cancelled is gone.
const REFERABLE = ['active', 'awaiting_input', 'paused', 'completed'];
const MAX_TURNS = 60;
const MAX_HISTORY = 20;
const MAX_SUPPRESSED = 20;
const MAX_ENTITIES = 30;

const TASK_STATE_SCHEMA = {
  type: 'object',
  required: ['slots'],
  properties: {
    slots: { type: 'object' },
    pendingAction: { type: ['string', 'null'] },
    steps: {
      type: 'array',
      maxItems: 20,
      items: { type: 'object', required: ['capability', 'status'] },
    },
    lastOutput: { type: ['object', 'null'] },
    dependsOn: { type: 'array', items: { type: 'string' } },
    history: { type: 'array', maxItems: MAX_HISTORY },
    originRequest: { type: ['string', 'null'], maxLength: 2000 },
    topicKeywords: { type: 'array', items: { type: 'string' } },
  },
};

const ID = /^[a-zA-Z0-9:._-]{1,100}$/;
const json = (text, fallback) => {
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' ? value : fallback;
  } catch {
    return fallback;
  }
};
const hash = (text) => createHash('sha256').update(String(text)).digest('hex').slice(0, 24);
export const turnHash = (content) =>
  hash(
    String(content || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 400),
  );

/** Keep a value small and plain before it is stored. */
function compact(value, depth = 0) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value.slice(0, 1200);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (depth > 4) return null;
  if (Array.isArray(value)) return value.slice(0, 40).map((item) => compact(item, depth + 1));
  if (typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .slice(0, 40)
        .map(([key, item]) => [key, compact(item, depth + 1)]),
    );
  return null;
}

const ftsQuery = (text) => {
  const words = (
    String(text || '')
      .toLowerCase()
      .match(/[\p{L}\p{N}]{2,}/gu) || []
  ).slice(0, 16);
  return words.length ? words.map((w) => `"${w.replace(/"/g, '')}"`).join(' OR ') : null;
};

export class ContextStore {
  constructor(db, { now = Date.now, maxTasks = 8, maxMemories = 400 } = {}) {
    this.db = db;
    this.now = now;
    this.maxTasks = maxTasks;
    this.maxMemories = maxMemories;
    migrateContext(db);
  }

  /** True when this user owns this conversation (never throws). */
  owns(userId, conversationId) {
    if (!ID.test(String(userId || '')) || !ID.test(String(conversationId || ''))) return false;
    try {
      return !!this.db
        .prepare('SELECT 1 FROM chats WHERE id = ? AND userId = ?')
        .get(conversationId, userId);
    } catch {
      return false;
    }
  }

  // ------------------------------------------------------------------------------------ conversation context

  emptyContext(conversationId = null) {
    return {
      conversationId,
      activeTaskId: null,
      activeTopic: null,
      topicKeywords: [],
      suppressedTopics: [],
      entities: [],
      referencedDocuments: [],
      pendingClarification: null,
      turns: [],
      lastIntent: null,
      revision: 0,
      updatedAt: null,
    };
  }

  getContext(userId, conversationId) {
    const row = ID.test(String(conversationId || ''))
      ? this.db
          .prepare('SELECT * FROM conversation_context WHERE user_id = ? AND conversation_id = ?')
          .get(userId, conversationId)
      : null;
    if (!row) return this.emptyContext(conversationId);
    return {
      ...this.emptyContext(conversationId),
      ...json(row.context_json, {}),
      activeTaskId: row.active_task_id,
      activeTopic: row.active_topic,
      revision: row.revision,
      updatedAt: row.updated_at,
    };
  }

  saveContext(userId, conversationId, context) {
    if (!this.owns(userId, conversationId)) return null;
    const now = this.now();
    const body = {
      topicKeywords: (context.topicKeywords || []).slice(0, 24),
      suppressedTopics: (context.suppressedTopics || []).slice(-MAX_SUPPRESSED),
      entities: (context.entities || []).slice(-MAX_ENTITIES),
      referencedDocuments: [...new Set(context.referencedDocuments || [])].slice(-20),
      pendingClarification: context.pendingClarification || null,
      turns: (context.turns || []).slice(-MAX_TURNS),
      lastIntent: context.lastIntent || null,
    };
    this.db
      .prepare(
        `INSERT INTO conversation_context(user_id, conversation_id, active_task_id, active_topic, context_json, revision, created_at, updated_at)
         VALUES(?, ?, ?, ?, ?, 1, ?, ?)
         ON CONFLICT(user_id, conversation_id) DO UPDATE SET
           active_task_id = excluded.active_task_id, active_topic = excluded.active_topic,
           context_json = excluded.context_json, revision = conversation_context.revision + 1,
           updated_at = excluded.updated_at`,
      )
      .run(
        userId,
        conversationId,
        context.activeTaskId || null,
        context.activeTopic ? String(context.activeTopic).slice(0, 300) : null,
        JSON.stringify(compact(body)),
        now,
        now,
      );
    return this.getContext(userId, conversationId);
  }

  // ------------------------------------------------------------------------------------------------- tasks

  taskView(row) {
    if (!row) return null;
    const state = json(row.task_state_json, { slots: {} });
    return {
      id: row.id,
      conversationId: row.conversation_id,
      type: row.task_type,
      title: row.title,
      status: row.status,
      revision: row.revision,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      slots: state.slots || {},
      pendingAction: state.pendingAction ?? null,
      steps: state.steps || [],
      lastOutput: state.lastOutput || null,
      dependsOn: state.dependsOn || [],
      history: state.history || [],
      originRequest: state.originRequest || null,
      topicKeywords: state.topicKeywords || [],
    };
  }

  getTask(userId, taskId) {
    if (!ID.test(String(taskId || ''))) return null;
    return this.taskView(
      this.db
        .prepare('SELECT * FROM conversation_tasks WHERE id = ? AND user_id = ?')
        .get(taskId, userId),
    );
  }

  listTasks(userId, conversationId, { statuses = REFERABLE, limit = 10 } = {}) {
    if (!ID.test(String(conversationId || ''))) return [];
    const marks = statuses.map(() => '?').join(',');
    return this.db
      .prepare(
        `SELECT * FROM conversation_tasks WHERE user_id = ? AND conversation_id = ? AND status IN (${marks})
         ORDER BY updated_at DESC, rowid DESC LIMIT ?`,
      )
      .all(userId, conversationId, ...statuses, limit)
      .map((row) => this.taskView(row));
  }

  writeTask(userId, conversationId, task) {
    const state = {
      slots: compact(task.slots || {}),
      pendingAction: task.pendingAction ?? null,
      steps: (task.steps || []).slice(0, 20),
      lastOutput: compact(task.lastOutput || null),
      dependsOn: (task.dependsOn || []).filter((id) => ID.test(id)).slice(0, 10),
      history: (task.history || []).slice(-MAX_HISTORY),
      originRequest: task.originRequest ? String(task.originRequest).slice(0, 2000) : null,
      topicKeywords: (task.topicKeywords || []).slice(0, 24),
    };
    const check = validate(state, TASK_STATE_SCHEMA);
    if (!check.valid)
      throw Object.assign(new Error(`Invalid task state: ${check.errors.join('; ')}`), {
        code: 'CONTEXT_TASK_INVALID',
      });
    return JSON.stringify(state);
  }

  createTask(
    userId,
    conversationId,
    {
      type,
      title,
      slots = {},
      pendingAction = null,
      steps = [],
      dependsOn = [],
      originRequest = null,
      topicKeywords = [],
      status = 'active',
    },
  ) {
    if (!this.owns(userId, conversationId)) return null;
    if (!TASK_STATUSES.includes(status)) throw new Error(`Invalid task status ${status}`);
    const id = randomUUID();
    const now = this.now();
    const body = this.writeTask(userId, conversationId, {
      slots,
      pendingAction,
      steps,
      dependsOn,
      originRequest,
      topicKeywords,
      history: [{ at: now, operation: 'CREATE_TASK', changes: Object.keys(slots) }],
    });
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO conversation_tasks(id, user_id, conversation_id, task_type, title, status, task_state_json, revision, created_at, updated_at)
           VALUES(?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        )
        .run(
          id,
          userId,
          conversationId,
          String(type).slice(0, 60),
          title ? String(title).slice(0, 200) : null,
          status,
          body,
          now,
          now,
        );
      // Bounded: the oldest finished tasks go first, then the oldest open ones beyond the limit.
      const rows = this.db
        .prepare(
          `SELECT id FROM conversation_tasks WHERE user_id = ? AND conversation_id = ?
           ORDER BY CASE WHEN status IN ('active','awaiting_input','paused') THEN 1 ELSE 0 END DESC, updated_at DESC, rowid DESC`,
        )
        .all(userId, conversationId);
      for (const row of rows.slice(this.maxTasks * 2))
        this.db
          .prepare('DELETE FROM conversation_tasks WHERE id = ? AND user_id = ?')
          .run(row.id, userId);
    })();
    return this.getTask(userId, id);
  }

  /**
   * Update a task. Only the slots named in `slots` change; every other slot is preserved. Each change is recorded
   * in the task history with the old and new value.
   */
  updateTask(
    userId,
    taskId,
    {
      slots = null,
      removeSlots = [],
      status,
      title,
      pendingAction,
      steps,
      lastOutput,
      dependsOn,
      topicKeywords,
      operation = 'UPDATE',
      message = null,
    } = {},
  ) {
    return this.db.transaction(() => {
      const task = this.getTask(userId, taskId);
      if (!task) return null;
      const nextSlots = { ...task.slots };
      const changes = {};
      for (const [name, value] of Object.entries(slots || {})) {
        if (value === undefined) continue;
        if (JSON.stringify(nextSlots[name]) !== JSON.stringify(value)) {
          changes[name] = [nextSlots[name] ?? null, value];
          nextSlots[name] = value;
        }
      }
      for (const name of removeSlots)
        if (name in nextSlots) {
          changes[name] = [nextSlots[name], null];
          delete nextSlots[name];
        }
      const now = this.now();
      const history = [...task.history];
      if (Object.keys(changes).length || operation !== 'UPDATE')
        history.push({
          at: now,
          operation,
          changes: compact(changes),
          message: message ? String(message).slice(0, 200) : null,
        });
      if (status && !TASK_STATUSES.includes(status))
        throw new Error(`Invalid task status ${status}`);
      const body = this.writeTask(userId, task.conversationId, {
        ...task,
        slots: nextSlots,
        pendingAction: pendingAction === undefined ? task.pendingAction : pendingAction,
        steps: steps || task.steps,
        lastOutput: lastOutput === undefined ? task.lastOutput : lastOutput,
        dependsOn: dependsOn || task.dependsOn,
        topicKeywords: topicKeywords || task.topicKeywords,
        history,
      });
      this.db
        .prepare(
          `UPDATE conversation_tasks SET task_state_json = ?, status = ?, title = ?, revision = revision + 1, updated_at = ?
           WHERE id = ? AND user_id = ?`,
        )
        .run(
          body,
          status || task.status,
          title === undefined ? task.title : title,
          now,
          taskId,
          userId,
        );
      return { task: this.getTask(userId, taskId), changes };
    })();
  }

  setTaskStatus(userId, taskId, status, { operation = 'STATUS' } = {}) {
    return this.updateTask(userId, taskId, { status, operation })?.task || null;
  }

  // ---------------------------------------------------------------------------------------- context memory

  /**
   * Remember something worth recalling in another chat. Identical content for the same user is stored once
   * (its confidence and last use are refreshed); the oldest, least-used entries beyond the limit are dropped.
   */
  addMemory(
    userId,
    {
      conversationId,
      type,
      title,
      content,
      keywords = [],
      metadata = {},
      confidence = 0.6,
      source = 'assistant_output',
      sourceMessageId = null,
      taskId = null,
    },
  ) {
    if (!this.owns(userId, conversationId)) return null;
    const text = String(content || '').trim();
    if (!text || !title) return null;
    const contentHash = hash(`${type}|${String(title).toLowerCase()}|${text.toLowerCase()}`);
    const now = this.now();
    const id = randomUUID();
    return this.db.transaction(() => {
      // One result memory per task: a follow-up replaces the task's earlier result instead of piling up versions.
      const sameTask =
        taskId && ID.test(taskId)
          ? this.db
              .prepare(
                'SELECT id FROM context_memories WHERE user_id = ? AND task_id = ? AND memory_type = ?',
              )
              .get(userId, taskId, type)
          : null;
      if (sameTask) {
        this.db
          .prepare(
            'DELETE FROM context_memories WHERE user_id = ? AND content_hash = ? AND id != ?',
          )
          .run(userId, contentHash, sameTask.id);
        this.db
          .prepare(
            `UPDATE context_memories SET title = ?, content = ?, keywords = ?, metadata_json = ?, confidence = ?, content_hash = ?,
               source_message_id = COALESCE(?, source_message_id), last_used_at = ? WHERE id = ? AND user_id = ?`,
          )
          .run(
            String(title).slice(0, 200),
            text.slice(0, 4000),
            [...new Set(keywords)].join(' ').slice(0, 500),
            JSON.stringify(compact(metadata)),
            Math.max(0, Math.min(1, confidence)),
            contentHash,
            sourceMessageId && ID.test(sourceMessageId) ? sourceMessageId : null,
            now,
            sameTask.id,
            userId,
          );
        return sameTask.id;
      }
      const existing = this.db
        .prepare(
          'SELECT id, confidence FROM context_memories WHERE user_id = ? AND content_hash = ?',
        )
        .get(userId, contentHash);
      if (existing) {
        this.db
          .prepare(
            'UPDATE context_memories SET last_used_at = ?, confidence = MAX(confidence, ?) WHERE id = ? AND user_id = ?',
          )
          .run(now, confidence, existing.id, userId);
        return existing.id;
      }
      this.db
        .prepare(
          `INSERT INTO context_memories(id, user_id, conversation_id, memory_type, title, content, keywords, metadata_json, confidence, source, source_message_id, task_id, content_hash, created_at, last_used_at)
           VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          userId,
          conversationId,
          type,
          String(title).slice(0, 200),
          text.slice(0, 4000),
          [...new Set(keywords)].join(' ').slice(0, 500),
          JSON.stringify(compact(metadata)),
          Math.max(0, Math.min(1, confidence)),
          source,
          sourceMessageId && ID.test(sourceMessageId) ? sourceMessageId : null,
          taskId && ID.test(taskId) ? taskId : null,
          contentHash,
          now,
          now,
        );
      const count = this.db
        .prepare('SELECT COUNT(*) AS n FROM context_memories WHERE user_id = ?')
        .get(userId).n;
      if (count > this.maxMemories)
        this.db
          .prepare(
            `DELETE FROM context_memories WHERE id IN (
               SELECT id FROM context_memories WHERE user_id = ? ORDER BY confidence * 0.3 + (last_used_at / 1e13) ASC LIMIT ?)`,
          )
          .run(userId, count - this.maxMemories);
      return id;
    })();
  }

  /**
   * Cross-chat retrieval: full-text relevance (FTS5 bm25) blended with recency and stored confidence, filtered by
   * owner (always), type, source conversation and age.
   */
  searchMemories(
    userId,
    query,
    {
      types = null,
      excludeConversationId = null,
      limit = 5,
      minConfidence = 0,
      sinceMs = null,
    } = {},
  ) {
    const match = ftsQuery(query);
    if (!match) return [];
    const now = this.now();
    let rows;
    try {
      rows = this.db
        .prepare(
          `SELECT m.*, bm25(context_memories_fts, 4.0, 1.0, 2.0) AS rank
           FROM context_memories_fts f JOIN context_memories m ON m.id = f.memory_id
           WHERE context_memories_fts MATCH ? AND f.user_id = ? AND m.user_id = ?
           ORDER BY rank LIMIT 60`,
        )
        .all(match, userId, userId);
    } catch {
      return [];
    }
    const scored = rows
      .filter((row) => !types || types.includes(row.memory_type))
      .filter((row) => !excludeConversationId || row.conversation_id !== excludeConversationId)
      .filter((row) => row.confidence >= minConfidence)
      .filter((row) => !sinceMs || row.created_at >= sinceMs)
      .map((row) => {
        const relevance = 1 / (1 + Math.exp(row.rank)); // bm25 is negative; smaller is better
        const ageDays = Math.max(0, (now - row.last_used_at) / 86_400_000);
        const recency = Math.exp(-ageDays / 30);
        return {
          id: row.id,
          conversationId: row.conversation_id,
          type: row.memory_type,
          title: row.title,
          content: row.content,
          metadata: json(row.metadata_json, {}),
          confidence: row.confidence,
          source: row.source,
          sourceMessageId: row.source_message_id,
          taskId: row.task_id,
          createdAt: row.created_at,
          score: 0.6 * relevance + 0.25 * recency + 0.15 * row.confidence,
        };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
    if (scored.length) {
      const touch = this.db.prepare(
        'UPDATE context_memories SET last_used_at = ? WHERE id = ? AND user_id = ?',
      );
      for (const item of scored) touch.run(now, item.id, userId);
    }
    return scored;
  }

  forgetMemories(userId, { conversationId = null, taskId = null, titleLike = null } = {}) {
    const where = ['user_id = ?'];
    const values = [userId];
    if (conversationId) {
      where.push('conversation_id = ?');
      values.push(conversationId);
    }
    if (taskId) {
      where.push('task_id = ?');
      values.push(taskId);
    }
    if (titleLike) {
      where.push('(lower(title) LIKE ? OR lower(keywords) LIKE ?)');
      values.push(`%${String(titleLike).toLowerCase()}%`, `%${String(titleLike).toLowerCase()}%`);
    }
    return this.db
      .prepare(`DELETE FROM context_memories WHERE ${where.join(' AND ')}`)
      .run(...values).changes;
  }

  stats(userId) {
    const one = (sql) => this.db.prepare(sql).get(userId)?.n ?? 0;
    return {
      conversations: one('SELECT COUNT(*) AS n FROM conversation_context WHERE user_id = ?'),
      openTasks: one(
        "SELECT COUNT(*) AS n FROM conversation_tasks WHERE user_id = ? AND status IN ('active','awaiting_input','paused')",
      ),
      memories: one('SELECT COUNT(*) AS n FROM context_memories WHERE user_id = ?'),
    };
  }
}
