import path from 'node:path';
import fs from 'node:fs/promises';
import { config } from '../config.js';
import { ResultStore, JobRegistry } from './stores.js';
import { jobStore } from '../services/jobStore.js';
import { originals, keepOriginal, forgetOriginal as forgetOriginalCopy } from './originals.js';
import { createPdfOcr } from './ocr.js';
import { parseDocument } from './parser.js';
import { DocIntelError } from './errors.js';
import { getDocument } from '../services/documentsStore.js';
import { listTables, getTableRows, getAllDocumentChunks } from '../docqa/structuredStore.js';
import { joinChunks } from '../fileagent/extract.js';
import { extOf, formatOf } from './formats.js';
import { sectionsOf } from './parser.js';

/**
 * Process-wide Document Intelligence state, rooted in the app's storage folder:
 *   storage/docintel/originals/<documentId>/  read-only copy of each upload (retention: see OriginalStore)
 *   generated files go through the existing file-agent OutputStore (7 days, owner-scoped)
 */
export const docintelDir = path.join(config.appDataPath, 'storage', 'docintel');
export { originals };
export const results = new ResultStore();
export const jobs = new JobRegistry({ store: jobStore });
export const pdfOcr = createPdfOcr({ langDir: config.ocrDir });

/** Parsed documents cached by id + original mtime (a re-upload gets a new id anyway). */
const cache = new Map();
const CACHE_MAX = 12;

export { keepOriginal };

export async function forgetOriginal(userId, documentId) {
  cache.delete(documentId);
  await forgetOriginalCopy(userId, documentId);
}

/**
 * Index-only fallback for documents uploaded before originals were kept:
 * tables come from the docqa structured store (every row), text from the
 * stored chunks. Row references are record positions, not sheet rows.
 */
export function documentFromIndex(userId, meta) {
  const ext = extOf(meta.name);
  const kind = formatOf(meta.name)?.kind || 'text';
  const tables = listTables(userId, [meta.id])
    .reverse()
    .map((t) => {
      const columns = (Array.isArray(t.columns) ? t.columns : []).map((c) => String(c ?? ''));
      const rows = getTableRows(t.id, userId).map((values, i) => ({
        ref: i + 1,
        values: values.map((v) => (v === '' ? null : v)),
      }));
      return {
        name: String(t.sheet || meta.name),
        columns,
        rows,
        headerRow: null,
        source: { kind: 'sheet', sheet: String(t.sheet || meta.name) },
        refKind: 'record',
        merged: [],
        formulaCells: 0,
        warnings: [],
      };
    });
  const text = joinChunks(getAllDocumentChunks(meta.id, userId));
  const doc = {
    id: meta.id,
    name: meta.name,
    ext,
    kind,
    size: meta.size || 0,
    metadata: {},
    tables,
    text,
    fromIndex: true,
  };
  doc.warnings = [
    'The original file of this upload is not stored (it was uploaded before Document Intelligence was enabled), so this answer uses the indexed copy: row numbers are record positions, and conversions/edits that need the original are unavailable. Upload the file again for exact sheet rows.',
  ];
  if (kind === 'pdf') {
    const pages = [];
    const parts = text.split(/^--- Page (\d+) ---$/m).slice(1); // [n, text, n, text, …]
    for (let i = 0; i + 1 < parts.length; i += 2)
      pages.push({ number: Number(parts[i]), text: parts[i + 1].trim(), scanned: false });
    if (pages.length) doc.pages = pages;
    doc.metadata = { pages: pages.length || null };
  } else if (kind === 'word' || kind === 'text') {
    const blocks = text
      .split(/\n{2,}/)
      .map((t) => t.trim())
      .filter(Boolean)
      .map((t, i) => ({ type: 'paragraph', text: t, index: i + 1 }));
    doc.blocks = blocks;
    doc.sections = sectionsOf(blocks);
  }
  return doc;
}

/**
 * Loads and parses the documents a request refers to (owner-checked).
 * @returns {Promise<Array<object>>} parsed documents with `id`, plus `original` when stored
 */
export async function loadParsedDocuments(
  userId,
  documentIds,
  { signal, status, parse = parseDocument } = {},
) {
  const docs = [];
  // Upload time per id, so the router can prefer the newest of several uploads of one file.
  const uploadedAt = new Map();
  for (const id of documentIds || []) {
    signal?.throwIfAborted?.();
    const meta = getDocument(id, userId);
    if (!meta || meta.kind === 'image' || !formatOf(meta.name)) continue;
    uploadedAt.set(id, meta.uploadedAt || meta.createdAt || null);
    const original = await originals.get(userId, id);
    if (!original) {
      docs.push(documentFromIndex(userId, meta));
      continue;
    }
    const stat = await fs.stat(original.path);
    const key = `${id}:${stat.mtimeMs}`;
    const hit = cache.get(id);
    if (hit && hit.key === key && hit.userId === userId) {
      docs.push(hit.doc);
      continue;
    }
    status?.(`Reading ${meta.name}`);
    let doc;
    try {
      doc = await parse(original.path, meta.name, { ocr: pdfOcr, signal });
    } catch (error) {
      if (error instanceof DocIntelError) {
        docs.push({
          id,
          name: meta.name,
          ext: extOf(meta.name),
          kind: formatOf(meta.name).kind,
          failed: error,
          tables: [],
          text: '',
          warnings: [],
        });
        continue;
      }
      throw error;
    }
    doc.id = id;
    doc.original = { path: original.path };
    cache.set(id, { key, userId, doc });
    while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
    docs.push(doc);
  }
  for (const doc of docs) doc.uploadedAt ??= uploadedAt.get(doc.id) ?? null;
  return docs;
}

