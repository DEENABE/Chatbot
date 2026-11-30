import fs from 'node:fs/promises';
import path from 'node:path';
import JSZip from 'jszip';
import { DocIntelError } from './errors.js';

/**
 * PowerPoint (.pptx) and markup (.html / .xml) text for the DocumentParser.
 * The container was already checked by validateFile (entry count, expanded size,
 * compression ratio, unsafe paths), so the slides can be read in memory here.
 */

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

export function decodeEntities(text) {
  return String(text).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code) => {
    if (code[0] === '#') {
      const n = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : Number(code.slice(1));
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : whole;
    }
    return ENTITIES[code.toLowerCase()] ?? whole;
  });
}

const paragraphText = (xml) =>
  decodeEntities(
    [...xml.matchAll(/<a:(?:t|fld)\b[^>]*>([\s\S]*?)<\/a:(?:t|fld)>|<a:br\b[^>]*\/>/g)]
      .map((m) => (m[0].startsWith('<a:br') ? '\n' : m[1].replace(/<[^>]+>/g, '')))
      .join(''),
  )
    .replace(/[ \t]+/g, ' ')
    .trim();

const paragraphs = (xml) =>
  [...xml.matchAll(/<a:p\b[\s\S]*?<\/a:p>/g)].map((m) => paragraphText(m[0])).filter(Boolean);

function tableBlock(xml) {
  const rows = [...xml.matchAll(/<a:tr\b[\s\S]*?<\/a:tr>/g)].map((r) =>
    [...r[0].matchAll(/<a:tc\b[\s\S]*?<\/a:tc>/g)].map((c) => paragraphs(c[0]).join(' ')),
  );
  if (!rows.length) return null;
  const width = Math.max(...rows.map((r) => r.length));
  const pad = (r) => [...r, ...Array(width - r.length).fill('')];
  return { type: 'table', columns: pad(rows[0]), rows: rows.slice(1).map(pad) };
}

function relsMap(xml) {
  const map = new Map();
  for (const m of String(xml || '').matchAll(/<Relationship\b[^>]*>/g)) {
    const id = m[0].match(/\bId="([^"]+)"/)?.[1];
    const target = m[0].match(/\bTarget="([^"]+)"/)?.[1];
    const type = m[0].match(/\bType="([^"]+)"/)?.[1] || '';
    if (id && target) map.set(id, { target, type });
  }
  return map;
}

/** Resolves a relationship target ("../notesSlides/notesSlide1.xml") against its part's folder. */
const resolvePart = (from, target) =>
  path.posix.normalize(path.posix.join(path.posix.dirname(from), target)).replace(/^\/+/, '');

/** Slide part names in presentation order (falls back to slide number order). */
async function slideOrder(zip) {
  const names = Object.keys(zip.files)
    .filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
    .sort((a, b) => Number(a.match(/(\d+)\.xml$/)[1]) - Number(b.match(/(\d+)\.xml$/)[1]));
  try {
    const presentation = await zip.file('ppt/presentation.xml')?.async('string');
    const rels = relsMap(await zip.file('ppt/_rels/presentation.xml.rels')?.async('string'));
    const ordered = [...String(presentation).matchAll(/<p:sldId\b[^>]*\br:id="([^"]+)"/g)]
      .map((m) => rels.get(m[1])?.target)
      .filter(Boolean)
      .map((t) => resolvePart('ppt/presentation.xml', t))
      .filter((n) => names.includes(n));
    if (ordered.length === names.length) return ordered;
  } catch {
    /* number order below */
  }
  return names;
}

/**
 * @returns {{ blocks, metadata: { slides, notes }, text }} one heading per slide
 *   ("Slide 3: Title"), its paragraphs and tables, then speaker notes.
 */
