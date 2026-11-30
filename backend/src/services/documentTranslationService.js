import path from 'node:path';
import { config } from '../config.js';
import { ValidationError } from '../lib/validate.js';
import { AUTO, LANGUAGES, isKnownLanguage } from './languageRegistry.js';
import { detectLanguage } from './languageDetect.js';
import { translateSegments, TranslationError } from './translationService.js';
import { parseDocument } from '../docintel/parser.js';
import { documentBlocks } from '../docintel/conversion.js';
import { blocksToText, renderDocument, writeXlsx } from '../docintel/generation.js';
import { OUTPUT_MIME, safeFileName, withExtension } from '../docintel/formats.js';
import { DocIntelError } from '../docintel/errors.js';
import { display } from '../docintel/values.js';
import { pdfOcr } from '../docintel/runtime.js';
import { outputStore } from '../fileagent/runtime.js';
import { markdownToBlocks } from '../fileagent/documents.js';

export const TRANSLATE_OUTPUT_FORMATS = Object.freeze([
  'auto',
  'docx',
  'pdf',
  'xlsx',
  'pptx',
  'csv',
  'md',
  'txt',
  'html',
  'json',
]);

const SPREADSHEET_EXTS = new Set(['.xlsx', '.xlsm', '.xls', '.csv', '.tsv']);
const PRESENTATION_EXTS = new Set(['.pptx', '.ppt']);

const MAX_SPREADSHEET_ROWS_TO_TRANSLATE = Number(process.env.TRANSLATE_MAX_TABLE_ROWS || 1500);
const MAX_UNIQUE_SEGMENTS = Number(process.env.TRANSLATE_MAX_SEGMENTS || 2500);

function baseNameOf(filename) {
  const safe = safeFileName(filename || 'document');
  const ext = path.extname(safe);
  return (ext ? safe.slice(0, -ext.length) : safe) || 'document';
}

function languageSlug(code) {
  return (LANGUAGES[code]?.label || code).replace(/[^A-Za-z0-9]+/g, '');
}

/** Picks the best default downloadable format for a source document when user leaves outputFormat = 'auto'. */
export function resolveOutputFormat(requestedFormat, parsedDoc) {
  const req = String(requestedFormat || 'auto').toLowerCase().trim();
  if (req && req !== 'auto' && TRANSLATE_OUTPUT_FORMATS.includes(req)) {
    return req;
  }
  const ext = String(parsedDoc?.ext || '').toLowerCase();
  if (SPREADSHEET_EXTS.has(ext) && parsedDoc?.tables?.length) return 'xlsx';
  if (PRESENTATION_EXTS.has(ext)) return 'pptx';
  return 'docx';
}

function detectDocumentSourceLanguage(sampleText) {
  const text = String(sampleText || '');
  const primary = detectLanguage(text);
  if (primary.language) return primary;
  // Documents often have numbers, URLs, headers or code mixed in; retry on pure letters.
  const lettersOnly = text.replace(/[^A-Za-z\u0900-\u0D7F]+/g, ' ').trim();
  if (lettersOnly) {
    const retry = detectLanguage(lettersOnly);
    if (retry.language) return retry;
  }
  return primary;
}

function extractSampleText(parsedDoc) {
  const chunks = [];
  if (parsedDoc.text) chunks.push(parsedDoc.text.slice(0, 8000));
  if (!chunks.length && parsedDoc.tables?.length) {
    for (const t of parsedDoc.tables.slice(0, 3)) {
      chunks.push(t.columns.join(' '));
      for (const r of (t.rows || []).slice(0, 40)) {
        const vals = Array.isArray(r) ? r : r.values || [];
        chunks.push(vals.map(display).join(' '));
      }
    }
  }
  return chunks.join('\n').slice(0, 12000);
}

/**
 * Generates and stores a downloadable translated file in `outputStore`.
 * If PDF generation fails because no browser/LibreOffice is installed, gracefully falls back
 * to Word (.docx) + HTML so the user never loses their completed translation.
 */
