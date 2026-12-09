import ExcelJS from 'exceljs';
import {
  toDocx,
  htmlToPdf as browserHtmlToPdf,
  findBrowser,
  DOCUMENT_HTML_CSS,
  inlineHtml,
  renderHtmlTable,
  isWideTableBlocks,
} from '../fileagent/documents.js';
import { toCsv } from '../fileagent/writers.js';
import { DocIntelError } from './errors.js';
import { display, exactSum, toNumber } from './values.js';
import { sofficeConvert, findSoffice } from './libreoffice.js';
import { electronHtmlToPdf, findElectronPrinter } from '../fileagent/electronPdf.js';
import { chartSvg } from './charts.js';
import { writePptx } from './pptx.js';
import {
  normalizeDocumentBlocks,
  stripDuplicateTitleHeading,
} from '../lib/documentFormatter.js';
import { stripInlineRefs } from '../lib/cleanReferences.js';
import { diagramToSvg, diagramToPlainText } from '../lib/diagramRenderer.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/**
 * DocumentGenerationEngine: writes XLSX / DOCX / PDF / PPTX / CSV / JSON / TXT / HTML
 * from validated structured content with executive styling and zero reference clutter.
 */

// ----------------------------------------------------------------- XLSX

const HEADER_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F3864' } };
const ZEBRA_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF7F9FC' } };
const TOTAL_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8EEF7' } };
const CELL_BORDER = {
  top: { style: 'thin', color: { argb: 'FFD0D7DE' } },
  left: { style: 'thin', color: { argb: 'FFD0D7DE' } },
  bottom: { style: 'thin', color: { argb: 'FFD0D7DE' } },
  right: { style: 'thin', color: { argb: 'FFD0D7DE' } },
};

function excelSheetName(name, used) {
  let base =
    String(name || 'Sheet')
      .replace(/[[\]:*?/\\]/g, ' ')
      .trim()
      .slice(0, 31) || 'Sheet';
  let n = base;
  for (let i = 2; used.has(n.toLowerCase()); i++) n = `${base.slice(0, 27)} (${i})`;
  used.add(n.toLowerCase());
  return n;
}

const cellOut = (v) => {
  if (v === null || v === undefined) return null;
  if (v instanceof Date || typeof v === 'number' || typeof v === 'boolean') return v;
  return stripInlineRefs(String(v)).slice(0, 32_767);
};

export async function writeXlsx(spec) {
  const wb = new ExcelJS.Workbook();
  wb.creator = spec.creator || 'Chanakya AI';
  wb.created = new Date(0);
  wb.modified = new Date(0);
  const used = new Set();
  const totalsInfo = [];
  for (const sheet of spec.sheets) {
    const ws = wb.addWorksheet(excelSheetName(sheet.name, used), {
      views: [{ state: 'frozen', ySplit: 1 }],
    });
    ws.addRow(sheet.columns.map((c) => stripInlineRefs(String(c))));
    const headerRow = ws.getRow(1);
    headerRow.height = 24;
    headerRow.font = { name: 'Segoe UI', size: 10.5, bold: true, color: { argb: 'FFFFFFFF' } };
    headerRow.alignment = { vertical: 'middle', wrapText: true };
    headerRow.eachCell((c) => {
      c.fill = HEADER_FILL;
      c.border = CELL_BORDER;
    });
    for (const [ri, r] of sheet.rows.entries()) {
      const row = ws.addRow(sheet.columns.map((_, i) => cellOut(r[i])));
      row.font = { name: 'Segoe UI', size: 10, color: { argb: 'FF1F2328' } };
      row.alignment = { vertical: 'middle', wrapText: true };
      row.eachCell({ includeEmpty: true }, (c, colNumber) => {
        if (colNumber > sheet.columns.length) return;
        if (ri % 2 === 1) c.fill = ZEBRA_FILL;
        c.border = CELL_BORDER;
      });
    }
    const last = sheet.rows.length + 1;
    if (sheet.columns.length)
      ws.autoFilter = {
        from: { row: 1, column: 1 },
        to: { row: Math.max(1, last), column: sheet.columns.length },
      };
    sheet.columns.forEach((c, i) => {
      const longest = Math.max(
        String(c).length,
        ...sheet.rows.slice(0, 300).map((r) => display(r[i]).length),
      );
      ws.getColumn(i + 1).width = Math.min(55, Math.max(11, longest + 3));
    });
    if (sheet.totals?.length && sheet.rows.length) {
      const totalRow = ws.getRow(last + 1);
      totalRow.height = 22;
      totalRow.getCell(1).value = 'Total';
      totalRow.font = { name: 'Segoe UI', size: 10, bold: true, color: { argb: 'FF1F3864' } };
      for (let ci = 1; ci <= sheet.columns.length; ci++) {
        const cell = totalRow.getCell(ci);
        cell.fill = TOTAL_FILL;
        cell.border = {
          ...CELL_BORDER,
          top: { style: 'medium', color: { argb: 'FF1F3864' } },
        };
      }
      for (const name of sheet.totals) {
        const idx = sheet.columns.indexOf(name);
        if (idx < 0) continue;
        const letter = ws.getColumn(idx + 1).letter;
        const nums = sheet.rows.map((r) => toNumber(r[idx])).filter((n) => n !== null);
        const result = exactSum(nums);
        totalRow.getCell(idx + 1).value = { formula: `SUM(${letter}2:${letter}${last})`, result };
        totalsInfo.push({
          sheet: ws.name,
          column: name,
          cell: `${letter}${last + 1}`,
          value: result,
          counted: nums.length,
        });
      }
      totalRow.commit();
    }
    if (sheet.notes?.length) {
      const start = ws.rowCount + 2;
      sheet.notes.forEach((n, i) => (ws.getCell(start + i, 1).value = stripInlineRefs(n)));
    }
  }
  if (!spec.sheets.length) wb.addWorksheet('Sheet1');
  const buffer = Buffer.from(await wb.xlsx.writeBuffer());
  return { buffer, totals: totalsInfo };
}

