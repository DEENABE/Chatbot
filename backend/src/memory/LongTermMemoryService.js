import { evaluateMemory, validateLongTerm } from './MemoryPolicy.js';
import { memoryError, text } from './validation.js';
export class LongTermMemoryService {
  constructor(repository) {
    this.r = repository;
  }
  /**
   * scope.correction: the user stated it explicitly ("remember that…", or an edit in the Memories
   * panel). Without it the fact was inferred from conversation, and a different value is kept as
   * an uncertain alternative instead of replacing the saved one (MEM-02).
   * scope.conversationId / scope.messageId: where it was said (MEM-01 provenance).
   */
  saveLongTermMemory(
    userId,
    input,
    { explicit = false, origin = 'user', correction = false, messageId = null, ...scope } = {},
  ) {
    this.r.user(userId);
    const candidate = validateLongTerm(input),
      existing = this.r.longRows(userId).find((r) => r.key === candidate.key),
      decision = evaluateMemory(candidate, existing, { explicit, origin });
    if (!['SAVE', 'UPDATE_EXISTING'].includes(decision)) return { decision, memory: null };
    const { memory, outcome } = this.r.putLong(userId, candidate, {
      ...scope,
      correction,
      messageId,
    });
    return { decision: outcome === 'conflict' ? 'CONFLICT' : decision, memory };
  }
  getLongTermMemories(userId) {
    return this.r.longRows(userId);
  }
  searchLongTermMemory(userId, query) {
    const q = text(query, 200).toLowerCase();
    return this.r.longRows(userId).filter((r) => `${r.key} ${r.value}`.toLowerCase().includes(q));
  }
  updateLongTermMemory(userId, id, input, scope = {}) {
    const old = this.r.longById(userId, id);
    if (input.key !== undefined && input.key !== old.key)
      throw memoryError('A saved memory key cannot be changed.');
    return this.saveLongTermMemory(
      userId,
      {
        key: old.key,
        value: input.value ?? old.value,
        category: input.category ?? old.category,
      },
      // An edit in the Memories panel is the user's own correction.
      { ...scope, explicit: true, origin: 'user', correction: true },
    );
  }
  /** MEM-02: keep the current value (useVersionId null) or switch to one alternative. */
  resolveConflict(userId, id, { useVersionId = null } = {}, scope = {}) {
    return {
      decision: 'RESOLVED',
      memory: this.r.resolveLong(userId, id, { useVersionId }, scope),
    };
  }
  deleteLongTermMemory(userId, id, scope) {
    this.r.deleteLong(userId, id, scope);
    return { decision: 'DELETE' };
  }
}