export async function generateTranslatedDocument({
  userId,
  title,
  translatedText = '',
  blocks = null,
  sheets = null,
  format = 'docx',
  targetLanguage,
  sourceFileName = 'translation',
  outputs = outputStore,
  signal,
}) {
  const fmt = String(format || 'docx').toLowerCase().trim();
  if (!TRANSLATE_OUTPUT_FORMATS.includes(fmt) || fmt === 'auto') {
    throw new ValidationError(`Unsupported output format: ${format}`);
  }
  const langLabel = LANGUAGES[targetLanguage]?.label || targetLanguage || 'Translated';
  const langTag = languageSlug(targetLanguage || 'Translated');
  const fileBase = `${baseNameOf(sourceFileName)}-${langTag}`;
  const docTitle = String(title || `${baseNameOf(sourceFileName)} (${langLabel})`).trim();
  const effectiveBlocks =
    Array.isArray(blocks) && blocks.length
      ? blocks
      : markdownToBlocks(String(translatedText || ''));

  const generated = [];
  const notes = [];

  const saveFile = async (ext, buffer, extraNotes = []) => {
    const name = withExtension(fileBase, ext);
    const mime = OUTPUT_MIME[ext] || 'application/octet-stream';
    const saved = await outputs.save(userId, name, buffer, mime, {
      translator: true,
      targetLanguage,
    });
    generated.push({
      id: saved.id,
      name: saved.name,
      size: saved.size,
      format: ext,
      mime: saved.mime,
    });
    notes.push(...extraNotes);
  };

  if (fmt === 'xlsx' || fmt === 'csv') {
    const hasSheets = Array.isArray(sheets) && sheets.length > 0;
    const tableBlocks = effectiveBlocks.filter((b) => b.type === 'table');
    if (hasSheets || tableBlocks.length) {
      const sheetSpec = hasSheets
        ? sheets
        : tableBlocks.map((b, i) => ({
            name: b.name || `Table ${i + 1}`,
            columns: b.columns,
            rows: b.rows,
          }));
      if (fmt === 'xlsx') {
        const { buffer } = await writeXlsx({ sheets: sheetSpec });
        await saveFile('xlsx', buffer);
      } else {
        const rendered = await renderDocument('csv', { title: docTitle, sheets: sheetSpec });
        await saveFile('csv', rendered.buffer, rendered.notes);
      }
      return { outputs: generated, notes };
    }
    // Text-only doc requested as XLSX/CSV: put paragraphs into a single clean column table.
    const rows = effectiveBlocks
      .map((b) =>
        b.type === 'bullets' || b.type === 'numbered'
          ? (b.items || []).join('\n')
          : String(b.text || ''),
      )
      .filter((s) => s.trim())
      .map((text, idx) => [idx + 1, text]);
    const fallbackSheets = [{ name: langTag.slice(0, 31) || 'Translated', columns: ['Section', 'Translated Text'], rows }];
    const rendered = await renderDocument(fmt, { title: docTitle, sheets: fallbackSheets });
    await saveFile(fmt, rendered.buffer, rendered.notes);
    return { outputs: generated, notes };
  }

  if (fmt === 'pdf') {
    try {
      const rendered = await renderDocument(
        'pdf',
        { title: docTitle, blocks: effectiveBlocks, header: docTitle },
        { signal },
      );
      await saveFile('pdf', rendered.buffer, rendered.notes);
      return { outputs: generated, notes };
    } catch (error) {
      if (signal?.aborted) throw error;
      // Graceful fallback if Edge/Chrome/LibreOffice are absent on the PC.
      const docx = await renderDocument('docx', {
        title: docTitle,
        blocks: effectiveBlocks,
        header: docTitle,
      });
      await saveFile('docx', docx.buffer, [
        `PDF converter was unavailable (${error.message}). Generated a Word (.docx) document instead.`,
      ]);
      return { outputs: generated, notes };
    }
  }

  if (fmt === 'json') {
    const payload = {
      fileName: sourceFileName,
      targetLanguage,
      languageLabel: langLabel,
      title: docTitle,
      text: translatedText || blocksToText({ title: docTitle, blocks: effectiveBlocks }),
      ...(Array.isArray(sheets) && sheets.length
        ? {
            sheets: sheets.map((s) => ({
              name: s.name,
              columns: s.columns,
              rows: s.rows,
            })),
          }
        : {}),
      blocks: effectiveBlocks,
    };
    const rendered = await renderDocument('json', { title: docTitle, data: payload });
    await saveFile('json', rendered.buffer, rendered.notes);
    return { outputs: generated, notes };
  }

  const rendered = await renderDocument(fmt, {
    title: docTitle,
    blocks: effectiveBlocks,
    header: docTitle,
  });
  await saveFile(fmt, rendered.buffer, rendered.notes);
  return { outputs: generated, notes };
}