// ----------------------------------------------------------------- HTML

const esc = (s) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

export function barChartSvg({ title, labels, values }) {
  const nums = values.map((v) => toNumber(v) ?? 0);
  const max = Math.max(1, ...nums.map(Math.abs));
  const rowH = 22;
  const labelW = 170;
  const barW = 380;
  const h = labels.length * rowH + 30;
  const bars = labels
    .map((l, i) => {
      const w = Math.round((Math.abs(nums[i]) / max) * barW);
      const y = 24 + i * rowH;
      return `<text x="${labelW - 6}" y="${y + 14}" text-anchor="end" font-size="11">${esc(String(l).slice(0, 28))}</text><rect x="${labelW}" y="${y + 3}" width="${w}" height="${rowH - 8}" fill="#2f5496"/><text x="${labelW + w + 5}" y="${y + 14}" font-size="10" fill="#333">${esc(display(values[i]))}</text>`;
    })
    .join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${labelW + barW + 90}" height="${h}" role="img" aria-label="${esc(title || 'chart')}"><text x="0" y="14" font-size="12" font-weight="bold">${esc(title || '')}</text>${bars}</svg>`;
}

export function blocksToHtml({ title, blocks, header, footer = true }) {
  const cleanTitle = stripInlineRefs(title || '');
  const cleanHeader = stripInlineRefs(header || '');
  const cleanBlocks = stripDuplicateTitleHeading(normalizeDocumentBlocks(blocks), cleanTitle);
  const body = [];
  if (cleanTitle) body.push(`<h1 class="title">${esc(cleanTitle)}</h1>`);
  for (const b of cleanBlocks) {
    if (b.type === 'heading')
      body.push(
        `<h${Math.min(6, (b.level || 1) + 1)}>${inlineHtml(b.text)}</h${Math.min(6, (b.level || 1) + 1)}>`,
      );
    else if (b.type === 'paragraph')
      body.push(`<p${b.italic ? ' class="note"' : ''}>${inlineHtml(b.text)}</p>`);
    else if (b.type === 'callout')
      body.push(`<blockquote class="callout">${inlineHtml(b.text)}</blockquote>`);
    else if (b.type === 'kv' && b.pairs?.length)
      body.push(
        `<table class="kv-table"><tbody>${b.pairs
          .map(({ key, value }) => `<tr><td class="kv-key">${esc(key)}</td><td class="kv-val">${inlineHtml(value)}</td></tr>`)
          .join('')}</tbody></table>`,
      );
    else if (b.type === 'bullets')
      body.push(`<ul>${b.items.map((i) => `<li>${inlineHtml(i)}</li>`).join('')}</ul>`);
    else if (b.type === 'numbered')
      body.push(`<ol>${b.items.map((i) => `<li>${inlineHtml(i)}</li>`).join('')}</ol>`);
    else if (b.type === 'table')
      body.push(renderHtmlTable(b.columns, b.rows, display));
    else if (b.type === 'chart') {
      let svg = null;
      try {
        svg = chartSvg(b);
      } catch {
        svg = null;
      }
      if (svg) body.push(`<figure>${svg}</figure>`);
    } else if (b.type === 'diagram') {
      const svg = diagramToSvg(b);
      if (svg) body.push(`<figure class="diagram-figure">${svg}</figure>`);
    } else if (b.type === 'code') body.push(`<pre class="code">${esc(b.text)}</pre>`);
    else if (b.type === 'divider') body.push('<hr class="divider"/>');
    else if (b.type === 'pagebreak') body.push('<div class="pb"></div>');
  }
  const safeHeaderCss = String(cleanHeader || '')
    .replace(/[<>&"'\\;{}\r\n]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  const headerCss = safeHeaderCss
    ? `@top-right { content: "${safeHeaderCss}"; font-size: 8pt; color: #64748b; }`
    : '';
  const footerCss = footer
    ? '@bottom-center { content: "Page " counter(page) " of " counter(pages); font-size: 8pt; color: #64748b; }'
    : '';
  const layout = isWideTableBlocks(cleanBlocks, display);
  const tableFont = layout.maxCols >= 12 ? '6pt' : layout.maxCols >= 9 ? '7pt' : '7.5pt';
  const wideCss = layout.landscape
    ? `@page { size: A4 landscape; margin: 10mm 8mm 12mm; ${headerCss} ${footerCss} }\ntable:not(.kv-table) { table-layout: fixed; width: 100%; font-size: ${tableFont}; line-height: 1.25; }\ntable:not(.kv-table) th, table:not(.kv-table) td { vertical-align: top; overflow-wrap: break-word; word-wrap: break-word; padding: 2.5pt 4pt; }\ntr { page-break-inside: avoid; break-inside: avoid; }`
    : `@page { ${headerCss} ${footerCss} }\ntable:not(.kv-table) { table-layout: fixed; width: 100%; }\ntable:not(.kv-table) th, table:not(.kv-table) td { vertical-align: top; overflow-wrap: break-word; word-wrap: break-word; }`;
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:;"><title>${esc(cleanTitle || 'Document')}</title><style>${DOCUMENT_HTML_CSS}\n${wideCss}\n</style></head><body>${body.join('\n')}</body></html>`;
}

/** Plain text / Markdown rendering of blocks. */
export function blocksToText({ title, blocks }, { markdown = false } = {}) {
  const fmt = (s) => (markdown ? String(s ?? '') : String(s ?? '').replace(/\*\*([^*]+)\*\*/g, '$1'));
  const cleanTitle = fmt(stripInlineRefs(title || ''));
  const cleanBlocks = stripDuplicateTitleHeading(normalizeDocumentBlocks(blocks), cleanTitle);
  const out = cleanTitle
    ? [markdown ? `# ${cleanTitle}` : `${cleanTitle.toUpperCase()}\n${'='.repeat(Math.min(72, cleanTitle.length))}`]
    : [];
  for (const b of cleanBlocks) {
    if (b.type === 'heading')
      out.push(
        markdown
          ? `${'#'.repeat(Math.min(6, (b.level || 1) + 1))} ${b.text}`
          : `\n${fmt(b.text)}\n${'-'.repeat(Math.min(60, fmt(b.text).length))}`,
      );
    else if (b.type === 'paragraph') out.push(fmt(b.text));
    else if (b.type === 'callout') out.push(markdown ? `> ${b.text}` : `  | ${fmt(b.text)}`);
    else if (b.type === 'kv' && b.pairs?.length)
      out.push(
        b.pairs
          .map(({ key, value }) =>
            markdown ? `- **${key}:** ${value}` : `${fmt(key)}: ${fmt(value)}`,
          )
          .join('\n'),
      );
    else if (b.type === 'code') out.push(markdown ? `\`\`\`\n${b.text}\n\`\`\`` : b.text);
    else if (b.type === 'bullets') out.push(b.items.map((i) => `- ${fmt(i)}`).join('\n'));
    else if (b.type === 'numbered')
      out.push(b.items.map((item, i) => `${i + 1}. ${fmt(item)}`).join('\n'));
    else if (b.type === 'divider') out.push('---');
    else if (b.type === 'table')
      out.push(
        [
          b.columns.join(markdown ? ' | ' : '\t'),
          ...(markdown ? [b.columns.map(() => '---').join(' | ')] : []),
          ...b.rows.map((r) =>
            b.columns
              .map((_, i) => display(r[i]).replace(/\|/g, '\\|'))
              .join(markdown ? ' | ' : '\t'),
          ),
        ]
          .map((l) => (markdown ? `| ${l} |` : l))
          .join('\n'),
      );
    else if (b.type === 'chart') {
      const series = Array.isArray(b.series) ? b.series : [{ values: b.values || [] }];
      const lines =
        Array.isArray(b.points) && b.points.length
          ? b.points.slice(0, 200).map(([x, y]) => `  ${display(x)}, ${display(y)}`)
          : (b.labels || []).map(
              (l, i) => `  ${l}: ${series.map((s) => display(s.values?.[i])).join(' / ')}`,
            );
      out.push(`${b.title || 'Chart'}:\n${lines.join('\n')}`);
    } else if (b.type === 'diagram') {
      const text = diagramToPlainText(b, { markdown });
      if (text) out.push(text);
    }
  }
  return `${out.join('\n\n')}\n`;
}

// ------------------------------------------------------------------ PDF

export async function htmlToPdfLocal(
  html,
  {
    signal,
    browser,
    soffice = findSoffice(),
    electron = findElectronPrinter(),
    pdfFromHtml = browserHtmlToPdf,
    electronPdf = electronHtmlToPdf,
  } = {},
) {
  const tried = [];
  const effectiveBrowser = browser === undefined ? findBrowser() : browser;
  if (effectiveBrowser) {
    tried.push('Chrome/Edge');
    const pdf = await pdfFromHtml(html, {
      ...(browser !== undefined ? { browser } : {}),
      electron: false,
      signal,
    }).catch(() => null);
    if (pdf) return { buffer: pdf, engine: 'browser' };
  }
  if (electron) {
    tried.push('built-in engine');
    const pdf = await electronPdf(html, { printer: electron, signal }).catch(() => null);
    if (pdf) return { buffer: pdf, engine: 'electron' };
  }
  if (soffice) {
    tried.push('LibreOffice');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chanakya-html-'));
    try {
      const file = path.join(dir, 'doc.html');
      await fs.writeFile(file, html, 'utf8');
      return {
        buffer: await sofficeConvert(file, '.html', 'pdf', { soffice, signal }),
        engine: 'libreoffice',
      };
    } catch (error) {
      if (!tried.length || tried.length === 1) throw error;
    } finally {
      fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
  throw new DocIntelError(
    'CONVERTER_MISSING',
    tried.length
      ? `The PDF could not be created (tried: ${tried.join(', ')}). Ask for Word (.docx) or HTML instead, or restart the app and try again.`
      : 'Creating a PDF needs Microsoft Edge, Google Chrome or LibreOffice on this PC. None was found.',
    { status: 503 },
  );
}

/** Content blocks → slide deck: headings open slides; structured points, tables, stats and charts follow. */
export function blocksToDeck({ title, blocks, subtitle = '' }) {
  const cleanTitle = stripInlineRefs(title || 'Presentation');
  const cleanSubtitle = stripInlineRefs(subtitle || '');
  const cleanBlocks = normalizeDocumentBlocks(blocks);
  const slides = [{ kind: 'title', title: cleanTitle, subtitle: cleanSubtitle }];
  let heading = cleanTitle;
  let text = [];
  const flush = () => {
    if (!text.length) return;
    // Convert multi-paragraph text into concise bullet points on slides instead of raw text walls
    const points = text.flatMap((p) => {
      const sents = String(p)
        .split(/(?<=[.!?])\s+/)
        .map((s) => s.trim())
        .filter(Boolean);
      return sents.length >= 3 ? sents : [p];
    });
    if (points.length >= 2) slides.push({ kind: 'bullets', title: heading, bullets: points });
    else slides.push({ kind: 'text', title: heading, text: text.join('\n') });
    text = [];
  };
  for (const b of cleanBlocks) {
    if (b.type === 'heading') {
      flush();
      heading = b.text;
    } else if (b.type === 'paragraph' || b.type === 'code' || b.type === 'callout') {
      text.push(b.text);
    } else if (b.type === 'bullets' || b.type === 'numbered') {
      flush();
      slides.push({
        kind: 'bullets',
        title: heading,
        bullets: b.type === 'numbered' ? b.items.map((item, idx) => `${idx + 1}. ${item}`) : b.items,
      });
    } else if (b.type === 'kv' && b.pairs?.length) {
      flush();
      slides.push({
        kind: 'stats',
        title: heading,
        stats: b.pairs.slice(0, 8).map(({ key, value }) => ({ label: key, value })),
      });
    } else if (b.type === 'table') {
      flush();
      slides.push({ kind: 'table', title: b.name || heading, columns: b.columns, rows: b.rows.slice(0, 60) });
    } else if (b.type === 'chart') {
      flush();
      slides.push({ kind: 'chart', title: b.title || heading, chart: b });
    } else if (b.type === 'diagram' && b.nodes?.length) {
      flush();
      slides.push({
        kind: 'bullets',
        title: b.title || heading,
        bullets: b.nodes.map(
          (n, i) =>
            `**${n.badge ? `${n.badge} — ` : `${i + 1}. `}${n.label}**${n.sublabel ? `: ${n.sublabel}` : ''}`,
        ),
      });
    }
  }
  flush();
  return { title: cleanTitle, slides };
}

// --------------------------------------------------------------- facade

export async function renderDocument(
  format,
  { title, blocks = [], sheets, header, data },
  options = {},
) {
  const cleanTitle = stripInlineRefs(title || '');
  const cleanHeader = stripInlineRefs(header || '');
  const cleanBlocks = stripDuplicateTitleHeading(normalizeDocumentBlocks(blocks), cleanTitle);
  const notes = [];
  switch (format) {
    case 'docx':
      return {
        buffer: toDocx({
          title: cleanTitle,
          blocks: cleanBlocks,
          header: cleanHeader,
          pageNumbers: true,
          nativeCharts: options.nativeCharts !== false,
        }),
        ext: 'docx',
        notes,
      };
    case 'pptx': {
      const deck = blocksToDeck({
        title: cleanTitle,
        blocks: cleanBlocks,
        subtitle: cleanHeader && cleanHeader !== cleanTitle ? cleanHeader : '',
      });
      const r = writePptx(deck);
      return { buffer: r.buffer, ext: 'pptx', notes, slides: r.slides, charts: r.charts };
    }
    case 'pdf': {
      const { buffer, engine } = await htmlToPdfLocal(
        blocksToHtml({ title: cleanTitle, blocks: cleanBlocks, header: cleanHeader }),
        options,
      );
      if (engine === 'libreoffice')
        notes.push('PDF created with LibreOffice; page numbers may not appear.');
      return { buffer, ext: 'pdf', notes };
    }
    case 'html':
      return {
        buffer: Buffer.from(
          blocksToHtml({ title: cleanTitle, blocks: cleanBlocks, header: cleanHeader, footer: false }),
          'utf8',
        ),
        ext: 'html',
        notes,
      };
    case 'txt':
      return {
        buffer: Buffer.from(blocksToText({ title: cleanTitle, blocks: cleanBlocks }), 'utf8'),
        ext: 'txt',
        notes,
      };
    case 'md':
      return {
        buffer: Buffer.from(
          blocksToText({ title: cleanTitle, blocks: cleanBlocks }, { markdown: true }),
          'utf8',
        ),
        ext: 'md',
        notes,
      };
    case 'json':
      return {
        buffer: Buffer.from(JSON.stringify(data ?? { title: cleanTitle, blocks: cleanBlocks }, null, 2), 'utf8'),
        ext: 'json',
        notes,
      };
    case 'xlsx': {
      const sheetsSpec =
        sheets ||
        cleanBlocks
          .filter((b) => b.type === 'table')
          .map((b, i) => ({ name: b.name || `Table ${i + 1}`, columns: b.columns, rows: b.rows }));
      if (!sheetsSpec.length)
        throw new DocIntelError('NO_TABLES', 'There is no table data to put in a spreadsheet.');
      const { buffer, totals } = await writeXlsx({ sheets: sheetsSpec });
      if (cleanBlocks.some((b) => b.type === 'chart'))
        notes.push('Charts are not added to Excel files; the chart data is in the sheet.');
      return { buffer, ext: 'xlsx', notes, totals };
    }
    case 'csv': {
      const sheet = sheets?.[0] || cleanBlocks.find((b) => b.type === 'table');
      if (!sheet)
        throw new DocIntelError('NO_TABLES', 'There is no table data to put in a CSV file.');
      if ((sheets?.length || 0) > 1) notes.push('CSV holds one table; only the first was written.');
      return {
        buffer: toCsv({ columns: sheet.columns, rows: sheet.rows.map((r) => r.map(display)) }),
        ext: 'csv',
        notes,
      };
    }
    default:
      throw new DocIntelError(
        'UNSUPPORTED_FORMAT',
        `Cannot create ${String(format).toUpperCase()} files.`,
      );
  }
}
