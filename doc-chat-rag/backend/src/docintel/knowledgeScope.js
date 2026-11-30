import { getDocuments } from '../services/documentsStore.js';
import { listTables, searchRows } from '../docqa/structuredStore.js';
import { formatOf } from './formats.js';
import { findColumnMentions, parseIdList, parseIdRange, routeDocumentTask } from './router.js';

/**
 * Connects files uploaded through the Knowledge / Workspace upload section to the
 * chat's Document Intelligence Agent. Everyday chat never searches those files;
 * two narrow, grounded cases do:
 *
 *   folderDocumentIds()   "…in the Invoices folder" → only the files under that uploaded folder
 *   knowledgeTaskScope()  an exact data request that names real IDs or real column names of an
 *                         indexed spreadsheet ("Show P110 to P115", "calculate total amount")
 */

const DATA_ACTIONS = new Set(['range', 'lookup', 'filter', 'aggregate', 'group', 'duplicates']);
const MAX_DOCUMENTS = 6;

async function scopeDocuments(userId, workspaceId) {
  const docs = await getDocuments(userId, { purpose: 'knowledge' });
  if (workspaceId)
    docs.push(...(await getDocuments(userId, { purpose: 'workspace', workspaceId })));
  return docs.filter((doc) => doc.kind !== 'image' && formatOf(doc.name));
}

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Documents under a folder the message names ("in the HR folder", "folder 2024/Q1"). */
export async function folderDocumentIds(userId, message, { workspaceId, documents } = {}) {
  const text = String(message || '');
  if (!/\b(?:folder|directory|dir)\b/i.test(text)) return [];
  const docs = documents ?? (await scopeDocuments(userId, workspaceId));
  const folders = new Set();
  for (const doc of docs) {
    const parts = String(doc.relativePath || '')
      .split('/')
      .slice(0, -1);
    parts.forEach((_, i) => folders.add(parts.slice(0, i + 1).join('/')));
    parts.forEach((part) => folders.add(part));
  }
  // Longest names first so "Sales 2024" wins over "Sales".
  const named = [...folders]
    .filter((folder) => folder.length >= 2)
    .sort((a, b) => b.length - a.length)
    .find((folder) => {
      const name = escape(folder);
      return new RegExp(
        `(?:^|[\\s"'“‘(])${name}["'”’)]?\\s+(?:folder|directory|dir)\\b|\\b(?:folder|directory|dir)\\s+(?:named\\s+|called\\s+)?["'“‘]?${name}(?=$|[\\s"'”’).,?!])`,
        'i',
      ).test(text);
    });
  if (!named) {
    // Generic folder reference ("summarize the uploaded folder", "files in my folder")
    // when the user has folder-uploaded documents in scope.
    if (/\b(?:uploaded|this|the|my|our)\s+(?:folder|directory)\b/i.test(text)) {
      const folderDocs = docs.filter((doc) => doc.folder || String(doc.relativePath || '').includes('/'));
      if (folderDocs.length) return folderDocs.map((doc) => doc.id);
    }
    return [];
  }
  const lower = named.toLowerCase();
  return docs
    .filter((doc) => {
      const dir = String(doc.relativePath || '')
        .split('/')
        .slice(0, -1);
      const path = dir.join('/').toLowerCase();
      return (
        path === lower ||
        path.startsWith(`${lower}/`) ||
        (!named.includes('/') && dir.some((part) => part.toLowerCase() === lower))
      );
    })
    .map((doc) => doc.id);
}

/**
 * Knowledge / workspace spreadsheets an exact data request refers to, or [] when the message is
 * ordinary chat. Grounding: an ID range / list must exist in the indexed rows (FTS5), otherwise
 * the message must name a real column; the deterministic router must then agree it is a data task.
 */
export async function knowledgeTaskScope(
  userId,
  message,
  { workspaceId, documentIds, continuing = false } = {},
) {
  const text = String(message || '').trim();
  if (!text) return [];
  const ids = documentIds ?? (await scopeDocuments(userId, workspaceId)).map((doc) => doc.id);
  if (!ids.length) return [];
  const tables = listTables(userId, ids); // newest first
  if (!tables.length) return [];
  const byDocument = new Map();
  for (const table of tables) {
    if (!byDocument.has(table.documentId)) byDocument.set(table.documentId, []);
    byDocument.get(table.documentId).push(table);
  }
  let candidates = [...byDocument].map(([id, list]) => ({
    id,
    name: list[0].filename,
    kind: formatOf(list[0].filename)?.kind || 'spreadsheet',
    tables: list.map((t) => ({
      name: String(t.sheet),
      columns: (Array.isArray(t.columns) ? t.columns : []).map((c) => String(c ?? '')),
      types: [],
    })),
  }));
  const range = parseIdRange(text);
  const list = range ? null : parseIdList(text);
  let grounded;
  if (range || list?.length) {
    const wanted = range ? [range.from, range.to] : list;
    let hits = searchRows(wanted.join(' '), userId, 50, [...byDocument.keys()]);
    // A range's endpoints need not exist ("P100 to P199"); a shared ID stem is enough.
    if (!hits.length && range) {
      const stem = String(range.from).replace(/\d{1,2}$/, '');
      if (/\d/.test(stem)) hits = searchRows(stem, userId, 50, [...byDocument.keys()]);
    }
    grounded = new Set(hits.map((hit) => hit.documentId));
  } else
    grounded = new Set(
      candidates
        .filter((c) => c.tables.some((t) => findColumnMentions(text, t.columns).length))
        .map((c) => c.id),
    );
  candidates = candidates.filter((c) => grounded.has(c.id)).slice(0, MAX_DOCUMENTS);
  if (!candidates.length) return [];
  const task = routeDocumentTask(text, { documents: candidates });
  // Mid-conversation about these files, a clarifying question ("which sheet?") is an answer too.
  if (!task || !(DATA_ACTIONS.has(task.action) || (continuing && task.action === 'clarify')))
    return [];
  return task.documents?.length ? task.documents : candidates.map((c) => c.id);
}
