import crypto from 'node:crypto';
import { db } from './db.js';
import { memoryManager } from '../memory/runtime.js';
import { claimAttachments } from './documentsStore.js';
import { getDocuments, deleteDocument } from './documentsStore.js';
import { ValidationError } from '../lib/validate.js';
import { isValidUuid } from '../lib/validateUuid.js';

function messageRecord(msg) {
  let attachments = [];
  try {
    attachments = JSON.parse(msg.attachments || '[]');
  } catch {}
  return { ...msg, attachments };
}

export async function getConversations(userId) {
  if (!userId) return [];

  const chats = db
    .prepare(
      `
    SELECT * FROM chats 
    WHERE userId = ? 
    ORDER BY isPinned DESC, updatedAt DESC
  `,
    )
    .all(userId);

  return chats.map((chat) => ({
    id: chat.id,
    userId: chat.userId,
    title: chat.title,
    folderId: chat.folderId,
    isPinned: Boolean(chat.isPinned),
    isBookmarked: Boolean(chat.isBookmarked),
    createdAt: chat.createdAt,
    updatedAt: chat.updatedAt,
    messages: getMessages(chat.id),
  }));
}

export function getMessages(chatId) {
  const messages = db
    .prepare('SELECT * FROM messages WHERE chatId = ? ORDER BY createdAt ASC')
    .all(chatId);
  return messages.map((msg) => ({
    id: msg.id,
    chatId: msg.chatId,
    role: msg.role,
    content: msg.content,
    sources: msg.sources,
    createdAt: msg.createdAt,
    attachments: messageRecord(msg).attachments,
  }));
}

/**
 * The latest question/answer pair of one of this user's conversations, and how that answer
 * used the chat's uploads. Older answers without a stored route count as document answers
 * when they cited sources.
 * @returns {{question:string, mode:'document'|'general'|'hybrid'}|null}
 */
export function previousTurn(userId, conversationId) {
  const rows = db
    .prepare(
      `SELECT m.role, m.content, m.sources, m.route FROM messages m JOIN chats c ON c.id = m.chatId
       WHERE m.chatId = ? AND c.userId = ? AND m.role IN ('user','assistant')
       ORDER BY m.createdAt DESC LIMIT 6`,
    )
    .all(conversationId, userId);
  const answerAt = rows.findIndex(
    (row) => row.role === 'assistant' && String(row.content || '').trim(),
  );
  if (answerAt < 0) return null;
  const answer = rows[answerAt];
  const question = rows.slice(answerAt + 1).find((row) => row.role === 'user')?.content || '';
  let sources = [];
  try {
    sources = JSON.parse(answer.sources || '[]');
  } catch {}
  if (!Array.isArray(sources)) sources = [];
  return {
    question,
    mode: answer.route || (sources.length ? 'document' : 'general'),
    // The uploads that answer cited: a follow-up about it stays on them.
    documentIds: [...new Set(sources.map((source) => source?.documentId).filter(Boolean))],
  };
}

/**
 * This user's chats other than `excludeChatId` active in the last `days` days, newest first, each
 * with its latest user/assistant messages (oldest first). Used for cross-chat recall (earlierChats.js).
 */
export function recentOtherChats(
  userId,
  excludeChatId,
  { days = 7, chats = 60, messages = 12, now = Date.now() } = {},
) {
  if (!userId) return [];
  const since = new Date(now - days * 24 * 60 * 60 * 1000).toISOString();
  const rows = db
    .prepare(
      `SELECT id, title, updatedAt FROM chats
       WHERE userId = ? AND id != ? AND updatedAt >= ? ORDER BY updatedAt DESC LIMIT ?`,
    )
    .all(userId, excludeChatId || '', since, chats);
  const latest = db.prepare(
    `SELECT role, content FROM messages WHERE chatId = ? AND role IN ('user','assistant')
     ORDER BY createdAt DESC LIMIT ?`,
  );
  return rows.map((chat) => ({
    ...chat,
    messages: latest.all(chat.id, messages).reverse(),
  }));
}

