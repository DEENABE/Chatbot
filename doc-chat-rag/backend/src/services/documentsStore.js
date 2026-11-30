import { db } from './db.js';
import { deleteChunks } from './vectorService.js';
import { deleteDocumentStructure } from '../docqa/structuredStore.js';
import { forgetOriginal } from '../docintel/originals.js';
import { ValidationError } from '../lib/validate.js';
import { isValidUuid } from '../lib/validateUuid.js';
import { pickConversationDocuments } from '../docqa/conversationScope.js';

function decode(row) {
  if (!row) return null;
  let metadata = {};
  try {
    metadata = JSON.parse(row.metadata || '{}');
  } catch {}
  return {
    ...metadata,
    ...row,
    metadata: undefined,
    scope: row.purpose,
    uploadedAt: row.createdAt,
  };
}

export function getDocument(documentId, userId) {
  return decode(
    db.prepare('SELECT * FROM documents WHERE id = ? AND userId = ?').get(documentId, userId),
  );
}

/** Latest indexed document with this name at the same folder path in one scope (incremental re-uploads). */
export function findIndexedDocument(userId, { purpose, workspaceId = null, name, relativePath }) {
  const rows = db
    .prepare(
      `SELECT * FROM documents WHERE userId = ? AND purpose = ? AND IFNULL(workspaceId, '') = ? AND name = ?
       ORDER BY createdAt DESC LIMIT 50`,
    )
    .all(userId, purpose, workspaceId || '', name)
    .map(decode);
  return rows.find((doc) => (doc.relativePath || null) === (relativePath || null)) || null;
}

export async function getDocuments(
  userId,
  { purpose = 'knowledge', workspaceId, conversationId } = {},
) {
  const conditions = ['userId = ?', 'purpose = ?'];
  const values = [userId, purpose];
  if (workspaceId) {
    conditions.push('workspaceId = ?');
    values.push(workspaceId);
  }
  if (conversationId) {
    conditions.push('conversationId = ?');
    values.push(conversationId);
  }
  return db
    .prepare(`SELECT * FROM documents WHERE ${conditions.join(' AND ')} ORDER BY createdAt DESC`)
    .all(...values)
    .map(decode);
}

export async function appendDocuments(documents, userId) {
  const insert =
    db.prepare(`INSERT INTO documents (id,userId,name,size,createdAt,purpose,conversationId,workspaceId,metadata)
    VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,size=excluded.size,metadata=excluded.metadata
    WHERE documents.userId=excluded.userId AND documents.purpose=excluded.purpose`);
  db.transaction(() => {
    for (const doc of documents) {
      insert.run(
        doc.id,
        userId,
        doc.name,
        doc.size ?? null,
        doc.createdAt || doc.uploadedAt || new Date().toISOString(),
        doc.purpose || doc.scope || 'knowledge',
        doc.conversationId || null,
        doc.workspaceId || null,
        JSON.stringify(doc),
      );
    }
  })();
}

export function attachmentSnapshot(document) {
  const {
    id,
    name,
    size,
    mimeType,
    scope,
    status,
    characters,
    chunks,
    keywordOnly,
    kind,
    mediaType,
    width,
    height,
    relativePath,
    folder,
  } = document;
  return {
    id,
    name,
    size,
    mimeType,
    scope,
    status,
    characters,
    chunks,
    keywordOnly,
    kind,
    mediaType,
    width,
    height,
    ...(relativePath ? { relativePath } : {}),
    ...(folder ? { folder } : {}),
  };
}

export function validateAttachmentIds(ids, userId, conversationId) {
  if (!Array.isArray(ids) || ids.length > 20 || ids.some((id) => !isValidUuid(id))) {
    throw new ValidationError('attachmentIds must contain at most 20 document IDs.');
  }
  return [...new Set(ids)].map((id) => {
    const doc = getDocument(id, userId);
    if (
      !doc ||
      doc.purpose !== 'attachment' ||
      (doc.conversationId && doc.conversationId !== conversationId)
    ) {
      throw new ValidationError('Attachment not found in this conversation.');
    }
    return attachmentSnapshot(doc);
  });
}

export function claimAttachments(ids, userId, conversationId) {
  const attachments = validateAttachmentIds(ids, userId, conversationId);
  for (const attachment of attachments) {
    db.prepare('UPDATE documents SET conversationId = ? WHERE id = ? AND userId = ?').run(
      conversationId,
      attachment.id,
      userId,
    );
  }
  return attachments;
}

export function conversationDocumentIds(userId, conversationId) {
  return db
    .prepare(
      "SELECT id FROM documents WHERE userId = ? AND purpose = 'attachment' AND conversationId = ? ORDER BY createdAt DESC LIMIT 100",
    )
    .all(userId, conversationId)
    .map((r) => r.id);
}

