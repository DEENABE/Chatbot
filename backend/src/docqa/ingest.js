// Turns one uploaded file into { text, chunks, tables } ready for indexing.
//   XLSX / CSV → tables (every row kept) + self-describing row chunks
//   DOCX       → text chunks + any tables inside the document
//   PDF        → page-tagged chunks ("[Page 3] ...") so answers can cite pages
//   TXT / MD   → text chunks
//   PPTX       → slide-tagged chunks ("[Slide 3] ..."); HTML/XML/LOG/YAML → text chunks
import fs from 'node:fs/promises';
import path from 'node:path';
import pdf from 'pdf-parse';
import { chunkText } from '../lib/chunkText.js';
import { chunkDocument, estimateTokens } from '../lib/chunking/index.js';
import { ValidationError } from '../lib/validate.js';
import {
  assertFileContentMatchesExtension,
  extractDocument,
  isDocIntelOnlyFormat,
} from '../services/documentService.js';
import {
  buildTable,
  formatValue,
  parseDocxTables,
  parseSpreadsheet,
  tableToChunks,
} from './tableParser.js';
import { parseDocument } from '../docintel/parser.js';
import { DocIntelError } from '../docintel/errors.js';
import { pdfOcr } from '../docintel/runtime.js';
import {
  DOCUMENT_PROFILES,
  chunkWithProfile,
  detectDocumentProfile,
} from './ragflowProfiles.js';

/** XLSM / XLS / TSV / JSON / DOC (and OCR for scanned PDFs) through the Document Intelligence parser. */
async function prepareWithDocIntel(file, { ocr } = {}) {
  let doc;
  try {
    doc = await parseDocument(file.path, file.originalname, { mime: file.mimetype, ocr });
  } catch (error) {
    if (error instanceof DocIntelError) throw new ValidationError(error.message);
    throw error;
  }
  const name = file.originalname;
  const tables = doc.tables
    .map((t) => buildTable(t.name, [t.columns, ...t.rows.map((r) => r.values.map(formatValue))]))
    .filter(Boolean);
  if (doc.metadata?.slides) {
    // One chunk group per slide so answers can cite "slide 3".
    const chunks = [];
    let slide = 0;
    let buffer = [];
    const flush = () => {
      for (const chunk of chunkText(buffer.join('\n\n'))) chunks.push(`[Slide ${slide}] ${chunk}`);
      buffer = [];
    };
    for (const block of doc.blocks) {
      const heading = block.type === 'heading' && String(block.text).match(/^Slide (\d+)/);
      if (heading) {
        if (buffer.length) flush();
        slide = Number(heading[1]);
      }
      buffer.push(
        block.type === 'table'
          ? [block.columns.join(' | '), ...block.rows.map((r) => r.join(' | '))].join('\n')
          : block.text,
      );
    }
    if (buffer.length) flush();
    return { text: doc.text, chunks, tables: [], warnings: doc.warnings };
  }
  if (doc.pages) {
    const chunks = [];
    doc.pages.forEach((p) => {
      for (const chunk of chunkText(p.text || '')) chunks.push(`[Page ${p.number}] ${chunk}`);
    });
    return {
      text: doc.pages.map((p) => p.text).join('\n\n'),
      chunks,
      tables: [],
      warnings: doc.warnings,
    };
  }
  const profile = detectDocumentProfile({
    filename: name,
    text: doc.text,
    blocks: doc.blocks,
    tables,
    metadata: doc.metadata,
  });
  const specializedProfile = [
    DOCUMENT_PROFILES.QA,
    DOCUMENT_PROFILES.LAWS,
    DOCUMENT_PROFILES.RESUME,
    DOCUMENT_PROFILES.PAPER,
  ].includes(profile);
  const textChunks = specializedProfile
    ? chunkWithProfile({ name, text: doc.text, blocks: doc.blocks, tables, metadata: doc.metadata, profile }).chunks
    : chunkText(doc.text);
  const chunks =
    tables.length && doc.kind !== 'word'
      ? tables.flatMap((t) => tableToChunks(name, t))
      : [...textChunks, ...tables.flatMap((t) => tableToChunks(name, t))];
  return { text: doc.text, chunks, tables, profile, warnings: doc.warnings };
}

async function extractPdfPages(filePath) {
  const pages = [];
  // Same text assembly as pdf-parse's default renderer, but kept per page.
  const pagerender = async (pageData) => {
    const content = await pageData.getTextContent({
      normalizeWhitespace: false,
      disableCombineTextItems: false,
    });
    let lastY;
    let text = '';
    for (const item of content.items) {
      if (lastY === item.transform[5] || lastY === undefined) text += item.str;
      else text += `\n${item.str}`;
      lastY = item.transform[5];
    }
    pages.push(text);
    return text;
  };
  // pdf-parse's bundled PDF.js assumes TypedArray slice copies bytes. Node
  // Buffer.slice returns a shared view; that corrupts xref processing on
  // current Node/Electron runtimes and reports "bad XRef entry" for valid PDFs.
  const bytes = Uint8Array.from(await fs.readFile(filePath));
  const result = await pdf(bytes, { pagerender });
  return pages.length ? pages : [result.text || ''];
}

