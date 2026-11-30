/**
 * CHAT-01 / CHAT-03: conversations become trees of messages (LibreChat / Open WebUI pattern).
 *
 *   messages.parentId     the message this one answers or follows; NULL for the first message
 *   chats.currentLeafId   the last message of the path shown and sent to the model
 *   chats.archivedAt      set when the chat is archived (hidden from the default list)
 *   message_feedback      one thumbs up/down (+ optional comment) per user per message
 *   message_reactions     one emoji reaction per user per message
 *   ai_learning_rules     adaptive response preferences & corrections learned from user feedback
 *
 * Additive and idempotent. Existing chats are backfilled once into a single path in creation
 * order, so every old conversation reads exactly as before.
 */
export function migrateMessageTree(db) {
  // Empty set = the table does not exist (an older or partial schema): skip what needs it.
  const columns = (table) =>
    new Set(
      db
        .prepare(`PRAGMA table_info(${table})`)
        .all()
        .map((c) => c.name),
    );
  const messageColumns = columns('messages');
  const chatColumns = columns('chats');
  if (messageColumns.size && !messageColumns.has('parentId'))
    db.exec('ALTER TABLE messages ADD COLUMN parentId TEXT');
  if (messageColumns.size && !messageColumns.has('provenance'))
    db.exec('ALTER TABLE messages ADD COLUMN provenance TEXT');
  if (chatColumns.size && !chatColumns.has('currentLeafId'))
    db.exec('ALTER TABLE chats ADD COLUMN currentLeafId TEXT');
  if (chatColumns.size && !chatColumns.has('archivedAt'))
    db.exec('ALTER TABLE chats ADD COLUMN archivedAt TEXT');
  // The tree needs a chat schema: messages that belong to chats.
  if (!messageColumns.has('chatId') || !chatColumns.size) return;
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_messages_parent ON messages(chatId, parentId);
    CREATE TABLE IF NOT EXISTS message_feedback (
      messageId TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      userId TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      rating TEXT NOT NULL CHECK (rating IN ('up', 'down')),
      comment TEXT,
      updatedAt TEXT NOT NULL,
      PRIMARY KEY (messageId, userId)
    );
    CREATE TABLE IF NOT EXISTS message_reactions (
      messageId TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      userId TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      emoji TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      PRIMARY KEY (messageId, userId)
    );
    CREATE TABLE IF NOT EXISTS ai_learning_rules (
      id TEXT PRIMARY KEY,
      userId TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      messageId TEXT REFERENCES messages(id) ON DELETE SET NULL,
      rating TEXT NOT NULL CHECK (rating IN ('up', 'down')),
      category TEXT NOT NULL,
      ruleText TEXT NOT NULL,
      questionSample TEXT,
      topicKeywords TEXT,
      weight REAL NOT NULL DEFAULT 1.0,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ai_learning_user ON ai_learning_rules(userId, updatedAt DESC);
  `);
  backfillLinearChats(db);
}

/** Chats that have messages but no current leaf yet: chain their messages in creation order. */
export function backfillLinearChats(db) {
  const chats = db
    .prepare(
      `SELECT c.id FROM chats c
        WHERE c.currentLeafId IS NULL AND EXISTS (SELECT 1 FROM messages m WHERE m.chatId = c.id)`,
    )
    .all();
  if (!chats.length) return 0;
  const messagesOf = db.prepare(
    'SELECT id, parentId FROM messages WHERE chatId = ? ORDER BY createdAt ASC, rowid ASC',
  );
  const setParent = db.prepare('UPDATE messages SET parentId = ? WHERE id = ?');
  const setLeaf = db.prepare('UPDATE chats SET currentLeafId = ? WHERE id = ?');
  db.transaction(() => {
    for (const chat of chats) {
      const messages = messagesOf.all(chat.id);
      messages.forEach((message, index) => {
        if (index > 0 && message.parentId == null)
          setParent.run(messages[index - 1].id, message.id);
      });
      setLeaf.run(messages.at(-1).id, chat.id);
    }
  })();
  return chats.length;
}