/** This user's uploads in one conversation, newest first (never another user's or chat's). */
export function conversationDocuments(userId, conversationId) {
  return db
    .prepare(
      "SELECT id, name, metadata FROM documents WHERE userId = ? AND purpose = 'attachment' AND conversationId = ? ORDER BY createdAt DESC LIMIT 100",
    )
    .all(userId, conversationId)
    .map(({ id, name, metadata }) => {
      let meta = {};
      try {
        meta = JSON.parse(metadata || '{}');
      } catch {}
      return {
        id,
        name,
        kind: meta.kind,
        ...(meta.folder ? { folder: meta.folder } : {}),
        ...(meta.relativePath ? { relativePath: meta.relativePath } : {}),
        ...(meta.pinned ? { pinned: true } : {}),
        ...(meta.profile ? { profile: meta.profile } : {}),
      };
    });
}

/**
 * This user's chat uploads from OTHER conversations (or not yet tied to one), newest first, for
 * cross-chat recall (earlierChats.recallUploads).
 */
export function otherConversationUploads(userId, conversationId, { limit = 300 } = {}) {
  return db
    .prepare(
      `SELECT id, name, conversationId, createdAt, metadata FROM documents
       WHERE userId = ? AND purpose = 'attachment' AND IFNULL(conversationId, '') != ?
       ORDER BY createdAt DESC LIMIT ?`,
    )
    .all(userId, conversationId || '', limit)
    .map(({ metadata, ...doc }) => {
      let kind;
      try {
        kind = JSON.parse(metadata || '{}').kind;
      } catch {}
      return { ...doc, kind };
    });
}

/** Uploads a follow-up question is about: the files it names, else the latest upload. */
export function conversationFocusDocumentIds(userId, conversationId, message, preferredIds = []) {
  const documents = db
    .prepare(
      "SELECT id, name FROM documents WHERE userId = ? AND purpose = 'attachment' AND conversationId = ? ORDER BY createdAt DESC LIMIT 100",
    )
    .all(userId, conversationId);
  if (documents.length <= 1) return documents.map((doc) => doc.id);
  const latest = db
    .prepare(
      `SELECT m.attachments FROM messages m JOIN chats c ON c.id = m.chatId
       WHERE m.chatId = ? AND c.userId = ? AND m.role = 'user' AND IFNULL(m.attachments, '[]') != '[]'
       ORDER BY m.createdAt DESC LIMIT 1`,
    )
    .get(conversationId, userId);
  let latestIds = [];
  try {
    latestIds = JSON.parse(latest?.attachments || '[]').map((a) => a?.id);
  } catch {}
  return pickConversationDocuments(documents, latestIds, message, preferredIds);
}

export function knowledgeDocumentIds(userId) {
  return db
    .prepare("SELECT id FROM documents WHERE userId = ? AND purpose = 'knowledge'")
    .all(userId)
    .map((r) => r.id);
}

/**
 * AnythingLLM-style Document Pinning: marks a document as pinned (or unpinned)
 * so its passages are prioritized in RAG retrieval within its scope.
 */
export function setDocumentPinned(documentId, userId, pinned = true, extra = {}) {
  const row = db
    .prepare('SELECT * FROM documents WHERE id = ? AND userId = ?')
    .get(documentId, userId);
  if (!row) throw new ValidationError('Document not found.');
  let meta = {};
  try {
    meta = JSON.parse(row.metadata || '{}');
  } catch {}
  const updated = {
    ...meta,
    pinned: Boolean(pinned),
    ...(Array.isArray(extra.tags) ? { tags: extra.tags.map(String).slice(0, 20) } : {}),
  };
  db.prepare('UPDATE documents SET metadata = ? WHERE id = ? AND userId = ?').run(
    JSON.stringify(updated),
    documentId,
    userId,
  );
  return decode({ ...row, metadata: JSON.stringify(updated) });
}

/** Returns IDs of pinned documents owned by `userId` (optionally scoped to `documentIds`). */
export function getPinnedDocumentIds(userId, documentIds = null) {
  const rows = db
    .prepare('SELECT id, metadata FROM documents WHERE userId = ?')
    .all(userId);
  const scopeSet = Array.isArray(documentIds) ? new Set(documentIds) : null;
  const pinnedIds = [];
  for (const row of rows) {
    if (scopeSet && !scopeSet.has(row.id)) continue;
    try {
      const meta = JSON.parse(row.metadata || '{}');
      if (meta.pinned === true) pinnedIds.push(row.id);
    } catch {}
  }
  return pinnedIds;
}

/**
 * Deletion policy (DOC-04): vectors, every doc_* structure row, the `documents` row (whose
 * foreign key cascades to document_versions, document_elements and document_images) and the
 * app's read-only original copy. The user's own file on disk is never touched.
 */
export async function deleteDocument(documentId, userId) {
  // Only app-owned indexes/metadata are removed; originals are never unlinked.
  await deleteChunks(documentId, userId);
  deleteDocumentStructure(documentId, userId);
  db.prepare('DELETE FROM documents WHERE id = ? AND userId = ?').run(documentId, userId);
  // The app's own read-only copy for Document Intelligence (never the user's file).
  await forgetOriginal(userId, documentId);
}