function finalizePrepared(result, { name, tables: passedTables = [], options = {} }) {
  const tables = passedTables?.length ? passedTables : result.tables || [];
  const { text = '', profile, pages = [], blocks = [] } = result;
  const requestedStrategy = options.chunkStrategy;
  const hasExplicitStrategy =
    requestedStrategy && String(requestedStrategy).trim().toLowerCase() !== 'auto';

  if (hasExplicitStrategy || options.chunkSize || options.chunkOverlap) {
    const chunked = chunkDocument(
      { name, text, tables, pages, blocks },
      {
        strategy: hasExplicitStrategy ? requestedStrategy : 'recursive',
        chunkSize: options.chunkSize,
        chunkOverlap: options.chunkOverlap,
        parentChunkSize: options.parentChunkSize,
        childChunkSize: options.childChunkSize,
        similarityThreshold: options.similarityThreshold,
        filename: name,
      },
    );
    return {
      ...result,
      chunks: chunked.plainChunks,
      chunkRecords: chunked.chunks,
      parentChunks: chunked.parentChunks,
      chunkStrategy: chunked.strategy,
      chunkStats: chunked.stats,
    };
  }

  // Legacy/auto mode: wrap plain chunks with basic metadata (pageNumber from [Page N], tokenCount)
  const existingChunks = Array.isArray(result.chunks) ? result.chunks : [];
  const chunkRecords = existingChunks.map((txt, idx) => {
    const clean = String(txt || '');
    const m = clean.match(/^\[Page\s+(\d+)\]/i);
    return {
      chunkIndex: idx,
      pageNumber: m ? Number(m[1]) : null,
      chunkType: tables.length && idx >= existingChunks.length - tables.length ? 'table' : 'text',
      chunkStrategy: profile && ['qa', 'laws', 'resume', 'paper'].includes(profile) ? `profile:${profile}` : 'auto',
      tokenCount: estimateTokens(clean),
      contentLength: clean.length,
      text: clean,
    };
  });
  return {
    ...result,
    chunkRecords,
    parentChunks: result.parentChunks || [],
    chunkStrategy: chunkRecords[0]?.chunkStrategy || 'auto',
  };
}

export async function prepareDocument(file, options = {}) {
  const extension = path.extname(file.originalname).toLowerCase();
  const name = file.originalname;
  if (isDocIntelOnlyFormat(name)) return finalizePrepared(await prepareWithDocIntel(file), { name, options });

  if (extension === '.xlsx' || extension === '.csv') {
    await assertFileContentMatchesExtension(file.path, extension);
    const tables = await parseSpreadsheet(file.path, extension);
    if (tables.length) {
      const chunks = tables.flatMap((table) => tableToChunks(name, table));
      return finalizePrepared(
        {
          text: chunks.join('\n\n'),
          chunks,
          tables,
        },
        { name, tables, options },
      );
    }
    // No tabular structure found (e.g. a notes-only sheet) → plain text.
    const text = await extractDocument(file);
    return finalizePrepared({ text, chunks: chunkText(text), tables: [] }, { name, options });
  }

  if (extension === '.pdf') {
    await assertFileContentMatchesExtension(file.path, extension);
    const pages = await extractPdfPages(file.path);
    const chunks = [];
    pages.forEach((pageText, index) => {
      for (const chunk of chunkText(pageText)) chunks.push(`[Page ${index + 1}] ${chunk}`);
    });
    const text = pages.join('\n\n');
    if (!text.trim()) {
      // Scanned / image-only PDF: local OCR (offline) when page images and language data are available.
      const ocrResult = await prepareWithDocIntel(file, { ocr: pdfOcr });
      if (ocrResult.text.trim()) return finalizePrepared(ocrResult, { name, options });
      throw new ValidationError(
        `No extractable text (scanned/image-only PDF). ${(ocrResult.warnings || []).find((w) => /scanned|OCR/i.test(w)) || ''}`.trim(),
      );
    }
    const profile = detectDocumentProfile({ filename: name, text });
    return finalizePrepared(
      {
        text,
        chunks,
        tables: [],
        profile,
        pages: pages.map((pText, idx) => ({ pageNumber: idx + 1, text: pText })),
      },
      { name, options },
    );
  }

  if (extension === '.docx') {
    const text = await extractDocument(file);
    let tables = [];
    try {
      tables = await parseDocxTables(file.path);
    } catch (error) {
      console.error(`[docqa] ${name}: table extraction failed:`, error.message);
    }
    const profile = detectDocumentProfile({ filename: name, text, tables });
    const specialized = [
      DOCUMENT_PROFILES.QA,
      DOCUMENT_PROFILES.LAWS,
      DOCUMENT_PROFILES.RESUME,
      DOCUMENT_PROFILES.PAPER,
    ].includes(profile);
    const proseChunks = specialized
      ? chunkWithProfile({ name, text, tables, profile }).chunks
      : chunkText(text);
    const chunks = [...proseChunks, ...tables.flatMap((table) => tableToChunks(name, table))];
    return finalizePrepared({ text, chunks, tables, profile }, { name, tables, options });
  }

  const text = await extractDocument(file);
  const profile = detectDocumentProfile({ filename: name, text });
  const specialized = [
    DOCUMENT_PROFILES.QA,
    DOCUMENT_PROFILES.LAWS,
    DOCUMENT_PROFILES.RESUME,
    DOCUMENT_PROFILES.PAPER,
  ].includes(profile);
  const chunks = specialized
    ? chunkWithProfile({ name, text, profile }).chunks
    : chunkText(text);
  return finalizePrepared({ text, chunks, tables: [], profile }, { name, options });
}