export async function appendHistory(entry, userId) {
  const {
    conversationId,
    role,
    content,
    sources,
    attachmentIds = [],
    userMessageId,
    route,
  } = entry;
  const now = new Date().toISOString();
  if (userMessageId && (role !== 'user' || !isValidUuid(userMessageId)))
    throw new ValidationError('Invalid userMessageId.');
  if (userMessageId) {
    const existing = db
      .prepare('SELECT m.*,c.userId FROM messages m JOIN chats c ON c.id=m.chatId WHERE m.id=?')
      .get(userMessageId);
    if (existing) {
      if (
        existing.userId !== userId ||
        existing.chatId !== conversationId ||
        existing.role !== 'user' ||
        existing.content !== content
      ) {
        throw new ValidationError('Message does not belong to this conversation.');
      }
      const saved = messageRecord(existing);
      if (
        JSON.stringify(saved.attachments.map((a) => a.id).sort()) !==
        JSON.stringify([...new Set(attachmentIds)].sort())
      ) {
        throw new ValidationError('Attachments do not match the original message.');
      }
      delete saved.userId;
      return saved;
    }
  }
  const messageId = userMessageId || crypto.randomUUID();
  const sourcesStr = sources ? JSON.stringify(sources) : null;
  const attachments = db.transaction(() => {
    // conversationId is client-supplied (chat.js defaults it to a fresh UUID,
    // but a caller can send any string). Without this check, an id colliding
    // with another user's existing chat would fall through to the INSERT
    // below, which would throw a raw SQLite UNIQUE-constraint error (chats.id
    // is the primary key) — an unhandled exception leaking internal DB detail
    // to the client instead of a clean, generic denial (Step 5/12).
    const foreignChat = db
      .prepare('SELECT 1 FROM chats WHERE id = ? AND userId != ?')
      .get(conversationId, userId);
    if (foreignChat) {
      throw new Error('Conversation not found.');
    }

    // 1. Ensure the conversation exists
    let chatExists = db
      .prepare('SELECT 1 FROM chats WHERE id = ? AND userId = ?')
      .get(conversationId, userId);
    if (!chatExists) {
      const title = role === 'user' ? content.slice(0, 80) : 'New Conversation';
      db.prepare(
        `
      INSERT INTO chats (id, userId, title, folderId, isPinned, isBookmarked, createdAt, updatedAt)
      VALUES (?, ?, ?, NULL, 0, 0, ?, ?)
    `,
      ).run(conversationId, userId, title, now, now);
    } else {
      db.prepare('UPDATE chats SET updatedAt = ? WHERE id = ?').run(now, conversationId);
    }

    // 2. Insert message
    const attached = claimAttachments(attachmentIds, userId, conversationId);
    db.prepare(
      `
    INSERT INTO messages (id, chatId, role, content, sources, createdAt,attachments,route)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `,
    ).run(
      messageId,
      conversationId,
      role,
      content,
      sourcesStr,
      now,
      JSON.stringify(attached),
      ['document', 'general', 'hybrid'].includes(route) ? route : null,
    );
    return attached;
  })();
  try {
    memoryManager.observeConversation({
      userId,
      conversationId,
      messageId,
      role,
      content,
    });
  } catch {
    console.warn('[memory] CONVERSATION_PROJECTION_FAILED');
  }

  // If this was the first user message, update title
  if (role === 'user') {
    const messagesCount = db
      .prepare('SELECT COUNT(*) as count FROM messages WHERE chatId = ?')
      .get(conversationId);
    if (messagesCount && messagesCount.count === 1) {
      const newTitle = content.slice(0, 80) || 'New Conversation';
      db.prepare('UPDATE chats SET title = ? WHERE id = ?').run(newTitle, conversationId);
    }
  }

  return {
    id: messageId,
    chatId: conversationId,
    role,
    content,
    sources: sourcesStr,
    attachments,
    createdAt: now,
  };
}

