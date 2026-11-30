// Bounds worst-case embedding calls per document (Phase 5: chunking/
// embedding resource exhaustion) — indexChunks() embeds every chunk it's
// given with no cap of its own, so an unbounded chunk count from one
// malicious/pathological upload becomes unbounded, serialized Ollama load.
// ~1.8M characters of extractable text at the default chunk size — far
// beyond any legitimate single document this app expects to index.
export const MAX_CHUNKS = 2000;
// Keyword search (SQLite FTS5) keeps every chunk; only MAX_CHUNKS of them are embedded.
// ~36M characters of text — the hard ceiling for one document.
export const MAX_STORED_CHUNKS = 40_000;

/** `max` indexes spread evenly over 0…count-1 (first and last included). */
export function sampleEvenly(count, max) {
  if (count <= max) return Array.from({ length: count }, (_, i) => i);
  if (max <= 1) return [0];
  return Array.from({ length: max }, (_, i) => Math.round((i * (count - 1)) / (max - 1)));
}

export function chunkText(text, { size = 900, overlap = 140 } = {}) {
  if (
    !Number.isInteger(size) ||
    size < 32 ||
    !Number.isInteger(overlap) ||
    overlap < 0 ||
    overlap >= size
  ) {
    throw new RangeError('Chunk size and overlap are invalid.');
  }
  const clean = text
    .replace(/\r/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!clean) return [];

  const paragraphs = clean.split(/\n\n+/);
  const chunks = [];
  let current = '';

  const flush = () => {
    if (!current.trim()) return;
    chunks.push(current.trim());
    current = current.slice(Math.max(0, current.length - overlap));
  };

  for (const paragraph of paragraphs) {
    if (paragraph.length > size) {
      const sentences = paragraph.match(/[^.!?]+[.!?]+|[^.!?]+$/g) || [paragraph];
      for (const sentence of sentences) {
        if (current.length + sentence.length > size) flush();
        current += `${current ? ' ' : ''}${sentence.trim()}`;
      }
    } else {
      if (current.length + paragraph.length + 2 > size) flush();
      current += `${current ? '\n\n' : ''}${paragraph}`;
    }
  }
  if (current.trim() && chunks.at(-1) !== current.trim()) chunks.push(current.trim());
  const bounded = chunks.flatMap((chunk) => {
    if (chunk.length <= size) return [chunk];
    const parts = [];
    for (let start = 0; start < chunk.length; start += size - overlap) {
      parts.push(chunk.slice(start, start + size).trim());
      if (start + size >= chunk.length) break;
    }
    return parts;
  });
  return bounded.filter(Boolean);
}
