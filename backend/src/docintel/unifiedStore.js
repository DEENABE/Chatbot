/**
 * SQLite persistence layer for UnifiedDocument v2 versions and structural elements.
 * Idempotently extends the existing SQLite database without breaking legacy rows.
 */

export function ensureUnifiedSchema(db) {
  // Additive version tracking columns on existing documents table
  const cols = new Set(db.prepare('PRAGMA table_info(documents)').all().map((c) => c.name));
  if (!cols.has('current_version_id')) {
    db.exec('ALTER TABLE documents ADD COLUMN current_version_id TEXT');
  }
  if (!cols.has('version_number')) {
    db.exec('ALTER TABLE documents ADD COLUMN version_number INTEGER DEFAULT 1');
  }
  if (!cols.has('extraction_method')) {
    db.exec('ALTER TABLE documents ADD COLUMN extraction_method TEXT');
  }
  if (!cols.has('extraction_status')) {
    db.exec("ALTER TABLE documents ADD COLUMN extraction_status TEXT DEFAULT 'indexed'");
  }
  if (!cols.has('page_count')) {
    db.exec('ALTER TABLE documents ADD COLUMN page_count INTEGER DEFAULT 0');
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS document_versions (
      id TEXT PRIMARY KEY,
      document_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      version_number INTEGER NOT NULL,
      checksum_sha256 TEXT,
      file_path TEXT,
      file_size INTEGER DEFAULT 0,
      extraction_method TEXT,
      extraction_status TEXT NOT NULL DEFAULT 'indexed',
      page_count INTEGER DEFAULT 0,
      metadata_json TEXT,
      is_current INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (document_id) REFERENCES documents(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_doc_versions_doc
      ON document_versions(document_id, version_number DESC);
    CREATE INDEX IF NOT EXISTS idx_doc_versions_user
      ON document_versions(user_id, checksum_sha256);

    CREATE TABLE IF NOT EXISTS document_elements (
      id TEXT PRIMARY KEY,
      document_id TEXT NOT NULL,
      version_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      element_type TEXT NOT NULL,
      level INTEGER,
      page_number INTEGER DEFAULT 1,
      reading_order INTEGER NOT NULL,
      section_path_json TEXT,
      bbox_json TEXT,
      content_text TEXT,
      structured_json TEXT,
      FOREIGN KEY (document_id) REFERENCES documents(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_doc_elements_doc_ver
      ON document_elements(document_id, version_id, reading_order);
    CREATE INDEX IF NOT EXISTS idx_doc_elements_page
      ON document_elements(document_id, page_number);
  `);
}

/**
 * Persist a UnifiedDocument v2 version snapshot and its canonical elements transactionally.
 */
export function saveUnifiedDocument(db, unified) {
  if (!unified?.documentId || !unified?.versionId || !unified?.ownerId) {
    throw new Error('saveUnifiedDocument requires documentId, versionId, and ownerId');
  }
  ensureUnifiedSchema(db);

  const tx = db.transaction(() => {
    db.prepare(
      'UPDATE document_versions SET is_current = 0 WHERE document_id = ? AND user_id = ?',
    ).run(unified.documentId, unified.ownerId);

    db.prepare(
      `INSERT OR REPLACE INTO document_versions
        (id, document_id, user_id, version_number, checksum_sha256, file_path, file_size,
         extraction_method, extraction_status, page_count, metadata_json, is_current, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
    ).run(
      unified.versionId,
      unified.documentId,
      unified.ownerId,
      unified.versionNumber || 1,
      unified.checksumSha256 || null,
      unified.originalLocation || null,
      Number(unified.metadata?.fileSize || 0),
      unified.extractionMethod || null,
      unified.extractionStatus || 'indexed',
      unified.pageCount || 0,
      JSON.stringify({
        pages: unified.pages || [],
        sections: unified.sections || [],
        figures: unified.figures || [],
        images: unified.images || [],
        extra: unified.metadata || {},
      }),
      unified.uploadTimestamp || new Date().toISOString(),
    );

    // Keep parent document row synced with latest version info when present
    db.prepare(
      `UPDATE documents
          SET current_version_id = ?,
              version_number = ?,
              extraction_method = ?,
              extraction_status = ?,
              page_count = ?
        WHERE id = ? AND userId = ?`,
    ).run(
      unified.versionId,
      unified.versionNumber || 1,
      unified.extractionMethod || null,
      unified.extractionStatus || 'indexed',
      unified.pageCount || 0,
      unified.documentId,
      unified.ownerId,
    );

    db.prepare('DELETE FROM document_elements WHERE document_id = ? AND version_id = ?').run(
      unified.documentId,
      unified.versionId,
    );

    const insertEl = db.prepare(
      `INSERT INTO document_elements
        (id, document_id, version_id, user_id, element_type, level, page_number,
         reading_order, section_path_json, bbox_json, content_text, structured_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    for (const [idx, el] of (unified.elements || []).entries()) {
      const elemPk = `${unified.versionId}:${el.elementId || idx + 1}`;
      insertEl.run(
        elemPk,
        unified.documentId,
        unified.versionId,
        unified.ownerId,
        el.type || 'paragraph',
        el.level ?? null,
        el.pageNumber || 1,
        el.readingOrder ?? idx + 1,
        JSON.stringify(el.sectionHierarchy || []),
        el.bbox ? JSON.stringify(el.bbox) : null,
        el.text || '',
        el.data ? JSON.stringify(el.data) : null,
      );
    }
  });

  tx();
  return { versionId: unified.versionId, elementsStored: (unified.elements || []).length };
}

export function listDocumentVersions(db, userId, documentId) {
  ensureUnifiedSchema(db);
  return db
    .prepare(
      `SELECT id AS versionId, document_id AS documentId, version_number AS versionNumber,
              checksum_sha256 AS checksumSha256, extraction_method AS extractionMethod,
              extraction_status AS extractionStatus, page_count AS pageCount,
              is_current AS isCurrent, created_at AS createdAt
         FROM document_versions
        WHERE document_id = ? AND user_id = ?
        ORDER BY version_number DESC`,
    )
    .all(documentId, userId);
}

export function getDocumentElements(db, userId, documentId, opts = {}) {
  ensureUnifiedSchema(db);
  const limit = Math.min(Math.max(Number(opts.limit) || 100, 1), 1000);
  const offset = Math.max(Number(opts.offset) || 0, 0);

  let versionId = opts.versionId;
  if (!versionId) {
    const row = db
      .prepare(
        `SELECT id FROM document_versions WHERE document_id = ? AND user_id = ? ORDER BY is_current DESC, version_number DESC LIMIT 1`,
      )
      .get(documentId, userId);
    versionId = row?.id || null;
  }
  if (!versionId) return { items: [], total: 0, limit, offset, hasMore: false };

  const clauses = ['document_id = ?', 'version_id = ?', 'user_id = ?'];
  const params = [documentId, versionId, userId];
  if (opts.type) {
    clauses.push('element_type = ?');
    params.push(opts.type);
  }
  if (opts.pageNumber) {
    clauses.push('page_number = ?');
    params.push(Number(opts.pageNumber));
  }
  const where = clauses.join(' AND ');
  const total = db.prepare(`SELECT COUNT(*) AS n FROM document_elements WHERE ${where}`).get(...params).n;
  const rows = db
    .prepare(
      `SELECT id, element_type AS type, level, page_number AS pageNumber,
              reading_order AS readingOrder, section_path_json, bbox_json, content_text AS text, structured_json
         FROM document_elements
        WHERE ${where}
        ORDER BY reading_order ASC
        LIMIT ? OFFSET ?`,
    )
    .all(...params, limit, offset);

  return {
    items: rows.map((r) => ({
      id: r.id,
      type: r.type,
      level: r.level,
      pageNumber: r.pageNumber,
      readingOrder: r.readingOrder,
      sectionHierarchy: r.section_path_json ? JSON.parse(r.section_path_json) : [],
      bbox: r.bbox_json ? JSON.parse(r.bbox_json) : null,
      text: r.text,
      data: r.structured_json ? JSON.parse(r.structured_json) : null,
    })),
    total,
    limit,
    offset,
    hasMore: offset + rows.length < total,
  };
}