export async function deleteConversation(conversationId, userId) {
  const attachmentIds = (await getDocuments(userId, { purpose: 'attachment', conversationId })).map(
    (doc) => doc.id,
  );
  db.prepare('DELETE FROM chats WHERE id = ? AND userId = ?').run(conversationId, userId);
  for (const id of attachmentIds) await deleteDocument(id, userId);
}

export async function updateConversation(conversationId, userId, updates) {
  const fields = [];
  const values = [];

  if (updates.title !== undefined) {
    fields.push('title = ?');
    values.push(updates.title);
  }
  if (updates.folderId !== undefined) {
    // Reject attaching a conversation to a folder the caller doesn't own —
    // without this, folderId (a client-supplied resource reference, same as
    // any other id in this app) could be set to any other user's folder id
    // with no verification at all (Step 3/11).
    if (updates.folderId !== null) {
      const ownsFolder = db
        .prepare('SELECT 1 FROM folders WHERE id = ? AND userId = ?')
        .get(updates.folderId, userId);
      if (!ownsFolder) {
        throw new Error('Folder not found.');
      }
    }
    fields.push('folderId = ?');
    values.push(updates.folderId);
  }
  if (updates.isPinned !== undefined) {
    fields.push('isPinned = ?');
    values.push(updates.isPinned ? 1 : 0);
  }
  if (updates.isBookmarked !== undefined) {
    fields.push('isBookmarked = ?');
    values.push(updates.isBookmarked ? 1 : 0);
  }

  if (fields.length === 0) return;

  // Bind updatedAt explicitly rather than using the SQL CURRENT_TIMESTAMP
  // keyword: every other timestamp in this app is `new Date().toISOString()`
  // (e.g. line 40 above), and SQLite's own CURRENT_TIMESTAMP produces a
  // different, non-'Z'-suffixed format — mixing the two would make
  // updatedAt parse as a different timezone than createdAt for the same row.
  fields.push('updatedAt = ?');
  values.push(new Date().toISOString());

  values.push(conversationId, userId);
  db.prepare(
    `
    UPDATE chats
    SET ${fields.join(', ')}
    WHERE id = ? AND userId = ?
  `,
  ).run(...values);
}

// Folders Management
export async function getFolders(userId) {
  return db.prepare('SELECT * FROM folders WHERE userId = ? ORDER BY name ASC').all(userId);
}

export async function createFolder(name, userId) {
  const folder = {
    id: crypto.randomUUID(),
    userId,
    name: name.trim(),
    createdAt: new Date().toISOString(),
  };

  db.prepare(
    'INSERT INTO folders (id, userId, name, createdAt) VALUES (@id, @userId, @name, @createdAt)',
  ).run(folder);
  return folder;
}

export async function updateFolder(folderId, name, userId) {
  db.prepare('UPDATE folders SET name = ? WHERE id = ? AND userId = ?').run(
    name.trim(),
    folderId,
    userId,
  );
}

export async function deleteFolder(folderId, userId) {
  db.prepare('DELETE FROM folders WHERE id = ? AND userId = ?').run(folderId, userId);
}

// Search
export async function searchChats(query, userId) {
  const searchTerm = `%${query}%`;
  // Bounded (Step 19: resource exhaustion) — a broad term like "e" can
  // otherwise match a large fraction of a long-running user's entire
  // history; 200 is far more than anyone scans through in a search dropdown.
  const chats = db
    .prepare(
      `
    SELECT DISTINCT c.* FROM chats c
    LEFT JOIN messages m ON c.id = m.chatId
    WHERE c.userId = ? AND (c.title LIKE ? OR m.content LIKE ?)
    ORDER BY c.updatedAt DESC
    LIMIT 200
  `,
    )
    .all(userId, searchTerm, searchTerm);

  return chats.map((chat) => ({
    id: chat.id,
    userId: chat.userId,
    title: chat.title,
    folderId: chat.folderId,
    isPinned: Boolean(chat.isPinned),
    isBookmarked: Boolean(chat.isBookmarked),
    createdAt: chat.createdAt,
    updatedAt: chat.updatedAt,
  }));
}