/**
 * Translates an already-parsed Document Intelligence document, preserving structure
 * (headings, paragraphs, lists, slides, and spreadsheet/document tables), and generates
 * downloadable translated document(s) in `outputStore`.
 */
export async function translateParsedDocument({
  parsedDoc,
  sourceLanguage = AUTO,
  targetLanguage,
  outputFormat = 'auto',
  userId,
  signal,
  onProgress,
  outputs = outputStore,
  translateFn = null,
}) {
  if (!isKnownLanguage(targetLanguage)) {
    throw new ValidationError('Select a supported target language.');
  }

  const sampleText = extractSampleText(parsedDoc);
  const totalChars = (parsedDoc.text || '').length || sampleText.length;
  if (!sampleText.trim()) {
    throw new ValidationError(
      `No readable text was found in "${parsedDoc.name}". If it is a scanned PDF, ensure OCR is available.`,
    );
  }
  const maxDocChars = config.translate.docMaxChars || 250_000;
  if (totalChars > maxDocChars) {
    throw new ValidationError(
      `"${parsedDoc.name}" has ${totalChars.toLocaleString()} characters, exceeding the ${maxDocChars.toLocaleString()}-character document translation limit.`,
    );
  }

  let resolvedSource = sourceLanguage;
  if (sourceLanguage === AUTO) {
    const detected = detectDocumentSourceLanguage(sampleText);
    if (!detected.language) {
      throw new ValidationError(
        'Could not confidently detect the document language. Please choose the "From" language manually.',
      );
    }
    resolvedSource = detected.language;
  } else if (!isKnownLanguage(sourceLanguage)) {
    throw new ValidationError('Select a supported source language.');
  }

  const warnings = [...(parsedDoc.warnings || [])];
  const sameLanguage = resolvedSource === targetLanguage;
  const resolvedFormat = resolveOutputFormat(outputFormat, parsedDoc);
  const langLabel = LANGUAGES[targetLanguage]?.label || targetLanguage;
  const sourceLabel = LANGUAGES[resolvedSource]?.label || resolvedSource;

  const isSpreadsheet =
    SPREADSHEET_EXTS.has(String(parsedDoc.ext || '').toLowerCase()) &&
    Array.isArray(parsedDoc.tables) &&
    parsedDoc.tables.length > 0;

  let translatedBlocks = [];
  let translatedSheets = null;
  let engine = sameLanguage ? 'noop' : 'indictrans2';
  let translatedSegmentsCount = 0;

  if (isSpreadsheet) {
    // Collect sheet titles, column headers, and cell text values.
    const segments = [];
    const sheetRefs = [];
    let truncatedRows = false;

    for (const table of parsedDoc.tables) {
      const nameIdx = segments.length;
      segments.push(String(table.name || 'Sheet'));
      const colIndices = (table.columns || []).map((col) => {
        const idx = segments.length;
        segments.push(String(col ?? ''));
        return idx;
      });
      const rows = (table.rows || []).slice(0, MAX_SPREADSHEET_ROWS_TO_TRANSLATE);
      if ((table.rows || []).length > MAX_SPREADSHEET_ROWS_TO_TRANSLATE) truncatedRows = true;

      const rowSpecs = rows.map((row) => {
        const vals = Array.isArray(row) ? row : row.values || [];
        return vals.map((cell) => {
          if (typeof cell === 'string' && cell.trim()) {
            const idx = segments.length;
            segments.push(cell);
            return { type: 'seg', idx };
          }
          return { type: 'raw', value: cell };
        });
      });
      sheetRefs.push({ nameIdx, colIndices, rowSpecs });
    }

    if (truncatedRows) {
      warnings.push(
        `Large spreadsheet: translated the first ${MAX_SPREADSHEET_ROWS_TO_TRANSLATE.toLocaleString()} rows per sheet.`,
      );
    }

    let outSegs = segments;
    if (!sameLanguage) {
      const uniqueCount = new Set(segments.map((s) => s.trim()).filter(Boolean)).size;
      if (uniqueCount > MAX_UNIQUE_SEGMENTS) {
        throw new ValidationError(
          `This spreadsheet has too many unique text cells (${uniqueCount.toLocaleString()} > ${MAX_UNIQUE_SEGMENTS.toLocaleString()}) to translate in one pass. Split it into smaller sheets and try again.`,
        );
      }
      const res = await translateSegments({
        segments,
        sourceLanguage: resolvedSource,
        targetLanguage,
        userId,
        signal,
        translateFn,
        onProgress: ({ completed, total }) =>
          onProgress?.({
            stage: 'translating',
            completed,
            total,
            percent: total ? Math.round((completed / total) * 100) : 100,
            text: `Translating spreadsheet text (${completed}/${total})…`,
          }),
      });
      outSegs = res.translations;
      engine = res.engine;
      translatedSegmentsCount = uniqueCount;
    } else {
      warnings.push(
        `Source document is already in ${langLabel}; preserved content and generated the ${resolvedFormat.toUpperCase()} document.`,
      );
    }

    translatedSheets = sheetRefs.map((ref) => ({
      name: outSegs[ref.nameIdx] || 'Sheet',
      columns: ref.colIndices.map((idx) => outSegs[idx] ?? ''),
      rows: ref.rowSpecs.map((row) =>
        row.map((cell) => (cell.type === 'seg' ? (outSegs[cell.idx] ?? '') : cell.value)),
      ),
    }));

    translatedBlocks = translatedSheets.flatMap((sheet) => [
      ...(translatedSheets.length > 1 ? [{ type: 'heading', level: 2, text: sheet.name }] : []),
      {
        type: 'table',
        name: sheet.name,
        columns: sheet.columns,
        rows: sheet.rows.map((r) => r.map(display)),
      },
    ]);
  } else {
    // Rich block document (PDF, DOCX, DOC, PPTX, TXT, MD, HTML, RTF, XML, JSON, YAML, LOG).
    const sourceBlocks = documentBlocks(parsedDoc);
    const segments = [];
    const blockMap = sourceBlocks.map((block) => {
      if (block.type === 'heading' || block.type === 'paragraph' || block.type === 'callout') {
        const idx = segments.length;
        segments.push(String(block.text || ''));
        return { ...block, _segIdx: idx };
      }
      if (block.type === 'bullets' || block.type === 'numbered') {
        const itemIndices = (block.items || []).map((item) => {
          const idx = segments.length;
          segments.push(String(item || ''));
          return idx;
        });
        return { ...block, _itemIndices: itemIndices };
      }
      if (block.type === 'table') {
        const colIndices = (block.columns || []).map((col) => {
          const idx = segments.length;
          segments.push(String(col ?? ''));
          return idx;
        });
        const rowIndices = (block.rows || []).slice(0, MAX_SPREADSHEET_ROWS_TO_TRANSLATE).map((row) =>
          (Array.isArray(row) ? row : []).map((cell) => {
            const idx = segments.length;
            segments.push(String(cell ?? ''));
            return idx;
          }),
        );
        return { ...block, _colIndices: colIndices, _rowIndices: rowIndices };
      }
      return block;
    });

    let outSegs = segments;
    if (!sameLanguage) {
      const uniqueCount = new Set(segments.map((s) => s.trim()).filter(Boolean)).size;
      if (uniqueCount > MAX_UNIQUE_SEGMENTS) {
        throw new ValidationError(
          `This document has too many sections (${uniqueCount.toLocaleString()} > ${MAX_UNIQUE_SEGMENTS.toLocaleString()}) for a single translation pass. Split it into smaller parts.`,
        );
      }
      const res = await translateSegments({
        segments,
        sourceLanguage: resolvedSource,
        targetLanguage,
        userId,
        signal,
        translateFn,
        onProgress: ({ completed, total }) =>
          onProgress?.({
            stage: 'translating',
            completed,
            total,
            percent: total ? Math.round((completed / total) * 100) : 100,
            text: `Translating section ${completed} of ${total}…`,
          }),
      });
      outSegs = res.translations;
      engine = res.engine;
      translatedSegmentsCount = uniqueCount;
    } else {
      warnings.push(
        `Source document is already in ${langLabel}; preserved content and generated the ${resolvedFormat.toUpperCase()} document.`,
      );
    }

    translatedBlocks = blockMap.map((block) => {
      if (block._segIdx !== undefined) {
        const { _segIdx, ...rest } = block;
        return { ...rest, text: outSegs[_segIdx] ?? block.text };
      }
      if (block._itemIndices) {
        const { _itemIndices, ...rest } = block;
        return { ...rest, items: _itemIndices.map((i) => outSegs[i] ?? '') };
      }
      if (block._colIndices) {
        const { _colIndices, _rowIndices, ...rest } = block;
        return {
          ...rest,
          columns: _colIndices.map((i) => outSegs[i] ?? ''),
          rows: _rowIndices.map((row) => row.map((i) => outSegs[i] ?? '')),
        };
      }
      return block;
    });
  }

  const docTitle = `${baseNameOf(parsedDoc.name)} (${langLabel})`;
  const translatedMarkdown = blocksToText(
    { title: '', blocks: translatedBlocks },
    { markdown: true },
  ).trim();
  const translatedText = blocksToText(
    { title: '', blocks: translatedBlocks },
    { markdown: false },
  ).trim();

  onProgress?.({
    stage: 'generating',
    completed: 1,
    total: 1,
    percent: 100,
    text: `Generating translated ${resolvedFormat.toUpperCase()} document…`,
  });

  const { outputs: generatedFiles, notes } = await generateTranslatedDocument({
    userId,
    title: docTitle,
    translatedText: translatedMarkdown,
    blocks: translatedBlocks,
    sheets: translatedSheets,
    format: resolvedFormat,
    targetLanguage,
    sourceFileName: parsedDoc.name,
    outputs,
    signal,
  });

  if (notes.length) warnings.push(...notes);

  return {
    fileName: parsedDoc.name,
    title: docTitle,
    sourceLanguage: resolvedSource,
    sourceLanguageLabel: sourceLabel,
    targetLanguage,
    targetLanguageLabel: langLabel,
    engine,
    outputFormat: generatedFiles[0]?.format || resolvedFormat,
    translatedMarkdown,
    translatedText,
    originalPreview: sampleText.slice(0, 4000),
    blocks: translatedBlocks,
    sheets: translatedSheets,
    outputs: generatedFiles,
    warnings,
    stats: {
      sourceChars: totalChars,
      translatedChars: translatedText.length,
      sections: translatedBlocks.length,
      tables: translatedSheets?.length || translatedBlocks.filter((b) => b.type === 'table').length,
      translatedSegments: translatedSegmentsCount,
    },
  };
}

