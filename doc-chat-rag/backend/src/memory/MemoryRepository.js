import { randomUUID } from 'node:crypto';
import { identifier, memoryError } from './validation.js';
export class MemoryRepository {
  constructor(db, { now = Date.now } = {}) {
    this.db = db;
    this.now = now;
  }
  user(userId) {
    identifier(userId);
    if (!this.db.prepare('SELECT 1 FROM users WHERE id=?').get(userId))
      throw memoryError('Memory not found.', 404);
    return userId;
  }
  conversation(userId, id) {
    this.user(userId);
    identifier(id);
    if (!this.db.prepare('SELECT 1 FROM chats WHERE id=? AND userId=?').get(id, userId))
      throw memoryError('Conversation not found.', 404);
    return id;
  }
  audit(userId, event, type, scope = {}) {
    const id = (value) =>
      typeof value === 'string' && /^[a-zA-Z0-9:._-]{1,240}$/.test(value) ? value : null;
    this.db
      .prepare(
        'INSERT INTO memory_audit(user_id,event,memory_type,request_id,conversation_id,task_id,created_at) VALUES(?,?,?,?,?,?,?)',
      )
      .run(
        userId,
        event,
        type,
        id(scope.requestId),
        id(scope.conversationId),
        id(scope.taskId),
        this.now(),
      );
    this.db
      .prepare(
        'DELETE FROM memory_audit WHERE user_id=? AND id NOT IN (SELECT id FROM memory_audit WHERE user_id=? ORDER BY id DESC LIMIT 1000)',
      )
      .run(userId, userId);
  }
  longRows(userId) {
    this.user(userId);
    const alternatives = this.openCandidates(userId);
    return this.db
      .prepare(
        'SELECT * FROM long_term_memories WHERE user_id=? ORDER BY updated_at DESC,id LIMIT 500',
      )
      .all(userId)
      .map((r) => this.longView(r, alternatives.get(r.id) || []));
  }
  /** Open conflicting values per memory id (MEM-02). */
  openCandidates(userId, memoryId = null) {
    const rows = this.db
      .prepare(
        `SELECT * FROM long_term_memory_versions WHERE user_id=? AND status='candidate'
          ${memoryId ? 'AND memory_id=?' : ''} ORDER BY created_at, id`,
      )
      .all(...(memoryId ? [userId, memoryId] : [userId]));
    const out = new Map();
    for (const v of rows) {
      if (!out.has(v.memory_id)) out.set(v.memory_id, []);
      out.get(v.memory_id).push({
        id: v.id,
        value: v.value,
        source: v.source,
        sourceConversationId: v.source_conversation_id,
        sourceMessageId: v.source_message_id,
        createdAt: v.created_at,
      });
    }
    return out;
  }
  longView(r, alternatives = []) {
    return {
      id: r.id,
      memoryType: 'long_term',
      // Blueprint memory types: preferences and facts are semantic memory, workflows procedural.
      layer:
        r.category === 'workflow'
          ? 'procedural'
          : r.category === 'project'
            ? 'project'
            : 'semantic',
      userId: r.user_id,
      key: r.key,
      value: r.value,
      category: r.category,
      source: r.source,
      confidence: r.confidence,
      status: r.status || 'active',
      userCorrection: r.user_correction === 1,
      sourceConversationId: r.source_conversation_id ?? null,
      sourceMessageId: r.source_message_id ?? null,
      alternatives,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }
  longById(userId, id) {
    this.user(userId);
    identifier(id);
    const r = this.db
      .prepare('SELECT * FROM long_term_memories WHERE user_id=? AND id=?')
      .get(userId, id);
    if (!r) throw memoryError('Memory not found.', 404);
    return this.longView(r, this.openCandidates(userId, id).get(id) || []);
  }
  version(memoryId, userId, value, category, status, source, conversationId, messageId, now) {
    this.db
      .prepare(
        `INSERT INTO long_term_memory_versions
          (id,memory_id,user_id,value,category,status,source,source_conversation_id,source_message_id,created_at,resolved_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        randomUUID(),
        memoryId,
        userId,
        value,
        category,
        status,
        source,
        conversationId ?? null,
        messageId ?? null,
        now,
        status === 'candidate' ? null : now,
      );
  }
  /**
   * Saves one long-term memory (MEM-01 / MEM-02).
   *  - correction: the user stated or edited it explicitly; it wins and the old value is kept
   *    as a superseded version.
   *  - otherwise (inferred from ordinary chat): a different value never overwrites. It is kept
   *    as a candidate and the memory becomes "uncertain", unless the current value is itself a
   *    user correction, which inferred statements do not override.
   * @returns {{memory: object, outcome: 'created'|'unchanged'|'updated'|'conflict'}}
   */
  putLong(
    userId,
    c,
    { correction = false, conversationId = null, messageId = null, ...scope } = {},
  ) {
    return this.db.transaction(() => {
      this.user(userId);
      const prior = this.db
        .prepare('SELECT * FROM long_term_memories WHERE user_id=? AND key=?')
        .get(userId, c.key);
      const now = this.now();
      const source = correction ? 'explicit_user' : 'conversation';
      if (!prior) {
        if (
          this.db
            .prepare('SELECT count(*) AS n FROM long_term_memories WHERE user_id=?')
            .get(userId).n >= 500
        )
          throw memoryError('Long-term memory limit reached.', 409);
        const id = randomUUID();
        this.db
          .prepare(
            `INSERT INTO long_term_memories
              (id,user_id,category,key,value,source,confidence,created_at,updated_at,status,
               source_conversation_id,source_message_id,user_correction)
             VALUES(?,?,?,?,?,?,?,?,?,'active',?,?,?)`,
          )
          .run(
            id,
            userId,
            c.category,
            c.key,
            c.value,
            source,
            correction ? 1 : 0.8,
            now,
            now,
            conversationId,
            messageId,
            correction ? 1 : 0,
          );
        this.audit(userId, 'MEMORY_CREATED', 'long_term', { ...scope, conversationId });
        return { memory: this.longById(userId, id), outcome: 'created' };
      }
      const same = prior.value.trim().toLowerCase() === c.value.trim().toLowerCase();
      if (same) {
        if (correction) {
          this.closeCandidates(prior.id, 'rejected', now);
          this.db
            .prepare(
              "UPDATE long_term_memories SET status='active',user_correction=1,source='explicit_user',confidence=1,updated_at=? WHERE id=?",
            )
            .run(now, prior.id);
        }
        return { memory: this.longById(userId, prior.id), outcome: 'unchanged' };
      }
      if (correction) {
        this.version(
          prior.id,
          userId,
          prior.value,
          prior.category,
          'superseded',
          prior.source,
          prior.source_conversation_id,
          prior.source_message_id,
          now,
        );
        this.closeCandidates(prior.id, 'rejected', now);
        this.db
          .prepare(
            `UPDATE long_term_memories SET value=?,category=?,source='explicit_user',confidence=1,
               status='active',user_correction=1,source_conversation_id=?,source_message_id=?,updated_at=?
             WHERE id=?`,
          )
          .run(c.value, c.category, conversationId, messageId, now, prior.id);
        this.audit(userId, 'MEMORY_UPDATED', 'long_term', { ...scope, conversationId });
        this.audit(userId, 'MEMORY_CONFLICT_RESOLVED', 'long_term', { ...scope, conversationId });
        return { memory: this.longById(userId, prior.id), outcome: 'updated' };
      }
      // Inferred and different: keep both, never merge silently.
      const already = this.db
        .prepare(
          "SELECT 1 FROM long_term_memory_versions WHERE memory_id=? AND status='candidate' AND lower(trim(value))=lower(trim(?))",
        )
        .get(prior.id, c.value);
      if (!already)
        this.version(
          prior.id,
          userId,
          c.value,
          c.category,
          'candidate',
          source,
          conversationId,
          messageId,
          now,
        );
      if (prior.user_correction !== 1)
        this.db
          .prepare("UPDATE long_term_memories SET status='uncertain',updated_at=? WHERE id=?")
          .run(now, prior.id);
      this.audit(userId, 'MEMORY_CONFLICT_DETECTED', 'long_term', { ...scope, conversationId });
      return { memory: this.longById(userId, prior.id), outcome: 'conflict' };
    })();
  }
  closeCandidates(memoryId, status, now) {
    this.db
      .prepare(
        "UPDATE long_term_memory_versions SET status=?,resolved_at=? WHERE memory_id=? AND status='candidate'",
      )
      .run(status, now, memoryId);
  }
  /** The user settles a conflict: keep the current value, or use one candidate (a correction). */
  resolveLong(userId, memoryId, { useVersionId = null } = {}, scope = {}) {
    return this.db.transaction(() => {
      const current = this.longById(userId, memoryId);
      const now = this.now();
      if (useVersionId) {
        identifier(useVersionId);
        const chosen = this.db
          .prepare(
            "SELECT * FROM long_term_memory_versions WHERE id=? AND memory_id=? AND user_id=? AND status='candidate'",
          )
          .get(useVersionId, memoryId, userId);
        if (!chosen) throw memoryError('That alternative is no longer open.', 404);
        this.version(
          memoryId,
          userId,
          current.value,
          current.category,
          'superseded',
          current.source,
          current.sourceConversationId,
          current.sourceMessageId,
          now,
        );
        this.db
          .prepare(
            "UPDATE long_term_memory_versions SET status='accepted',resolved_at=? WHERE id=?",
          )
          .run(now, chosen.id);
        this.db
          .prepare(
            `UPDATE long_term_memories SET value=?,source='explicit_user',confidence=1,
               source_conversation_id=?,source_message_id=?,updated_at=? WHERE id=?`,
          )
          .run(
            chosen.value,
            chosen.source_conversation_id,
            chosen.source_message_id,
            now,
            memoryId,
          );
      }
      this.closeCandidates(memoryId, 'rejected', now);
      this.db
        .prepare(
          "UPDATE long_term_memories SET status='active',user_correction=1,updated_at=? WHERE id=?",
        )
        .run(now, memoryId);
      this.audit(userId, 'MEMORY_CONFLICT_RESOLVED', 'long_term', scope);
      return this.longById(userId, memoryId);
    })();
  }
  deleteLong(userId, id, scope = {}) {
    this.longById(userId, id);
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM long_term_memories WHERE user_id=? AND id=?').run(userId, id);
      this.audit(userId, 'MEMORY_DELETED', 'long_term', scope);
    })();
  }
}
