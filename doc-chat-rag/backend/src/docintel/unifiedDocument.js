import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { toDoclingDocument } from './doclingDocument.js';

/**
 * Build canonical UnifiedDocument v2.0 envelope combining native Chanakya parsing
 * with optional enriched Python worker extraction (bounding boxes, margins,
 * hyperlinks, formulas, merged cells, hidden sheets/rows, slide notes, statistics).
 */
export function buildUnifiedDocument({ parsed = {}, pyResult = null, fileInfo = {}, scope = {} } = {}) {
  const filename = fileInfo.originalFilename || parsed.name || 'document';
  const ext = (
    fileInfo.fileType ||
    parsed.ext ||
    path.extname(filename).replace(/^\./, '') ||
    'unknown'
  ).toLowerCase();

  const documentId = scope.documentId || `doc_${randomUUID()}`;
  const versionId = scope.versionId || `ver_${randomUUID()}`;
  const versionNumber = Number(scope.versionNumber) || 1;
  const nowIso = new Date().toISOString();

  // Merge pages (preserve native PDF page text/OCR alongside Python bbox/margin metadata)
  const pyPagesByNo = new Map(
    Array.isArray(pyResult?.pages) ? pyResult.pages.map((p) => [p.pageNumber, p]) : [],
  );
  const basePages = Array.isArray(parsed.pages) ? parsed.pages : [];
  const mergedPages = [];

  if (basePages.length > 0 || pyPagesByNo.size > 0) {
    const maxPage = Math.max(
      basePages.length,
      pyPagesByNo.size > 0 ? Math.max(...pyPagesByNo.keys()) : 0,
    );
    for (let idx = 1; idx <= maxPage; idx += 1) {
      const np = basePages.find((p) => (p.pageNumber ?? p.number) === idx) || basePages[idx - 1] || {};
      const pp = pyPagesByNo.get(idx) || {};
      const text = (pp.text && pp.text.length > (np.text || '').length ? pp.text : np.text || pp.text) || '';
      mergedPages.push({
        pageNumber: idx,
        width: pp.width || np.width || null,
        height: pp.height || np.height || null,
        isScanned: Boolean(pp.isScanned ?? np.ocr?.applied),
        ocrApplied: Boolean(pp.ocrApplied || np.ocr?.applied),
        ocrConfidence: pp.ocrConfidence ?? np.ocr?.confidence ?? null,
        header: pp.header || null,
        footer: pp.footer || null,
        imageCount: pp.imageCount ?? 0,
        text,
      });
    }
  } else if (Array.isArray(parsed.slides) && parsed.slides.length > 0) {
    for (const slide of parsed.slides) {
      mergedPages.push({
        pageNumber: slide.slideNumber,
        width: null,
        height: null,
        isScanned: false,
        ocrApplied: false,
        ocrConfidence: null,
        header: slide.title || null,
        footer: slide.notes ? `Notes: ${slide.notes.slice(0, 120)}` : null,
        imageCount: 0,
        text: slide.text || '',
      });
    }
  }

  // Prefer Python structural elements if populated; otherwise project parsed blocks/tables via Docling IR
  let elements = [];
  if (Array.isArray(pyResult?.elements) && pyResult.elements.length > 0) {
    let activeHierarchy = [];
    elements = pyResult.elements.map((el, i) => {
      if (el.type === 'heading') {
        const level = Number(el.level) || 1;
        activeHierarchy = [...activeHierarchy.slice(0, level - 1), el.text];
      }
      return {
        elementId: el.elementId || `el_${i + 1}`,
        type: el.type || 'paragraph',
        level: el.level ?? null,
        pageNumber: el.pageNumber || 1,
        sectionHierarchy: [...activeHierarchy],
        readingOrder: el.readingOrder ?? i + 1,
        bbox: el.bbox || null,
        text: el.text || '',
        data: el.data || null,
      };
    });
  } else {
    const docling = toDoclingDocument({
      documentId,
      name: filename,
      kind: parsed.kind || ext,
      text: parsed.text || '',
      blocks: parsed.blocks || [],
      tables: parsed.tables || [],
      pages: parsed.pages || [],
      slides: parsed.slides || [],
      sections: parsed.sections || [],
    });
    elements = (docling.texts || []).map((t, i) => ({
      elementId: t.self_ref || `el_${i + 1}`,
      type:
        t.label === 'section_header' || t.label === 'title'
          ? 'heading'
          : t.label || 'paragraph',
      level: t.level ?? null,
      pageNumber: t.prov?.[0]?.page_no || 1,
      sectionHierarchy: t.headings || [],
      readingOrder: i + 1,
      bbox: t.prov?.[0]?.bbox || null,
      text: t.text || '',
      data: null,
    }));
  }

  const tables =
    Array.isArray(parsed.tables) && parsed.tables.length > 0
      ? parsed.tables
      : Array.isArray(pyResult?.tables)
        ? pyResult.tables
        : [];

  const figures = Array.isArray(pyResult?.figures) ? pyResult.figures : [];
  const images =
    Array.isArray(pyResult?.images) && pyResult.images.length > 0
      ? pyResult.images
      : Array.isArray(parsed.images)
        ? parsed.images
        : [];

  const sections =
    Array.isArray(parsed.sections) && parsed.sections.length > 0
      ? parsed.sections
      : Array.isArray(pyResult?.sections)
        ? pyResult.sections
        : elements
            .filter((e) => e.type === 'heading')
            .map((e, idx) => ({
              id: `sec_${idx + 1}`,
              title: e.text,
              level: e.level || 1,
              pageNumber: e.pageNumber || 1,
            }));

  const extractionMethod = pyResult?.extractionMethod && pyResult.extractionMethod !== 'unavailable'
    ? pyResult.extractionMethod
    : parsed.extractionMethod || `node-${parsed.kind || ext || 'text'}`;

  const mergedMetadata = {
    ...(parsed.metadata || {}),
    ...(pyResult?.metadata || {}),
  };

  const pageCount =
    mergedPages.length || pyResult?.pageCount || parsed.pageCount || parsed.slides?.length || 1;

  return {
    schemaVersion: '2.0',
    documentId,
    versionId,
    versionNumber,
    originalFilename: filename,
    fileType: ext,
    originalLocation: fileInfo.originalLocation || null,
    checksumSha256: fileInfo.checksumSha256 || null,
    uploadTimestamp: fileInfo.uploadTimestamp || nowIso,
    workspaceId: scope.workspaceId || null,
    conversationId: scope.conversationId || null,
    ownerId: scope.ownerId || null,
    extractionMethod,
    extractionStatus: parsed.warnings?.some((w) => /could not be read/i.test(w))
      ? 'partial'
      : 'indexed',
    pageCount,
    pages: mergedPages,
    sections,
    elements,
    tables,
    figures,
    images,
    metadata: mergedMetadata,
    sourceReferences: {
      documentId,
      versionId,
      filename,
      checksumSha256: fileInfo.checksumSha256 || null,
    },
    warnings: [...(parsed.warnings || []), ...(pyResult?.warnings || [])],
  };
}