/**
 * End-to-end document upload translation: validates & parses an uploaded file on disk
 * (using the full Document Intelligence parser + scanned-PDF OCR), translates it, and
 * generates the downloadable translated document.
 */
export async function translateUploadedFile({
  filePath,
  originalName,
  mimeType = '',
  sourceLanguage = AUTO,
  targetLanguage,
  outputFormat = 'auto',
  userId,
  signal,
  onProgress,
  outputs = outputStore,
  translateFn = null,
}) {
  onProgress?.({
    stage: 'parsing',
    completed: 0,
    total: 1,
    percent: 5,
    text: `Reading ${originalName}…`,
  });

  let parsedDoc;
  try {
    parsedDoc = await parseDocument(filePath, originalName, {
      mime: mimeType,
      ocr: pdfOcr,
      signal,
    });
  } catch (error) {
    if (error instanceof DocIntelError) {
      throw new ValidationError(error.message);
    }
    throw error;
  }

  try {
    return await translateParsedDocument({
      parsedDoc,
      sourceLanguage,
      targetLanguage,
      outputFormat,
      userId,
      signal,
      onProgress,
      outputs,
      translateFn,
    });
  } catch (error) {
    if (error instanceof TranslationError || error instanceof ValidationError) throw error;
    if (error instanceof DocIntelError) throw new ValidationError(error.message);
    throw error;
  }
}