export async function parsePptx(filePath, warnings) {
  let zip;
  try {
    zip = await JSZip.loadAsync(await fs.readFile(filePath));
  } catch {
    throw new DocIntelError('CORRUPT_FILE', 'The presentation is damaged and could not be opened.');
  }
  const slides = await slideOrder(zip);
  if (!slides.length) throw new DocIntelError('EMPTY_DOCUMENT', 'The presentation has no slides.');
  const blocks = [];
  let notesCount = 0;
  const push = (block) => blocks.push({ ...block, index: blocks.length + 1 });
  for (const [i, part] of slides.entries()) {
    const xml = await zip.file(part).async('string');
    const shapes = [
      ...xml.matchAll(/<p:sp\b[\s\S]*?<\/p:sp>|<p:graphicFrame\b[\s\S]*?<\/p:graphicFrame>/g),
    ].map((m) => m[0]);
    let title = '';
    const body = [];
    for (const shape of shapes) {
      if (shape.startsWith('<p:graphicFrame')) {
        const table = tableBlock(shape);
        if (table) body.push(table);
        continue;
      }
      const lines = paragraphs(shape);
      if (!lines.length) continue;
      if (!title && /<p:ph\b[^>]*type="(?:title|ctrTitle)"/.test(shape)) title = lines.join(' ');
      else body.push({ type: 'paragraph', text: lines.join('\n') });
    }
    push({ type: 'heading', level: 2, text: `Slide ${i + 1}${title ? `: ${title}` : ''}` });
    for (const block of body) push(block);
    const rels = relsMap(
      await zip
        .file(part.replace(/slides\/(slide\d+\.xml)$/, 'slides/_rels/$1.rels'))
        ?.async('string'),
    );
    const notesRel = [...rels.values()].find((r) => /\/notesSlide$/.test(r.type));
    const notesXml =
      notesRel && (await zip.file(resolvePart(part, notesRel.target))?.async('string'));
    if (notesXml) {
      // The notes page repeats the slide image and number; only the body placeholder is notes text.
      const notes = [...notesXml.matchAll(/<p:sp\b[\s\S]*?<\/p:sp>/g)]
        .filter((m) => /<p:ph\b[^>]*type="body"/.test(m[0]))
        .flatMap((m) => paragraphs(m[0]));
      if (notes.length) {
        notesCount++;
        push({ type: 'paragraph', text: `Speaker notes: ${notes.join(' ')}` });
      }
    }
  }
  if (Object.keys(zip.files).some((n) => /^ppt\/media\//.test(n)))
    warnings.push(
      'Images in the presentation were not read; only slide text, tables and notes are used.',
    );
  const text = blocks
    .map((b) =>
      b.type === 'heading'
        ? `## ${b.text}`
        : b.type === 'table'
          ? [b.columns.join('\t'), ...b.rows.map((r) => r.join('\t'))].join('\n')
          : b.text,
    )
    .join('\n\n');
  return { blocks, metadata: { slides: slides.length, notes: notesCount }, text };
}

/** HTML / XML → readable text: scripts and styles dropped, headings kept as Markdown. */
export function markupToText(source, { html = true } = {}) {
  let text = String(source)
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
  if (html)
    text = text
      .replace(/<(script|style|noscript|template|svg)\b[\s\S]*?<\/\1\s*>/gi, ' ')
      .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1\s*>/gi, (_, n, inner) => {
        const heading = inner
          .replace(/<[^>]+>/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        return heading ? `\n\n${'#'.repeat(Math.min(3, Number(n)))} ${heading}\n\n` : '\n\n';
      })
      .replace(/<li\b[^>]*>/gi, '\n- ')
      .replace(/<(?:br|hr)\b[^>]*>/gi, '\n')
      .replace(
        /<\/(?:p|div|section|article|header|footer|table|ul|ol|blockquote|pre)\s*>/gi,
        '\n\n',
      )
      .replace(/<\/(?:tr|li|dt|dd)\s*>/gi, '\n')
      .replace(/<\/t[dh]\s*>/gi, '\t');
  else text = text.replace(/<\?[\s\S]*?\?>/g, ' ').replace(/<\/[^>]+>/g, '\n');
  return decodeEntities(text.replace(/<[^>]+>/g, ' '))
    .replace(/[ \t]+\n/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