/**
 * Dependencies for the agent. `routing` is the chat route's model routing; for
 * REST jobs it is resolved lazily (only summaries/explanations/new prose need the model).
 * Also exposes `extractChat` for 2-model Document Intelligence (complementary reader/note-taker
 * + primary synthesizer, controlled by DOCINTEL_MULTI_MODEL=auto|always|off).
 */
export async function docintelDeps({ routing, resolveRouting, signal, keepAlive, secondModel = true, extractorModel = null } = {}) {
  const { fileAgentDeps, outputStore } = await import('../fileagent/runtime.js');
  const { discoverModels } = await import('../services/modelRouter.js');
  const { resolveRoleFromModels } = await import('../intelligence/modelRoles.js');
  const { streamChat } = await import('../services/ollamaService.js');
  let base = routing ? fileAgentDeps({ routing, signal, keepAlive }) : null;
  let activeRouting = routing || null;
  let resolvedExtractor = undefined;
  const lazy = async () => {
    if (base) return base;
    let r;
    try {
      r = await resolveRouting();
    } catch (error) {
      throw new DocIntelError(
        'MODEL_UNAVAILABLE',
        `The local model is not available: ${String(error.message || error).slice(0, 160)}`,
        { status: 503 },
      );
    }
    activeRouting = r;
    base = fileAgentDeps({ routing: r, signal, keepAlive });
    return base;
  };
  const resolveExtractorModel = async () => {
    if (resolvedExtractor !== undefined) return resolvedExtractor;
    // `secondModel: false` — the query router chose a single-model mode for this turn.
    if (!secondModel || String(process.env.DOCINTEL_MULTI_MODEL || 'auto').toLowerCase() === 'off') {
      resolvedExtractor = null;
      return null;
    }
    await lazy();
    if (extractorModel && extractorModel !== (activeRouting?.model || base?.model)) {
      // The router's second model for this turn (never an embedding model).
      try {
        const installed = await discoverModels();
        const hit = installed.find((m) => m.id === extractorModel);
        resolvedExtractor = hit && hit.capabilities?.includes('completion') ? hit : null;
      } catch {
        resolvedExtractor = null;
      }
      if (resolvedExtractor) return resolvedExtractor;
    }
    const primaryId = activeRouting?.model || base?.model || '';
    try {
      const installed = await discoverModels();
      // Pair complementary families: gemma4:e4b ↔ qwen3.5:9b (or qwen3:8b).
      const candidateId =
        resolveRoleFromModels('alternate', installed, { exclude: [primaryId] }) ||
        resolveRoleFromModels('chat', installed, { exclude: [primaryId] });
      const descriptor = candidateId ? installed.find((m) => m.id === candidateId) || { id: candidateId } : null;
      resolvedExtractor = descriptor;
    } catch {
      resolvedExtractor = null;
    }
    return resolvedExtractor;
  };
  const extractChat = async (messages, { numPredict = 450, timeoutMs = 90_000 } = {}) => {
    const ext = await resolveExtractorModel();
    if (!ext?.id) return null;
    const baseOpts = activeRouting?.options || {};
    const numCtx = Math.min(4096, Number(baseOpts.num_ctx) || 4096);
    const timeout = AbortSignal.timeout(timeoutMs);
    const mergedSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const supportsThink = Array.isArray(ext.capabilities) && ext.capabilities.includes('thinking');
    const res = await streamChat({
      model: ext.id,
      messages,
      signal: mergedSignal,
      keepAlive: '30s',
      options: { ...baseOpts, num_ctx: numCtx, num_predict: numPredict, temperature: 0.15 },
      ...(supportsThink ? { think: false } : {}),
      onToken: () => {},
    });
    const text = String(res?.text || '')
      .replace(/<think>[\s\S]*?<\/think>/gi, '')
      .replace(/^[\s\S]*?<\/think>/i, '')
      .trim();
    return text || null;
  };
  return {
    loadDocuments: loadParsedDocuments,
    outputs: outputStore,
    results,
    chat: async (messages, options) => (await lazy()).chat(messages, options),
    extractChat,
    completeJSON: async (args) => (await lazy()).completeJSON(args),
  };
}
