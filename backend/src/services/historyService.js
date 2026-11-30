import crypto from 'node:crypto';
import { db } from './db.js';
import { memoryManager } from '../memory/runtime.js';
import { claimAttachments } from './documentsStore.js';
import { getDocuments, deleteDocument } from './documentsStore.js';
import { ValidationError } from '../lib/validate.js';
import { isValidUuid } from '../lib/validateUuid.js';

function parseProvenance(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function messageRecord(msg) {
  let attachments = [];
  try {
    attachments = JSON.parse(msg.attachments || '[]');
  } catch {}
  return { ...msg, attachments, provenance: parseProvenance(msg.provenance) };
}

export async function getConversations(userId, { includeArchived = false } = {}) {
  if (!userId) return [];

  const chats = db
    .prepare(
      `
    SELECT * FROM chats
    WHERE userId = ? ${includeArchived ? '' : 'AND archivedAt IS NULL'}
    ORDER BY isPinned DESC, updatedAt DESC
  `,
    )
    .all(userId);
  if (!chats.length) return [];

  const allMessages = db
    .prepare(
      `SELECT m.* FROM messages m JOIN chats c ON c.id = m.chatId
       WHERE c.userId = ? ${includeArchived ? '' : 'AND c.archivedAt IS NULL'}
       ORDER BY m.createdAt ASC, m.rowid ASC`,
    )
    .all(userId);
  const messagesByChat = new Map();
  for (const msg of allMessages) {
    let list = messagesByChat.get(msg.chatId);
    if (!list) {
      list = [];
      messagesByChat.set(msg.chatId, list);
    }
    list.push(msg);
  }

  const ratings = new Map(
    db
      .prepare('SELECT messageId, rating FROM message_feedback WHERE userId = ?')
      .all(userId)
      .map((f) => [f.messageId, f.rating]),
  );
  let reactions = new Map();
  try {
    reactions = new Map(
      db
        .prepare('SELECT messageId, emoji FROM message_reactions WHERE userId = ?')
        .all(userId)
        .map((r) => [r.messageId, r.emoji]),
    );
  } catch {
    // Older database without the reactions table: messages simply carry none.
  }

  return chats.map((chat) => ({
    id: chat.id,
    userId: chat.userId,
    title: chat.title,
    folderId: chat.folderId,
    isPinned: Boolean(chat.isPinned),
    isBookmarked: Boolean(chat.isBookmarked),
    archivedAt: chat.archivedAt || null,
    createdAt: chat.createdAt,
    updatedAt: chat.updatedAt,
    messages: buildChatMessages(
      messagesByChat.get(chat.id) || [],
      chat.currentLeafId,
      ratings,
      reactions,
    ),
  }));
}

/**
 * The messages from the root to `leafId`, oldest first (CHAT-01/03). A chat whose messages carry no
 * parent links yet (written before the message-tree migration) is read as one linear path.
 */
function activePath(rows, leafId) {
  if (!rows.length) return [];
  if (!rows.some((row) => row.parentId != null)) return rows;
  const byId = new Map(rows.map((row) => [row.id, row]));
  let cursor = byId.get(leafId) || rows.at(-1);
  const path = [];
  const seen = new Set();
  while (cursor && !seen.has(cursor.id)) {
    seen.add(cursor.id);
    path.push(cursor);
    cursor = cursor.parentId ? byId.get(cursor.parentId) : null;
  }
  return path.reverse();
}

const chatRows = (chatId) =>
  db
    .prepare('SELECT * FROM messages WHERE chatId = ? ORDER BY createdAt ASC, rowid ASC')
    .all(chatId);

function buildChatMessages(rows, currentLeafId, ratings, reactions) {
  const children = new Map();
  for (const row of rows) {
    const key = row.parentId ?? '';
    if (!children.has(key)) children.set(key, []);
    children.get(key).push(row.id);
  }
  const linear = !rows.some((row) => row.parentId != null);
  return activePath(rows, currentLeafId).map((msg) => {
    const siblings = linear ? [msg.id] : children.get(msg.parentId ?? '') || [msg.id];
    return {
      id: msg.id,
      chatId: msg.chatId,
      role: msg.role,
      content: msg.content,
      sources: msg.sources,
      createdAt: msg.createdAt,
      attachments: messageRecord(msg).attachments,
      parentId: msg.parentId ?? null,
      siblingIds: siblings,
      siblingIndex: Math.max(0, siblings.indexOf(msg.id)),
      siblingCount: siblings.length,
      feedback: ratings.get(msg.id) || null,
      reaction: reactions.get(msg.id) || null,
      route: msg.route ?? null,
      provenance: parseProvenance(msg.provenance),
    };
  });
}

/**
 * The chat's current path (what is shown and sent to the model). Each message says how many
 * versions it has (siblings under the same parent) so the UI can switch between them.
 */
export function getMessages(chatId, { userId = null } = {}) {
  const rows = chatRows(chatId);
  const chat = db.prepare('SELECT currentLeafId FROM chats WHERE id = ?').get(chatId);
  const ratings = new Map(
    userId
      ? db
          .prepare(
            `SELECT f.messageId, f.rating FROM message_feedback f JOIN messages m ON m.id = f.messageId
              WHERE m.chatId = ? AND f.userId = ?`,
          )
          .all(chatId, userId)
          .map((f) => [f.messageId, f.rating])
      : [],
  );
  let reactions = new Map();
  if (userId)
    try {
      reactions = new Map(
        db
          .prepare(
            `SELECT r.messageId, r.emoji FROM message_reactions r JOIN messages m ON m.id = r.messageId
              WHERE m.chatId = ? AND r.userId = ?`,
          )
          .all(chatId, userId)
          .map((r) => [r.messageId, r.emoji]),
      );
    } catch {
      // Older database without the reactions table: messages simply carry none.
    }
  return buildChatMessages(rows, chat?.currentLeafId, ratings, reactions);
}

function ownedChat(conversationId, userId) {
  const chat = db
    .prepare('SELECT * FROM chats WHERE id = ? AND userId = ?')
    .get(conversationId, userId);
  if (!chat) throw new ValidationError('Conversation not found.');
  return chat;
}

function chatMessage(conversationId, messageId) {
  const message = db
    .prepare('SELECT * FROM messages WHERE id = ? AND chatId = ?')
    .get(messageId, conversationId);
  if (!message) throw new ValidationError('Message not found in this conversation.');
  return message;
}

/**
 * Shows another version: the path through `messageId`, continuing down its newest replies.
 * Nothing is deleted; every version stays reachable.
 */
export function switchBranch(conversationId, messageId, userId) {
  ownedChat(conversationId, userId);
  chatMessage(conversationId, messageId);
  const newestChild = db.prepare(
    'SELECT id FROM messages WHERE chatId = ? AND parentId = ? ORDER BY createdAt DESC, rowid DESC LIMIT 1',
  );
  let leaf = messageId;
  const seen = new Set([leaf]);
  for (let next = newestChild.get(conversationId, leaf); next && !seen.has(next.id);) {
    leaf = next.id;
    seen.add(leaf);
    next = newestChild.get(conversationId, leaf);
  }
  db.prepare('UPDATE chats SET currentLeafId = ?, updatedAt = ? WHERE id = ?').run(
    leaf,
    new Date().toISOString(),
    conversationId,
  );
  return getMessages(conversationId, { userId });
}

/**
 * Branch (CHAT-03): a NEW conversation holding the path up to and including `messageId`.
 * The source conversation is not changed. Uploads stay with the original chat.
 */
export function forkConversation(conversationId, messageId, userId) {
  const chat = ownedChat(conversationId, userId);
  chatMessage(conversationId, messageId);
  const rows = chatRows(conversationId);
  const path = activePath(rows, messageId);
  if (path.at(-1)?.id !== messageId)
    throw new ValidationError('Message not found in this conversation.');
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const title = `${String(chat.title || 'Conversation').slice(0, 70)} (branch)`;
  const insert = db.prepare(
    `INSERT INTO messages (id, chatId, role, content, sources, createdAt, attachments, route, parentId, provenance)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  db.transaction(() => {
    db.prepare(
      `INSERT INTO chats (id, userId, title, folderId, isPinned, isBookmarked, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, 0, 0, ?, ?)`,
    ).run(id, userId, title, chat.folderId ?? null, now, now);
    let parent = null;
    for (const msg of path) {
      const copy = crypto.randomUUID();
      insert.run(
        copy,
        id,
        msg.role,
        msg.content,
        msg.sources,
        msg.createdAt,
        msg.attachments,
        msg.route ?? null,
        parent,
        msg.provenance ?? null,
      );
      parent = copy;
    }
    db.prepare('UPDATE chats SET currentLeafId = ? WHERE id = ?').run(parent, id);
  })();
  return { id, title, messages: getMessages(id, { userId }) };
}

/** Thumbs up / down on one message; `rating` null removes it. */
export function setMessageFeedback(messageId, userId, { rating, comment = '' }) {
  const owned = db
    .prepare(
      'SELECT 1 FROM messages m JOIN chats c ON c.id = m.chatId WHERE m.id = ? AND c.userId = ?',
    )
    .get(messageId, userId);
  if (!owned) throw new ValidationError('Message not found.');
  if (rating === null) {
    db.prepare('DELETE FROM message_feedback WHERE messageId = ? AND userId = ?').run(
      messageId,
      userId,
    );
    return null;
  }
  if (!['up', 'down'].includes(rating)) throw new ValidationError('Rating must be up or down.');
  db.prepare(
    `INSERT INTO message_feedback (messageId, userId, rating, comment, updatedAt) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(messageId, userId) DO UPDATE SET rating = excluded.rating, comment = excluded.comment,
       updatedAt = excluded.updatedAt`,
  ).run(
    messageId,
    userId,
    rating,
    String(comment || '').slice(0, 1000) || null,
    new Date().toISOString(),
  );
  return rating;
}

/** Emoji the chat offers as reactions; anything else is refused. */
export const MESSAGE_REACTIONS = Object.freeze(['👍', '❤️', '😂', '😮', '😢', '🎉', '🙏', '🔥']);

/** One emoji reaction per user on a message; `emoji` null removes it. */
export function setMessageReaction(messageId, userId, emoji) {
  const owned = db
    .prepare(
      'SELECT 1 FROM messages m JOIN chats c ON c.id = m.chatId WHERE m.id = ? AND c.userId = ?',
    )
    .get(messageId, userId);
  if (!owned) throw new ValidationError('Message not found.');
  if (emoji === null) {
    db.prepare('DELETE FROM message_reactions WHERE messageId = ? AND userId = ?').run(
      messageId,
      userId,
    );
    return null;
  }
  if (!MESSAGE_REACTIONS.includes(emoji)) throw new ValidationError('Unsupported reaction.');
  db.prepare(
    `INSERT INTO message_reactions (messageId, userId, emoji, updatedAt) VALUES (?, ?, ?, ?)
     ON CONFLICT(messageId, userId) DO UPDATE SET emoji = excluded.emoji, updatedAt = excluded.updatedAt`,
  ).run(messageId, userId, emoji, new Date().toISOString());
  return emoji;
}

/** The current path as Markdown or JSON, for saving outside the app. */
export function exportConversation(conversationId, userId, format = 'md') {
  const chat = ownedChat(conversationId, userId);
  const messages = getMessages(conversationId, { userId }).filter((m) =>
    ['user', 'assistant'].includes(m.role),
  );
  const base =
    String(chat.title || 'conversation')
      .replace(/[^\p{L}\p{N} _-]+/gu, '')
      .trim()
      .slice(0, 60) || 'conversation';
  if (format === 'json')
    return {
      filename: `${base}.json`,
      mimeType: 'application/json',
      body: JSON.stringify(
        {
          title: chat.title,
          exportedAt: new Date().toISOString(),
          messages: messages.map(({ role, content, createdAt, sources }) => {
            let cited = [];
            try {
              cited = sources ? JSON.parse(sources) : [];
            } catch {}
            return { role, content, createdAt, sources: cited };
          }),
        },
        null,
        2,
      ),
    };
  const lines = [
    `# ${chat.title || 'Conversation'}`,
    '',
    `Exported ${new Date().toLocaleString()}`,
    '',
  ];
  for (const m of messages)
    lines.push(
      `## ${m.role === 'user' ? 'You' : 'Chanakya'} · ${m.createdAt}`,
      '',
      m.content || '',
      '',
    );
  return { filename: `${base}.md`, mimeType: 'text/markdown', body: lines.join('\n') };
}

/**
 * The latest question/answer pair of one of this user's conversations, and how that answer
 * used the chat's uploads. Older answers without a stored route count as document answers
 * when they cited sources.
 * @returns {{question:string, mode:'document'|'general'|'hybrid'}|null}
 */
export function previousTurn(userId, conversationId) {
  const owned = db
    .prepare('SELECT currentLeafId FROM chats WHERE id = ? AND userId = ?')
    .get(conversationId, userId);
  if (!owned) return null;
  // The turn on the path being shown: with edited or regenerated versions, the newest row in the
  // table can sit on another branch.
  const rows = activePath(chatRows(conversationId), owned.currentLeafId)
    .filter((row) => row.role === 'user' || row.role === 'assistant')
    .slice(-6)
    .reverse();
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
 * Only text chats are linked: a chat with uploaded documents is never offered to another chat.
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
       WHERE userId = ? AND id != ? AND updatedAt >= ?
         AND id NOT IN (
           SELECT conversationId FROM documents
           WHERE userId = ? AND purpose = 'attachment' AND conversationId IS NOT NULL
         )
       ORDER BY updatedAt DESC LIMIT ?`,
    )
    .all(userId, excludeChatId || '', since, userId, chats);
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
    // CHAT-01: undefined = continue the current path; null = a new first message (an edited
    // opening question); an id = answer under that message (an edited later question).
    parentId,
    // CHAT-01: re-answer an existing user message; the new answer becomes its sibling version.
    regenerate = false,
    // Enterprise Phase 1: structured answer source provenance metadata (mode, scope, files, multiModel, selfCorrected).
    provenance = null,
  } = entry;
  const now = new Date().toISOString();
  if (userMessageId && (role !== 'user' || !isValidUuid(userMessageId)))
    throw new ValidationError('Invalid userMessageId.');
  if (parentId !== undefined && parentId !== null && !isValidUuid(parentId))
    throw new ValidationError('Invalid parentId.');
  if (userMessageId) {
    const existing = db
      .prepare('SELECT m.*,c.userId FROM messages m JOIN chats c ON c.id=m.chatId WHERE m.id=?')
      .get(userMessageId);
    if (existing) {
      if (
        existing.userId !== userId ||
        existing.chatId !== conversationId ||
        existing.role !== 'user'
      ) {
        throw new ValidationError('Message does not belong to this conversation.');
      }
      if (
        !regenerate &&
        String(existing.content || '').trim() !== String(content || '').trim()
      ) {
        throw new ValidationError('Message does not belong to this conversation.');
      }
      const saved = messageRecord(existing);
      if (
        !regenerate &&
        JSON.stringify(saved.attachments.map((a) => a.id).sort()) !==
          JSON.stringify([...new Set(attachmentIds)].sort())
      ) {
        throw new ValidationError('Attachments do not match the original message.');
      }
      // Regenerate: the next answer is written under this question, beside the earlier ones.
      // (A plain resend of the same message, e.g. a tool-call continuation, keeps the current path.)
      if (regenerate)
        db.prepare('UPDATE chats SET currentLeafId = ?, updatedAt = ? WHERE id = ?').run(
          existing.id,
          now,
          conversationId,
        );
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

    // 2. Where the message hangs in the conversation tree (CHAT-01/03)
    let parent;
    if (parentId !== undefined) {
      if (parentId !== null) chatMessage(conversationId, parentId);
      parent = parentId;
    } else {
      const chat = db.prepare('SELECT currentLeafId FROM chats WHERE id = ?').get(conversationId);
      parent =
        chat?.currentLeafId ??
        db
          .prepare(
            'SELECT id FROM messages WHERE chatId = ? ORDER BY createdAt DESC, rowid DESC LIMIT 1',
          )
          .get(conversationId)?.id ??
        null;
    }

    // 3. Insert message
    const attached = claimAttachments(attachmentIds, userId, conversationId);
    const provenanceStr = provenance && typeof provenance === 'object' ? JSON.stringify(provenance) : null;
    db.prepare(
      `
    INSERT INTO messages (id, chatId, role, content, sources, createdAt,attachments,route,parentId,provenance)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
      parent,
      provenanceStr,
    );
    db.prepare('UPDATE chats SET currentLeafId = ? WHERE id = ?').run(messageId, conversationId);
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

  const hydrated = getMessages(conversationId, { userId }).find((m) => m.id === messageId);
  return (
    hydrated || {
      id: messageId,
      chatId: conversationId,
      role,
      content,
      sources: sourcesStr,
      attachments,
      createdAt: now,
      parentId: null,
      siblingIds: [messageId],
      siblingIndex: 0,
      siblingCount: 1,
      feedback: null,
      reaction: null,
      route: ['document', 'general', 'hybrid'].includes(route) ? route : null,
      provenance: parseProvenance(provenance),
    }
  );
}

export async function deleteConversation(conversationId, userId) {
  const attachmentIds = (await getDocuments(userId, { purpose: 'attachment', conversationId })).map(
    (doc) => doc.id,
  );
  db.prepare('DELETE FROM chats WHERE id = ? AND userId = ?').run(conversationId, userId);
  for (const id of attachmentIds) await deleteDocument(id, userId);
}

export async function deleteAllConversations(userId) {
  const attachmentIds = (await getDocuments(userId, { purpose: 'attachment' })).map(
    (doc) => doc.id,
  );
  db.prepare('DELETE FROM chats WHERE userId = ?').run(userId);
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
  if (updates.isArchived !== undefined) {
    fields.push('archivedAt = ?');
    values.push(updates.isArchived ? new Date().toISOString() : null);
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
