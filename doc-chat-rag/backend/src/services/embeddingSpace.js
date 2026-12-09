/**
 * @module services/embeddingSpace
 * @description One "embedding space" = one embedding model + its input prefixes. Vectors from different spaces must
 * never meet in one index or one similarity comparison (nomic-embed-text and EmbeddingGemma are both 768-dimensional,
 * so a dimension check alone would not catch the mix). Each space therefore has its own LanceDB table:
 *
 *   document_chunks                    the space that built the existing index (LEGACY_EMBEDDING_MODEL, no prefixes)
 *   document_chunks__<model>_<hash>    any other space (e.g. EmbeddingGemma with its retrieval prefixes)
 *
 * and documents and queries of one table are always embedded in that table's space.
 *
 *   EMBEDDING_MODEL            the active space's model (config.embeddingModel)       [embeddinggemma:latest]
 *   LEGACY_EMBEDDING_MODEL     the model the existing document_chunks table was built with  [nomic-embed-text]
 *   EMBEDDING_PREFIXES=auto|off  auto: EmbeddingGemma's documented retrieval prefixes      [auto]
 *   EMBEDDING_AUTO_REINDEX=on|off  re-embed existing chunks into the active space in the background  [on]
 */
import { createHash } from 'node:crypto';
import { config } from '../config.js';

export const LEGACY_TABLE = 'document_chunks';
export const TABLE_PREFIX = 'document_chunks';

const normalize = (model) =>
  String(model || '')
    .trim()
    .toLowerCase()
    .replace(/:latest$/, '');

export const sameEmbeddingModel = (a, b) => Boolean(normalize(a)) && normalize(a) === normalize(b);

export const activeEmbeddingModel = () => config.embeddingModel;
// The model the pre-existing `document_chunks` table was built with: LEGACY_EMBEDDING_MODEL, else the configured
// EMBEDDING_MODEL when it is not EmbeddingGemma (an install that never switched), else the old default nomic.
// vectorService records it in the manifest the first time it sees the table, so later changes cannot reinterpret it.
export const legacyEmbeddingModel = () => {
  const explicit = String(process.env.LEGACY_EMBEDDING_MODEL || '').trim();
  if (explicit) return explicit;
  const configured = String(process.env.EMBEDDING_MODEL || '').trim();
  return configured && !/embeddinggemma/i.test(configured) ? configured : 'nomic-embed-text';
};

// EmbeddingGemma is trained with task prefixes for retrieval (query vs document); nomic's existing index was built
// without prefixes, so it keeps none (changing that would silently change its vector space).
const MODEL_PREFIXES = [{ match: /embeddinggemma/i, query: 'task: search result | query: ', document: 'title: none | text: ' }];

export function embeddingPrefixes(model) {
  if (String(process.env.EMBEDDING_PREFIXES || 'auto').toLowerCase() === 'off') return { query: '', document: '' };
  const hit = MODEL_PREFIXES.find((p) => p.match.test(String(model || '')));
  return hit ? { query: hit.query, document: hit.document } : { query: '', document: '' };
}

/** A space for a model: its prefixes, a stable signature and its table name. */
export function embeddingSpace(model = activeEmbeddingModel()) {
  const prefixes = embeddingPrefixes(model);
  const signature = `${normalize(model)}|q=${prefixes.query}|d=${prefixes.document}`;
  const legacy = sameEmbeddingModel(model, legacyEmbeddingModel()) && !prefixes.query && !prefixes.document;
  return { model, prefixes, signature, table: legacy ? LEGACY_TABLE : spaceTable(model, signature), legacy };
}

/** The dedicated table of a non-legacy space: document_chunks__<model>_<signature hash>. */
export function spaceTable(model, signature) {
  const slug = normalize(model).replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'model';
  const hash = createHash('sha256').update(signature).digest('hex').slice(0, 8);
  return `${TABLE_PREFIX}__${slug}_${hash}`;
}

/** The legacy table's space (it has no manifest entry when it predates this module). */
export const legacySpace = () => ({ ...embeddingSpace(legacyEmbeddingModel()), table: LEGACY_TABLE, legacy: true, prefixes: { query: '', document: '' } });

export const isChunkTable = (name) => name === LEGACY_TABLE || String(name).startsWith(`${TABLE_PREFIX}__`);

export const autoReindexEnabled = () => String(process.env.EMBEDDING_AUTO_REINDEX || 'on').toLowerCase() !== 'off';

export const withDocumentPrefix = (space, texts) => texts.map((t) => `${space.prefixes.document}${t}`);
export const withQueryPrefix = (space, text) => `${space.prefixes.query}${text}`;
