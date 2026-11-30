// Reverse-engineered from docling-project/docling (MIT):
//   - Canonical unified representation (`DoclingDocument`: texts, tables, key_value_items, body, furniture)
//   - Reading-order block detection (section headers, code blocks, mathematical formulas, key-value pairs, lists, tables)
//   - Lossless exporters: Markdown, HTML, JSON (`DoclingDocument`), and DocTags (`<doctag>`)
//   - `HierarchicalChunker` and token-bounded `HybridChunker` with `.contextualize(chunk)`
import { chunkText } from '../lib/chunkText.js';
import { display } from './values.js';

const CODE_FENCE_RE = /^```([a-zA-Z0-9_+-]*)\n([\s\S]*?)^```$/m;
const FORMULA_BLOCK_RE = /^(?:\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\])$/;
const INLINE_EQUATION_RE =
  /^(?:[A-Za-z_][A-Za-z0-9_]*\s*=\s*(?:[-+*/^()\dA-Za-z_.,\s\\]+)|.*(?:\\frac|\\sum|\\int|\\sqrt|\\alpha|\\beta|\\Delta|≥|≤|≠|≈|∑|∫).*)$/;
const KV_LINE_RE = /^([A-Za-z][A-Za-z0-9 _/#().-]{1,40})\s*:\s*([^\n]{1,200})$/;
const NUMBERED_HEADING_RE =
  /^(?:(?:Article|Section|Clause|Chapter|Part)\s+[IVXLCDM\d]+(?:\.\d+)*[:.\s-]*.*|\d+(?:\.\d+){1,3}\s+[A-Z][^\n]{2,90})$/i;

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function estimateTokens(text) {
  const clean = String(text || '').trim();
  if (!clean) return 0;
  // Standard heuristic (~4 chars per token or 1.3x word count, whichever is larger).
  const words = clean.split(/\s+/).length;
  return Math.max(Math.ceil(clean.length / 4), Math.ceil(words * 1.3));
}

function detectCodeLanguage(code, hint = '') {
  if (hint) return hint.toLowerCase();
  const sample = String(code || '').trim();
  if (/^\s*(?:import|export|const|let|function|async\s+function)\b/m.test(sample))
    return 'javascript';
  if (/^\s*(?:def |import |from .+ import |class .+:)/m.test(sample)) return 'python';
  if (/^\s*(?:SELECT|INSERT|UPDATE|DELETE|CREATE\s+TABLE)\b/im.test(sample)) return 'sql';
  if (/^\s*(?:Sub |End Sub|Dim |Range\()/m.test(sample)) return 'vba';
  if (/^\s*\{[\s\S]*\}$/.test(sample) && /"[^"]+"\s*:/.test(sample)) return 'json';
  return 'text';
}

/**
 * Splits raw text into Docling-style reading-order structural blocks:
 * heading, code, formula, key_value, list, paragraph.
 */
export function extractStructuredBlocks(rawText, { pageNo = null, slideNo = null } = {}) {
  const text = String(rawText || '').replace(/\r/g, '');
  if (!text.trim()) return [];
  const blocks = [];
  const lines = text.split('\n');
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) {
      i++;
      continue;
    }

    // 1. Fenced code block: ```lang ... ```
    const fenceMatch = trimmed.match(/^```([a-zA-Z0-9_+-]*)\s*$/);
    if (fenceMatch) {
      const langHint = fenceMatch[1] || '';
      const codeLines = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i].trim())) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++; // skip closing ```
      const codeText = codeLines.join('\n');
      blocks.push({
        type: 'code',
        code_language: detectCodeLanguage(codeText, langHint),
        text: codeText,
        pageNo,
        slideNo,
        index: blocks.length + 1,
      });
      continue;
    }

    // 2. Display math / LaTeX formula block: $$ ... $$ or \[ ... \]
    if (trimmed.startsWith('$$') || trimmed.startsWith('\\[')) {
      const closer = trimmed.startsWith('$$') ? '$$' : '\\]';
      const formulaLines = [line];
      const singleLineClosed =
        trimmed.length > closer.length * 2 && trimmed.endsWith(closer);
      i++;
      if (!singleLineClosed) {
        while (i < lines.length) {
          formulaLines.push(lines[i]);
          if (lines[i].trim().endsWith(closer)) {
            i++;
            break;
          }
          i++;
        }
      }
      blocks.push({
        type: 'formula',
        text: formulaLines.join('\n').trim(),
        pageNo,
        slideNo,
        index: blocks.length + 1,
      });
      continue;
    }

    // 3. Markdown heading (# .. ######)
    const mdHeading = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (mdHeading) {
      blocks.push({
        type: 'heading',
        level: mdHeading[1].length,
        text: mdHeading[2].trim(),
        pageNo,
        slideNo,
        index: blocks.length + 1,
      });
      i++;
      continue;
    }

    // 4. Numbered or legal/academic section heading (e.g., "1.2 Methodology", "Article 4: Termination")
    if (
      NUMBERED_HEADING_RE.test(trimmed) &&
      trimmed.length <= 100 &&
      (i === 0 || !lines[i - 1]?.trim())
    ) {
      const depthMatch = trimmed.match(/^(\d+(?:\.\d+)+)/);
      const level = depthMatch ? Math.min(6, depthMatch[1].split('.').length) : 2;
      blocks.push({
        type: 'heading',
        level,
        text: trimmed,
        pageNo,
        slideNo,
        index: blocks.length + 1,
      });
      i++;
      continue;
    }

    // 5. Consecutive Key: Value pairs (at least 2 consecutive KV lines, or a standalone metadata header)
    const kvMatch = trimmed.match(KV_LINE_RE);
    if (
      kvMatch &&
      !/^https?$/i.test(kvMatch[1]) &&
      !/^(?:Note|Warning|Example|Source|Page|Slide)$/i.test(kvMatch[1].trim())
    ) {
      const pairs = [];
      let j = i;
      while (j < lines.length) {
        const candidate = lines[j].trim();
        const m = candidate.match(KV_LINE_RE);
        if (!m || /^https?$/i.test(m[1])) break;
        pairs.push({ key: m[1].trim(), value: m[2].trim() });
        j++;
      }
      if (pairs.length >= 2) {
        for (const pair of pairs) {
          blocks.push({
            type: 'key_value',
            key: pair.key,
            value: pair.value,
            text: `${pair.key}: ${pair.value}`,
            pageNo,
            slideNo,
            index: blocks.length + 1,
          });
        }
        i = j;
        continue;
      }
    }

    // 6. Ordered or unordered list items
    if (/^(?:[-*•]|\d+[.)])\s+/.test(trimmed)) {
      const ordered = /^\d+[.)]\s+/.test(trimmed);
      const items = [];
      while (i < lines.length && /^(?:[-*•]|\d+[.)])\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^(?:[-*•]|\d+[.)])\s+/, '').trim());
        i++;
      }
      blocks.push({
        type: 'list',
        ordered,
        items: items.filter(Boolean),
        text: items.map((item, idx) => (ordered ? `${idx + 1}. ${item}` : `- ${item}`)).join('\n'),
        pageNo,
        slideNo,
        index: blocks.length + 1,
      });
      continue;
    }

    // 7. Standalone single-line equation/formula
    if (
      INLINE_EQUATION_RE.test(trimmed) &&
      trimmed.length <= 140 &&
      (/[=∑∫]|\\frac|\\sum|\\sqrt/.test(trimmed)) &&
      !/^[A-Za-z\s]+$/.test(trimmed) &&
      trimmed.split(/\s+/).length <= 18
    ) {
      blocks.push({
        type: 'formula',
        text: trimmed,
        pageNo,
        slideNo,
        index: blocks.length + 1,
      });
      i++;
      continue;
    }

    // 8. Paragraph accumulation until blank line or next structural marker
    const paraLines = [];
    while (i < lines.length) {
      const cur = lines[i].trim();
      if (!cur) break;
      if (
        paraLines.length > 0 &&
        (/^```/.test(cur) ||
          /^(#{1,6})\s+/.test(cur) ||
          /^(?:[-*•]|\d+[.)])\s+/.test(cur) ||
          cur.startsWith('$$') ||
          cur.startsWith('\\['))
      ) {
        break;
      }
      paraLines.push(cur);
      i++;
    }
    if (paraLines.length) {
      blocks.push({
        type: 'paragraph',
        text: paraLines.join(' '),
        pageNo,
        slideNo,
        index: blocks.length + 1,
      });
    }
  }

  return blocks;
}

/**
 * Converts a Chanakya `ParsedDocument` (or raw document object) into a canonical
 * IBM Docling `DoclingDocument` hierarchy with reading order, heading stacks,
 * tables, key-value items, code blocks, and formulas.
 */
export function toDoclingDocument(doc) {
  if (!doc || typeof doc !== 'object') {
    throw new TypeError('toDoclingDocument requires a parsed document object.');
  }
  const name = doc.name || 'document';
  const texts = [];
  const tables = [];
  const key_value_items = [];
  const pictures = [];
  const furniture = [];
  const bodyChildren = [];

  let headingStack = [];
  const pushHeading = (level, title) => {
    const cleanTitle = String(title || '').trim();
    if (!cleanTitle) return [...headingStack];
    const normalizedLevel = Math.max(1, Math.min(6, Number(level) || 1));
    headingStack = headingStack.filter((h) => h.level < normalizedLevel);
    headingStack.push({ level: normalizedLevel, title: cleanTitle });
    return headingStack.map((h) => h.title);
  };
  const currentHeadings = () => headingStack.map((h) => h.title);

  const addTextItem = (label, text, extra = {}) => {
    const clean = String(text ?? '').trim();
    if (!clean) return null;
    const idx = texts.length;
    const self_ref = `#/texts/${idx}`;
    const item = {
      self_ref,
      parent: { $ref: '#/body' },
      label,
      text: clean,
      orig: clean,
      headings: extra.headings ?? currentHeadings(),
      ...(extra.level ? { level: extra.level } : {}),
      ...(extra.code_language ? { code_language: extra.code_language } : {}),
      ...(extra.enumerated !== undefined ? { enumerated: extra.enumerated } : {}),
      prov: [
        {
          ...(extra.pageNo != null ? { page_no: extra.pageNo } : {}),
          ...(extra.slideNo != null ? { slide_no: extra.slideNo } : {}),
          block_idx: extra.blockIdx ?? idx + 1,
          charspan: [0, clean.length],
        },
      ],
    };
    texts.push(item);
    bodyChildren.push({ $ref: self_ref });
    return item;
  };

  const addKeyValueItem = (key, value, extra = {}) => {
    const idx = key_value_items.length;
    const self_ref = `#/key_value_items/${idx}`;
    const text = `${key}: ${value}`;
    const item = {
      self_ref,
      parent: { $ref: '#/body' },
      label: 'key_value_area',
      key: String(key).trim(),
      value: String(value).trim(),
      text,
      headings: extra.headings ?? currentHeadings(),
      prov: [
        {
          ...(extra.pageNo != null ? { page_no: extra.pageNo } : {}),
          ...(extra.slideNo != null ? { slide_no: extra.slideNo } : {}),
          block_idx: extra.blockIdx ?? idx + 1,
          charspan: [0, text.length],
        },
      ],
    };
    key_value_items.push(item);
    bodyChildren.push({ $ref: self_ref });
    return item;
  };

  const addTableItem = (table, extra = {}) => {
    const idx = tables.length;
    const self_ref = `#/tables/${idx}`;
    const columns = Array.isArray(table.columns) ? table.columns.map(String) : [];
    const rawRows = Array.isArray(table.rows) ? table.rows : [];
    const gridRows = rawRows.slice(0, 500).map((r) => {
      const vals = Array.isArray(r?.values) ? r.values : Array.isArray(r) ? r : [];
      return vals.map((v) => display(v));
    });
    const table_cells = [];
    columns.forEach((col, cIdx) => {
      table_cells.push({
        row_span: 1,
        col_span: 1,
        start_row_offset_idx: 0,
        end_row_offset_idx: 1,
        start_col_offset_idx: cIdx,
        end_col_offset_idx: cIdx + 1,
        text: col,
        column_header: true,
      });
    });
    gridRows.slice(0, 100).forEach((rowVals, rIdx) => {
      rowVals.forEach((cellText, cIdx) => {
        table_cells.push({
          row_span: 1,
          col_span: 1,
          start_row_offset_idx: rIdx + 1,
          end_row_offset_idx: rIdx + 2,
          start_col_offset_idx: cIdx,
          end_col_offset_idx: cIdx + 1,
          text: String(cellText ?? ''),
          column_header: false,
        });
      });
    });
    const item = {
      self_ref,
      parent: { $ref: '#/body' },
      label: 'table',
      name: table.name || `Table ${idx + 1}`,
      headings: extra.headings ?? currentHeadings(),
      prov: [
        {
          ...(table.source?.page != null ? { page_no: table.source.page } : {}),
          ...(extra.pageNo != null ? { page_no: extra.pageNo } : {}),
          block_idx: extra.blockIdx ?? idx + 1,
        },
      ],
      data: {
        num_rows: rawRows.length + (columns.length ? 1 : 0),
        num_cols: columns.length,
        header_row: table.headerRow ?? 1,
        columns,
        grid: [columns, ...gridRows],
        table_cells,
      },
    };
    tables.push(item);
    bodyChildren.push({ $ref: self_ref });
    return item;
  };

  // Document title furniture if metadata has title
  if (doc.metadata?.title) {
    furniture.push({
      self_ref: `#/furniture/0`,
      label: 'document_title',
      text: String(doc.metadata.title),
    });
  }

  const processBlocks = (blockList, { pageNo = null, slideNo = null } = {}) => {
    for (const b of blockList) {
      const bPage = b.pageNo ?? b.pageNumber ?? pageNo;
      const bSlide = b.slideNo ?? b.slideNumber ?? slideNo;
      if (b.type === 'heading') {
        const slideHeading = String(b.text || '').match(/^Slide (\d+)(?::\s*(.*))?$/i);
        const effectiveSlide = slideHeading ? Number(slideHeading[1]) : bSlide;
        const ancestors = pushHeading(b.level || 1, b.text);
        addTextItem(b.level === 1 && texts.length === 0 ? 'title' : 'section_header', b.text, {
          level: b.level || 1,
          headings: ancestors,
          pageNo: bPage,
          slideNo: effectiveSlide,
          blockIdx: b.index,
        });
      } else if (b.type === 'code') {
        addTextItem('code', b.text, {
          code_language: b.code_language || 'text',
          pageNo: bPage,
          slideNo: bSlide,
          blockIdx: b.index,
        });
      } else if (b.type === 'formula') {
        addTextItem('formula', b.text, {
          pageNo: bPage,
          slideNo: bSlide,
          blockIdx: b.index,
        });
      } else if (b.type === 'key_value') {
        addKeyValueItem(b.key, b.value, {
          pageNo: bPage,
          slideNo: bSlide,
          blockIdx: b.index,
        });
      } else if (b.type === 'list') {
        const items = Array.isArray(b.items) ? b.items : [b.text];
        for (const itemText of items) {
          addTextItem('list_item', itemText, {
            enumerated: !!b.ordered,
            pageNo: bPage,
            slideNo: bSlide,
            blockIdx: b.index,
          });
        }
      } else if (b.type === 'table') {
        addTableItem(
          {
            name: b.name || `Table ${b.table || tables.length + 1}`,
            columns: b.columns || [],
            rows: (b.rows || []).map((r, rIdx) =>
              Array.isArray(r) ? { ref: rIdx + 1, values: r } : r,
            ),
          },
          { pageNo: bPage, slideNo: bSlide, blockIdx: b.index },
        );
      } else if (b.type === 'paragraph' && b.text) {
        // Sub-parse paragraph if it contains embedded fenced code, formulas, or key-value blocks
        if (CODE_FENCE_RE.test(b.text) || FORMULA_BLOCK_RE.test(b.text.trim())) {
          const subBlocks = extractStructuredBlocks(b.text, { pageNo: bPage, slideNo: bSlide });
          if (subBlocks.length > 1 || subBlocks[0]?.type !== 'paragraph') {
            processBlocks(subBlocks, { pageNo: bPage, slideNo: bSlide });
            continue;
          }
        }
        addTextItem('paragraph', b.text, {
          pageNo: bPage,
          slideNo: bSlide,
          blockIdx: b.index,
        });
      }
    }
  };

  if (Array.isArray(doc.pages) && doc.pages.length) {
    doc.pages.forEach((page, idx) => {
      const pageNo = page.number ?? page.pageNumber ?? idx + 1;
      furniture.push({
        self_ref: `#/furniture/${furniture.length}`,
        label: 'page_header',
        page_no: pageNo,
        scanned: !!page.scanned,
      });
      const pageBlocks = extractStructuredBlocks(page.text || '', { pageNo });
      processBlocks(pageBlocks, { pageNo });
    });
  } else if (Array.isArray(doc.blocks) && doc.blocks.length) {
    let activeSlide = null;
    for (const block of doc.blocks) {
      const blockPageNo = block.pageNo ?? block.pageNumber ?? null;
      if (block.type === 'heading') {
        const m = String(block.text || '').match(/^Slide (\d+)/i);
        if (m) activeSlide = Number(m[1]);
      }
      if (block.type === 'paragraph') {
        const sub = extractStructuredBlocks(block.text || '', {
          pageNo: blockPageNo,
          slideNo: activeSlide,
        });
        processBlocks(sub, { pageNo: blockPageNo, slideNo: activeSlide });
      } else {
        processBlocks([block], { pageNo: blockPageNo, slideNo: activeSlide });
      }
    }
  } else if (doc.text && (!Array.isArray(doc.tables) || doc.kind !== 'spreadsheet')) {
    const parsedBlocks = extractStructuredBlocks(doc.text);
    processBlocks(parsedBlocks);
  }

  // Add standalone tables not already added via blocks
  if (Array.isArray(doc.tables) && doc.tables.length) {
    const existingTableCount = tables.length;
    if (existingTableCount === 0) {
      for (const t of doc.tables) {
        addTableItem(t);
      }
    }
  }

  return {
    schema_name: 'DoclingDocument',
    version: '1.0.0',
    name,
    origin: {
      filename: name,
      ext: doc.ext || null,
      kind: doc.kind || 'text',
      size: doc.size ?? null,
    },
    furniture,
    body: {
      self_ref: '#/body',
      children: bodyChildren,
    },
    texts,
    tables,
    key_value_items,
    pictures,
  };
}

function resolveBodyItems(doclingDoc) {
  const byRef = new Map();
  for (const t of doclingDoc.texts || []) byRef.set(t.self_ref, t);
  for (const tbl of doclingDoc.tables || []) byRef.set(tbl.self_ref, tbl);
  for (const kv of doclingDoc.key_value_items || []) byRef.set(kv.self_ref, kv);
  return (doclingDoc.body?.children || []).map((c) => byRef.get(c.$ref)).filter(Boolean);
}

/** Export canonical `DoclingDocument` to clean Markdown. */
export function exportToMarkdown(doclingDoc) {
  const items = resolveBodyItems(doclingDoc);
  const parts = [];
  for (const item of items) {
    if (item.label === 'title' || item.label === 'section_header') {
      const hashes = '#'.repeat(Math.max(1, Math.min(6, item.level || 1)));
      parts.push(`${hashes} ${item.text}`);
    } else if (item.label === 'code') {
      parts.push(`\`\`\`${item.code_language || ''}\n${item.text}\n\`\`\``);
    } else if (item.label === 'formula') {
      const f = item.text.startsWith('$$') ? item.text : `$$\n${item.text}\n$$`;
      parts.push(f);
    } else if (item.label === 'key_value_area') {
      parts.push(`**${item.key}**: ${item.value}`);
    } else if (item.label === 'list_item') {
      parts.push(`${item.enumerated ? '1.' : '-'} ${item.text}`);
    } else if (item.label === 'table') {
      const cols = item.data?.columns || [];
      const rows = (item.data?.grid || []).slice(1, 101);
      if (cols.length) {
        const esc = (v) => String(v ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
        const header = `| ${cols.map(esc).join(' | ')} |`;
        const sep = `| ${cols.map(() => '---').join(' | ')} |`;
        const body = rows.map((r) => `| ${cols.map((_, i) => esc(r[i])).join(' | ')} |`);
        parts.push([`### ${item.name}`, header, sep, ...body].join('\n'));
      }
    } else {
      parts.push(item.text);
    }
  }
  return parts.join('\n\n').trim();
}

/** Export canonical `DoclingDocument` to semantic HTML5. */
export function exportToHtml(doclingDoc) {
  const items = resolveBodyItems(doclingDoc);
  const out = [`<article class="docling-document" data-name="${escapeHtml(doclingDoc.name)}">`];
  for (const item of items) {
    if (item.label === 'title' || item.label === 'section_header') {
      const lvl = Math.max(1, Math.min(6, item.level || 1));
      out.push(`<h${lvl}>${escapeHtml(item.text)}</h${lvl}>`);
    } else if (item.label === 'code') {
      out.push(
        `<pre><code class="language-${escapeHtml(item.code_language || 'text')}">${escapeHtml(item.text)}</code></pre>`,
      );
    } else if (item.label === 'formula') {
      out.push(`<div class="docling-formula">${escapeHtml(item.text)}</div>`);
    } else if (item.label === 'key_value_area') {
      out.push(
        `<dl class="docling-kv"><dt>${escapeHtml(item.key)}</dt><dd>${escapeHtml(item.value)}</dd></dl>`,
      );
    } else if (item.label === 'list_item') {
      out.push(`<li>${escapeHtml(item.text)}</li>`);
    } else if (item.label === 'table') {
      const cols = item.data?.columns || [];
      const rows = (item.data?.grid || []).slice(1, 101);
      const thead = cols.length
        ? `<thead><tr>${cols.map((c) => `<th>${escapeHtml(c)}</th>`).join('')}</tr></thead>`
        : '';
      const tbody = `<tbody>${rows
        .map(
          (r) =>
            `<tr>${cols.map((_, i) => `<td>${escapeHtml(r[i] ?? '')}</td>`).join('')}</tr>`,
        )
        .join('')}</tbody>`;
      out.push(
        `<figure class="docling-table"><figcaption>${escapeHtml(item.name)}</figcaption><table>${thead}${tbody}</table></figure>`,
      );
    } else {
      out.push(`<p>${escapeHtml(item.text)}</p>`);
    }
  }
  out.push('</article>');
  return out.join('\n');
}

/** Export canonical `DoclingDocument` to IBM DocTags (`<doctag>`) representation. */
export function exportToDocTags(doclingDoc) {
  const items = resolveBodyItems(doclingDoc);
  const tags = ['<doctag>'];
  for (const item of items) {
    if (item.label === 'title') {
      tags.push(`<title>${escapeHtml(item.text)}</title>`);
    } else if (item.label === 'section_header') {
      const lvl = Math.max(1, Math.min(6, item.level || 1));
      tags.push(
        `<section_header_level_${lvl}>${escapeHtml(item.text)}</section_header_level_${lvl}>`,
      );
    } else if (item.label === 'code') {
      tags.push(
        `<code language="${escapeHtml(item.code_language || 'text')}">${escapeHtml(item.text)}</code>`,
      );
    } else if (item.label === 'formula') {
      tags.push(`<formula>${escapeHtml(item.text)}</formula>`);
    } else if (item.label === 'key_value_area') {
      tags.push(
        `<key_value><key>${escapeHtml(item.key)}</key><value>${escapeHtml(item.value)}</value></key_value>`,
      );
    } else if (item.label === 'list_item') {
      tags.push(`<list_item>${escapeHtml(item.text)}</list_item>`);
    } else if (item.label === 'table') {
      const cols = item.data?.columns || [];
      const rows = (item.data?.grid || []).slice(1, 51);
      const cells = [
        cols.map((c) => `<ched>${escapeHtml(c)}</ched>`).join(''),
        ...rows.map((r) => `<row>${cols.map((_, i) => `<fcel>${escapeHtml(r[i] ?? '')}</fcel>`).join('')}</row>`),
      ].join('');
      tags.push(`<otsl name="${escapeHtml(item.name)}">${cells}</otsl>`);
    } else {
      tags.push(`<paragraph>${escapeHtml(item.text)}</paragraph>`);
    }
  }
  tags.push('</doctag>');
  return tags.join('\n');
}

/** Lossless JSON export of `DoclingDocument`. */
export function exportToJson(doclingDoc) {
  return JSON.stringify(doclingDoc, null, 2);
}

/**
 * Format a chunk with its structural provenance and heading breadcrumb
 * (equivalent to `HybridChunker.contextualize(chunk)` in `docling`).
 */
export function contextualizeChunk(chunk) {
  if (!chunk || typeof chunk !== 'object') return String(chunk || '');
  const prefixes = [];
  const pageNo = chunk.meta?.page_no;
  const slideNo = chunk.meta?.slide_no;
  if (slideNo != null) prefixes.push(`[Slide ${slideNo}]`);
  else if (pageNo != null) prefixes.push(`[Page ${pageNo}]`);

  const headings = (chunk.meta?.headings || []).filter((h) => {
    if (slideNo != null && /^Slide \d+/i.test(h)) return false;
    return Boolean(h);
  });
  if (headings.length) {
    const breadcrumb = headings.slice(-3).join(' › ');
    // Avoid duplicating the heading if the chunk text already starts with it
    if (!String(chunk.text || '').startsWith(breadcrumb)) {
      prefixes.push(`[${breadcrumb}]`);
    }
  }
  const prefix = prefixes.join(' ');
  return prefix ? `${prefix} ${chunk.text}` : String(chunk.text || '');
}

/**
 * Docling `HierarchicalChunker`: emits one chunk per structural unit in reading order,
 * preserving heading hierarchy, page/slide provenance, and item references.
 */
export class HierarchicalChunker {
  chunk(doclingDoc) {
    const doc = doclingDoc?.schema_name === 'DoclingDocument' ? doclingDoc : toDoclingDocument(doclingDoc);
    const items = resolveBodyItems(doc);
    const chunks = [];

    for (const item of items) {
      if (item.label === 'title' || item.label === 'section_header') continue;
      const prov = item.prov?.[0] || {};
      if (item.label === 'table') {
        const cols = item.data?.columns || [];
        const rows = (item.data?.grid || []).slice(1, 51);
        const text = [
          `Table: ${item.name}`,
          cols.length ? `Columns: ${cols.join(' | ')}` : '',
          ...rows.map((r, i) => `Row ${i + 1} | ${cols.map((c, cIdx) => `${c}: ${r[cIdx] ?? ''}`).join(' | ')}`),
        ]
          .filter(Boolean)
          .join('\n');
        chunks.push({
          text,
          meta: {
            schema_name: 'docling_core.transforms.chunker.DocMeta',
            headings: item.headings || [],
            label: 'table',
            doc_items: [item.self_ref],
            page_no: prov.page_no ?? null,
            slide_no: prov.slide_no ?? null,
            origin: doc.origin,
          },
        });
      } else {
        chunks.push({
          text: item.text,
          meta: {
            schema_name: 'docling_core.transforms.chunker.DocMeta',
            headings: item.headings || [],
            label: item.label,
            ...(item.code_language ? { code_language: item.code_language } : {}),
            doc_items: [item.self_ref],
            page_no: prov.page_no ?? null,
            slide_no: prov.slide_no ?? null,
            origin: doc.origin,
          },
        });
      }
    }
    return chunks;
  }

  contextualize(chunk) {
    return contextualizeChunk(chunk);
  }
}

/**
 * Docling `HybridChunker`: structure-aware + token/character-bounded chunker.
 * 1. Runs `HierarchicalChunker` to get layout-aware structural blocks.
 * 2. Splits any oversized block to stay within `maxChars` / `maxTokens`.
 * 3. Merges consecutive peer chunks that share the same heading path and page/slide provenance.
 */
export class HybridChunker {
  constructor({ maxTokens = 225, maxChars = 900, overlap = 140, mergePeers = true } = {}) {
    this.maxTokens = maxTokens;
    this.maxChars = maxChars;
    this.overlap = overlap;
    this.mergePeers = mergePeers;
    this.hierarchical = new HierarchicalChunker();
  }

  chunk(doclingDoc) {
    const rawChunks = this.hierarchical.chunk(doclingDoc);
    const charBudget = Math.min(this.maxChars, this.maxTokens * 4);
    const effectiveOverlap = Math.min(this.overlap, Math.floor(charBudget / 3));

    // Pass 1: split oversized structural chunks while keeping their metadata
    const splitChunks = [];
    for (const c of rawChunks) {
      if (c.text.length <= charBudget && estimateTokens(c.text) <= this.maxTokens) {
        splitChunks.push(c);
      } else {
        const subParts = chunkText(c.text, { size: charBudget, overlap: effectiveOverlap });
        for (const part of subParts) {
          splitChunks.push({
            text: part,
            meta: { ...c.meta, doc_items: [...(c.meta.doc_items || [])] },
          });
        }
      }
    }

    if (!this.mergePeers || splitChunks.length <= 1) return splitChunks;

    // Pass 2: merge adjacent peer chunks sharing identical heading path & page/slide provenance
    const merged = [];
    for (const next of splitChunks) {
      const prev = merged.at(-1);
      const samePage = prev && prev.meta.page_no === next.meta.page_no && prev.meta.slide_no === next.meta.slide_no;
      const sameHeadings =
        prev && JSON.stringify(prev.meta.headings) === JSON.stringify(next.meta.headings);
      const compatibleLabels =
        prev && prev.meta.label !== 'table' && next.meta.label !== 'table' && prev.meta.label !== 'code' && next.meta.label !== 'code';
      const combinedText = prev ? `${prev.text}\n\n${next.text}` : '';

      if (
        samePage &&
        sameHeadings &&
        compatibleLabels &&
        combinedText.length <= charBudget &&
        estimateTokens(combinedText) <= this.maxTokens
      ) {
        prev.text = combinedText;
        prev.meta.doc_items = [...new Set([...prev.meta.doc_items, ...next.meta.doc_items])];
      } else {
        merged.push({ text: next.text, meta: { ...next.meta } });
      }
    }
    return merged;
  }

  contextualize(chunk) {
    return contextualizeChunk(chunk);
  }
}

export function hierarchicalChunk(doclingDoc) {
  return new HierarchicalChunker().chunk(doclingDoc);
}

export function hybridChunk(doclingDoc, options = {}) {
  const chunker = new HybridChunker(options);
  return chunker.chunk(doclingDoc).map((c) => ({
    ...c,
    contextualizedText: chunker.contextualize(c),
  }));
}
