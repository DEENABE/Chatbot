import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { zip } from './writers.js';
import { electronHtmlToPdf } from './electronPdf.js';
import { CHART_CONTENT_TYPE, CHART_REL_TYPE, CHART_URI, chartXml } from '../docintel/charts.js';
import {
  parseRichBlocks,
  normalizeDocumentBlocks,
  stripDuplicateTitleHeading,
} from '../lib/documentFormatter.js';
import { stripInlineRefs } from '../lib/cleanReferences.js';
import { diagramToSvg, normalizeDiagramBlock } from '../lib/diagramRenderer.js';

/**
 * Word (.docx) and PDF generation from a rich block model:
 *   { type: 'heading', level: 1-3, text } | { type: 'paragraph', text, italic? }
 *   { type: 'bullets', items } | { type: 'numbered', items }
 *   { type: 'callout', text } | { type: 'kv', pairs: [{ key, value }] }
 *   { type: 'table', columns, rows } | { type: 'code', text }
 *   { type: 'divider' } | { type: 'pagebreak' } | { type: 'chart', ... }
 */

// ---------- Markdown → blocks ----------
export function markdownToBlocks(markdown) {
  return parseRichBlocks(markdown, { stripChatUi: false });
}

/** Inline **bold**, *italic*, `code` segments → [{text, bold?, italic?, code?}]. */
export function inlineRuns(text) {
  const clean = String(text ?? '').replace(/\[([^\]]+)\]\((?:[^)]+)\)/g, '$1');
  const out = [];
  const re = /\*\*([^*]+)\*\*|`([^`]+)`|(?<!\*)\*([^*\n]+)\*(?!\*)/g;
  let last = 0;
  for (const m of clean.matchAll(re)) {
    if (m.index > last) out.push({ text: clean.slice(last, m.index) });
    if (m[1] !== undefined) out.push({ text: m[1], bold: true });
    else if (m[2] !== undefined) out.push({ text: m[2], code: true });
    else if (m[3] !== undefined) out.push({ text: m[3], italic: true });
    last = m.index + m[0].length;
  }
  if (last < clean.length) out.push({ text: clean.slice(last) });
  return out.length ? out : [{ text: '' }];
}

const isNumericCell = (v) =>
  typeof v === 'number' ||
  (typeof v === 'string' && /^[-(]?[₹$€£]?\s*\d[\d,]*(?:\.\d+)?%?\s*\)?$/.test(v.trim()));

// ---------- DOCX ----------
const xml = (s) =>
  String(s ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\uFFFD]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const FONT =
  '<w:rFonts w:ascii="Segoe UI" w:hAnsi="Segoe UI" w:cs="Nirmala UI" w:eastAsia="Segoe UI"/>';
const CODE_FONT =
  '<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:cs="Consolas" w:eastAsia="Consolas"/>';

const runXml = ({ text, bold, italic, code }, extra = '') => {
  const font = code ? CODE_FONT : FONT;
  const codeShd = code ? '<w:shd w:val="clear" w:color="auto" w:fill="F1F5F9"/><w:sz w:val="19"/><w:szCs w:val="19"/>' : '';
  return `<w:r><w:rPr>${font}${bold ? '<w:b/><w:bCs/>' : ''}${italic ? '<w:i/><w:iCs/>' : ''}${codeShd}${extra}</w:rPr><w:t xml:space="preserve">${xml(text)}</w:t></w:r>`;
};

const paraXml = (text, { style, extra = '', italic = false, pPrExtra = '' } = {}) => {
  const pPr = style || pPrExtra ? `<w:pPr>${style ? `<w:pStyle w:val="${style}"/>` : ''}${pPrExtra}</w:pPr>` : '';
  return `<w:p>${pPr}${inlineRuns(text)
    .map((r) => runXml({ ...r, italic: r.italic || italic }, extra))
    .join('')}</w:p>`;
};

function calloutXml(text) {
  return (
    `<w:p><w:pPr><w:pBdr><w:left w:val="single" w:sz="24" w:space="12" w:color="2F5496"/></w:pBdr>` +
    `<w:shd w:val="clear" w:color="auto" w:fill="F0F4FA"/>` +
    `<w:ind w:left="240" w:right="180"/><w:spacing w:before="140" w:after="160" w:line="288" w:lineRule="auto"/></w:pPr>` +
    inlineRuns(text).map((r) => runXml(r, '<w:color w:val="1F2937"/>')).join('') +
    '</w:p>'
  );
}

function codeBlockXml(text) {
  const lines = String(text || '').split('\n');
  const inner = lines
    .map(
      (line) =>
        `<w:p><w:pPr><w:spacing w:before="10" w:after="10" w:line="240" w:lineRule="auto"/></w:pPr>` +
        `<w:r><w:rPr>${CODE_FONT}<w:sz w:val="18"/><w:szCs w:val="18"/><w:color w:val="1F2328"/></w:rPr><w:t xml:space="preserve">${xml(line || ' ')}</w:t></w:r></w:p>`,
    )
    .join('');
  return (
    `<w:tbl><w:tblPr><w:tblW w:w="5000" w:type="pct"/>` +
    `<w:tblBorders><w:top w:val="single" w:sz="4" w:color="D0D7DE"/><w:left w:val="single" w:sz="12" w:color="64748B"/><w:bottom w:val="single" w:sz="4" w:color="D0D7DE"/><w:right w:val="single" w:sz="4" w:color="D0D7DE"/></w:tblBorders>` +
    `<w:tblCellMar><w:top w:w="100" w:type="dxa"/><w:left w:w="140" w:type="dxa"/><w:bottom w:w="100" w:type="dxa"/><w:right w:w="140" w:type="dxa"/></w:tblCellMar></w:tblPr>` +
    `<w:tblGrid><w:gridCol w:w="9638"/></w:tblGrid>` +
    `<w:tr><w:tc><w:tcPr><w:shd w:val="clear" w:color="auto" w:fill="F6F8FA"/></w:tcPr>${inner}</w:tc></w:tr></w:tbl><w:p><w:pPr><w:spacing w:after="80"/></w:pPr></w:p>`
  );
}

function kvTableXml(pairs) {
  const rows = pairs
    .map(
      ({ key, value }) =>
        `<w:tr><w:tc><w:tcPr><w:tcW w:w="2800" w:type="dxa"/><w:shd w:val="clear" w:color="auto" w:fill="F0F4FA"/></w:tcPr>` +
        `<w:p><w:pPr><w:spacing w:before="30" w:after="30"/></w:pPr>${runXml({ text: key, bold: true }, '<w:sz w:val="20"/><w:szCs w:val="20"/><w:color w:val="1F3864"/>')}</w:p></w:tc>` +
        `<w:tc><w:tcPr><w:tcW w:w="6838" w:type="dxa"/><w:shd w:val="clear" w:color="auto" w:fill="FFFFFF"/></w:tcPr>` +
        `<w:p><w:pPr><w:spacing w:before="30" w:after="30"/></w:pPr>${inlineRuns(value).map((r) => runXml(r, '<w:sz w:val="20"/><w:szCs w:val="20"/>')).join('')}</w:p></w:tc></w:tr>`,
    )
    .join('');
  const border =
    '<w:top w:val="single" w:sz="4" w:color="D0D7DE"/><w:left w:val="single" w:sz="4" w:color="D0D7DE"/><w:bottom w:val="single" w:sz="4" w:color="D0D7DE"/><w:right w:val="single" w:sz="4" w:color="D0D7DE"/><w:insideH w:val="single" w:sz="4" w:color="E2E8F0"/><w:insideV w:val="single" w:sz="4" w:color="E2E8F0"/>';
  return (
    `<w:tbl><w:tblPr><w:tblW w:w="5000" w:type="pct"/><w:tblBorders>${border}</w:tblBorders>` +
    `<w:tblCellMar><w:top w:w="60" w:type="dxa"/><w:left w:w="120" w:type="dxa"/><w:bottom w:w="60" w:type="dxa"/><w:right w:w="120" w:type="dxa"/></w:tblCellMar></w:tblPr>` +
    `<w:tblGrid><w:gridCol w:w="2800"/><w:gridCol w:w="6838"/></w:tblGrid>${rows}</w:tbl><w:p><w:pPr><w:spacing w:after="80"/></w:pPr></w:p>`
  );
}

function diagramXml(rawBlock) {
  const d = normalizeDiagramBlock(rawBlock);
  if (!d) return '';
  const border =
    '<w:top w:val="single" w:sz="6" w:color="1F3864"/><w:left w:val="single" w:sz="6" w:color="1F3864"/><w:bottom w:val="single" w:sz="6" w:color="1F3864"/><w:right w:val="single" w:sz="6" w:color="1F3864"/><w:insideH w:val="single" w:sz="4" w:color="CBD5E1"/><w:insideV w:val="single" w:sz="4" w:color="CBD5E1"/>';
  const headerRow =
    `<w:tr><w:trPr><w:cantSplit/></w:trPr><w:tc><w:tcPr><w:gridSpan w:val="2"/><w:tcW w:w="9638" w:type="dxa"/><w:shd w:val="clear" w:color="auto" w:fill="1F3864"/></w:tcPr>` +
    `<w:p><w:pPr><w:spacing w:before="40" w:after="40"/></w:pPr>${runXml(
      { text: `${d.title} (${d.kind.toUpperCase()} DIAGRAM)`, bold: true },
      '<w:color w:val="FFFFFF"/><w:sz w:val="20"/>',
    )}</w:p></w:tc></w:tr>`;
  const stageRows = d.nodes
    .map((n, i) => {
      const fill = i % 2 === 0 ? 'EEF2FF' : 'F8FAFC';
      const badge = n.badge || `Stage ${i + 1}`;
      const arrow = i < d.nodes.length - 1 ? '  ↓' : d.kind === 'cycle' ? '  ↻' : '';
      return (
        `<w:tr><w:trPr><w:cantSplit/></w:trPr>` +
        `<w:tc><w:tcPr><w:tcW w:w="2200" w:type="dxa"/><w:shd w:val="clear" w:color="auto" w:fill="DDE5FA"/><w:vAlign w:val="center"/></w:tcPr>` +
        `<w:p><w:pPr><w:spacing w:before="30" w:after="30"/></w:pPr>${runXml(
          { text: `${badge}${arrow}`, bold: true },
          '<w:color w:val="1F3864"/><w:sz w:val="18"/>',
        )}</w:p></w:tc>` +
        `<w:tc><w:tcPr><w:tcW w:w="7438" w:type="dxa"/><w:shd w:val="clear" w:color="auto" w:fill="${fill}"/><w:vAlign w:val="center"/></w:tcPr>` +
        `<w:p><w:pPr><w:spacing w:before="30" w:after="20"/></w:pPr>${runXml(
          { text: n.label, bold: true },
          '<w:color w:val="0F172A"/><w:sz w:val="19"/>',
        )}${
          n.sublabel
            ? runXml({ text: ` — ${n.sublabel}` }, '<w:color w:val="475569"/><w:sz w:val="18"/>')
            : ''
        }</w:p></w:tc></w:tr>`
      );
    })
    .join('');
  return (
    `<w:tbl><w:tblPr><w:tblW w:w="5000" w:type="pct"/><w:tblBorders>${border}</w:tblBorders>` +
    `<w:tblCellMar><w:top w:w="70" w:type="dxa"/><w:left w:w="120" w:type="dxa"/><w:bottom w:w="70" w:type="dxa"/><w:right w:w="120" w:type="dxa"/></w:tblCellMar></w:tblPr>` +
    `<w:tblGrid><w:gridCol w:w="2200"/><w:gridCol w:w="7438"/></w:tblGrid>${headerRow}${stageRows}</w:tbl>` +
    `<w:p><w:pPr><w:spacing w:after="120"/></w:pPr></w:p>`
  );
}

/**
 * Computes content-weighted proportional column shares (summing to 1) so wide
 * text columns (Address, Text, Description) get 2x-3x more width than short
 * columns (Name, Phone, ID) instead of squashing every column to equal width.
 */
export function computeColumnShares(columns, rows = [], formatCell = (v) => String(v ?? '')) {
  const cols = columns.length || 1;
  if (cols === 1) return { shares: [1], avgRowChars: 0 };
  const sample = (rows || []).slice(0, 60);
  let avgRowChars = 0;
  const weights = columns.map((col, ci) => {
    const headerLen = String(col ?? '').trim().length;
    const lens = sample
      .map((r) => String(formatCell(r?.[ci]) ?? '').trim().length)
      .filter((n) => n > 0)
      .sort((a, b) => a - b);
    const p75 = lens.length ? lens[Math.min(lens.length - 1, Math.floor(lens.length * 0.75))] : 0;
    avgRowChars += p75;
    const effective = Math.max(headerLen + 2, p75);
    return Math.min(48, Math.max(5, Math.pow(effective, 0.72)));
  });
  const total = weights.reduce((a, b) => a + b, 0) || cols;
  const minShare = Math.min(0.065, 0.75 / cols);
  let shares = weights.map((w) => Math.max(minShare, w / total));
  const sum = shares.reduce((a, b) => a + b, 0);
  shares = shares.map((s) => s / sum);
  return { shares, avgRowChars };
}

export function isWideTableBlocks(blocks, formatCell = (v) => String(v ?? '')) {
  let maxCols = 0;
  let maxRowChars = 0;
  for (const b of blocks || []) {
    if (b?.type === 'table' && Array.isArray(b.columns)) {
      maxCols = Math.max(maxCols, b.columns.length);
      if (b.columns.length >= 4) {
        const { avgRowChars } = computeColumnShares(b.columns, b.rows, formatCell);
        maxRowChars = Math.max(maxRowChars, avgRowChars);
      }
    }
  }
  return { landscape: maxCols >= 6 || maxRowChars > 130, maxCols, maxRowChars };
}

function tableXml(block, { totalWidth = 9638, compact = false } = {}) {
  const cols = block.columns.length || 1;
  const { shares } = computeColumnShares(block.columns, block.rows);
  const widths = shares.map((s) => Math.max(500, Math.round(totalWidth * s)));
  const diff = totalWidth - widths.reduce((a, b) => a + b, 0);
  widths[widths.length - 1] = Math.max(500, widths[widths.length - 1] + diff);
  const isDense = compact || cols >= 6;
  const bodySz = cols >= 12 ? '12' : cols >= 9 ? '14' : cols >= 6 ? '15' : '18';
  const headSz = cols >= 12 ? '13' : cols >= 9 ? '15' : cols >= 6 ? '16' : '19';
  const padV = isDense ? 36 : 75;
  const padH = isDense ? 55 : 110;
  const pSpacing = isDense
    ? '<w:spacing w:before="15" w:after="15" w:line="216" w:lineRule="auto"/>'
    : '<w:spacing w:before="30" w:after="30" w:line="240" w:lineRule="auto"/>';
  const numericCols = block.columns.map((_, ci) => {
    const sample = (block.rows || []).slice(0, 20).map((r) => r?.[ci]).filter((v) => v !== '' && v !== null && v !== undefined);
    return sample.length > 0 && sample.every(isNumericCell);
  });
  const cell = (text, header, colIdx, zebra) => {
    const align = !header && numericCols[colIdx] ? '<w:jc w:val="right"/>' : '';
    const fill = header ? '1F3864' : zebra ? 'F7F9FC' : 'FFFFFF';
    const textColor = header ? '<w:color w:val="FFFFFF"/>' : '<w:color w:val="1F2328"/>';
    const sz = header ? headSz : bodySz;
    const vAlign = header ? 'center' : 'top';
    return (
      `<w:tc><w:tcPr><w:tcW w:w="${widths[colIdx]}" w:type="dxa"/><w:shd w:val="clear" w:color="auto" w:fill="${fill}"/><w:vAlign w:val="${vAlign}"/></w:tcPr>` +
      `<w:p><w:pPr>${align}${pSpacing}</w:pPr>` +
      `${runXml({ text: String(text ?? ''), bold: header }, `<w:sz w:val="${sz}"/><w:szCs w:val="${sz}"/>${textColor}`)}</w:p></w:tc>`
    );
  };
  const row = (cells, header, rowIdx = 0) =>
    `<w:tr><w:trPr>${header ? '<w:tblHeader/>' : ''}<w:cantSplit/></w:trPr>` +
    `${Array.from({ length: cols }, (_, i) => cell(cells[i], header, i, !header && rowIdx % 2 === 1)).join('')}</w:tr>`;
  const border =
    '<w:top w:val="single" w:sz="6" w:color="1F3864"/><w:left w:val="single" w:sz="4" w:color="D0D7DE"/><w:bottom w:val="single" w:sz="6" w:color="1F3864"/><w:right w:val="single" w:sz="4" w:color="D0D7DE"/><w:insideH w:val="single" w:sz="4" w:color="E2E8F0"/><w:insideV w:val="single" w:sz="4" w:color="E2E8F0"/>';
  return (
    `<w:tbl><w:tblPr><w:tblW w:w="${totalWidth}" w:type="dxa"/><w:tblLayout w:type="fixed"/><w:tblBorders>${border}</w:tblBorders>` +
    `<w:tblCellMar><w:top w:w="${padV}" w:type="dxa"/><w:left w:w="${padH}" w:type="dxa"/><w:bottom w:w="${padV}" w:type="dxa"/><w:right w:w="${padH}" w:type="dxa"/></w:tblCellMar></w:tblPr>` +
    `<w:tblGrid>${widths.map((w) => `<w:gridCol w:w="${w}"/>`).join('')}</w:tblGrid>` +
    row(block.columns, true) +
    (block.rows || []).map((r, ri) => row(r, false, ri)).join('') +
    '</w:tbl><w:p><w:pPr><w:spacing w:after="100"/></w:pPr></w:p>'
  );
}

const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:docDefaults><w:rPrDefault><w:rPr>${FONT}<w:sz w:val="21"/><w:szCs w:val="21"/><w:color w:val="1F2328"/><w:lang w:val="en-IN" w:bidi="ta-IN"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="140" w:line="288" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:before="0" w:after="240"/><w:pBdr><w:bottom w:val="single" w:sz="12" w:space="8" w:color="2F5496"/></w:pBdr></w:pPr><w:rPr><w:b/><w:color w:val="1F3864"/><w:sz w:val="42"/><w:szCs w:val="42"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:pPr><w:keepNext/><w:spacing w:before="280" w:after="120"/><w:pBdr><w:bottom w:val="single" w:sz="4" w:space="4" w:color="D0D7DE"/></w:pBdr><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:color w:val="1F3864"/><w:sz w:val="30"/><w:szCs w:val="30"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:pPr><w:keepNext/><w:spacing w:before="220" w:after="90"/><w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:b/><w:color w:val="2F5496"/><w:sz w:val="25"/><w:szCs w:val="25"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:basedOn w:val="Normal"/><w:pPr><w:keepNext/><w:spacing w:before="160" w:after="60"/><w:outlineLvl w:val="2"/></w:pPr><w:rPr><w:b/><w:color w:val="334E68"/><w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="ListBullet"><w:name w:val="List Bullet"/><w:basedOn w:val="Normal"/><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr><w:spacing w:before="20" w:after="80" w:line="276" w:lineRule="auto"/><w:ind w:left="540" w:hanging="270"/></w:pPr></w:style>
<w:style w:type="paragraph" w:styleId="ListNumber"><w:name w:val="List Number"/><w:basedOn w:val="Normal"/><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr><w:spacing w:before="20" w:after="80" w:line="276" w:lineRule="auto"/><w:ind w:left="540" w:hanging="270"/></w:pPr></w:style>
</w:styles>`;

const NUMBERING = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="singleLevel"/><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="540" w:hanging="270"/></w:pPr><w:rPr><w:color w:val="2F5496"/></w:rPr></w:lvl></w:abstractNum>
<w:abstractNum w:abstractNumId="1"><w:multiLevelType w:val="singleLevel"/><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="540" w:hanging="270"/></w:pPr><w:rPr><w:b/><w:color w:val="2F5496"/></w:rPr></w:lvl></w:abstractNum>
<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
<w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>
</w:numbering>`;

export function toDocx({ title, blocks, header, pageNumbers = false, nativeCharts = false }) {
  const cleanTitle = stripInlineRefs(title || '');
  const cleanHeader = stripInlineRefs(header || '');
  const cleanBlocks = stripDuplicateTitleHeading(normalizeDocumentBlocks(blocks), cleanTitle);
  const layout = isWideTableBlocks(cleanBlocks);
  const tableWidth = layout.landscape ? 15704 : 9638; // A4 landscape (10mm margins) vs portrait (20mm margins)
  const body = [];
  const charts = [];
  if (cleanTitle) body.push(paraXml(cleanTitle, { style: 'Title' }));
  for (const b of cleanBlocks) {
    if (b.type === 'heading') body.push(paraXml(b.text, { style: `Heading${Math.min(3, Math.max(1, b.level || 1))}` }));
    else if (b.type === 'paragraph')
      body.push(
        paraXml(b.text, {
          italic: b.italic,
          extra: b.italic ? '<w:color w:val="57606A"/>' : '',
        }),
      );
    else if (b.type === 'callout') body.push(calloutXml(b.text));
    else if (b.type === 'kv' && b.pairs?.length) body.push(kvTableXml(b.pairs));
    else if (b.type === 'code') body.push(codeBlockXml(b.text));
    else if (b.type === 'bullets')
      for (const item of b.items) body.push(paraXml(item, { style: 'ListBullet' }));
    else if (b.type === 'numbered')
      for (const item of b.items) body.push(paraXml(item, { style: 'ListNumber' }));
    else if (b.type === 'table') body.push(tableXml(b, { totalWidth: tableWidth, compact: layout.landscape }));
    else if (b.type === 'diagram') body.push(diagramXml(b));
    else if (b.type === 'divider')
      body.push(
        '<w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="CBD5E1"/></w:pBdr><w:spacing w:before="120" w:after="160"/></w:pPr></w:p>',
      );
    else if (b.type === 'pagebreak') body.push('<w:p><w:r><w:br w:type="page"/></w:r></w:p>');
    else if (b.type === 'chart') {
      let part = null;
      if (nativeCharts)
        try {
          part = chartXml(b);
        } catch {
          part = null;
        }
      if (part) {
        const n = charts.length + 1;
        charts.push({ name: `word/charts/chart${n}.xml`, data: part, id: `rIdChart${n}` });
        body.push(
          `<w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="5760000" cy="3240000"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:docPr id="${1000 + n}" name="Chart ${n}"/><wp:cNvGraphicFramePr/><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="${CHART_URI}"><c:chart xmlns:c="${CHART_URI}" r:id="rIdChart${n}"/></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`,
        );
      } else if (b.title) body.push(paraXml(b.title, { style: 'Heading3' }));
      const series = Array.isArray(b.series)
        ? b.series
        : [{ name: b.valueTitle || 'Value', values: b.values || [] }];
      body.push(
        tableXml(
          Array.isArray(b.points) && b.points.length
            ? { columns: [b.xTitle || 'X', b.yTitle || 'Y'], rows: b.points.slice(0, 200) }
            : {
                columns: [
                  b.labelTitle || b.xTitle || 'Item',
                  ...series.map((s) => s.name || b.valueTitle || 'Value'),
                ],
                rows: (b.labels || []).map((l, i) => [l, ...series.map((s) => s.values?.[i])]),
              },
        ),
      );
    }
  }
  const withHeader = typeof cleanHeader === 'string' && cleanHeader.trim();
  const refs =
    (withHeader ? '<w:headerReference w:type="default" r:id="rIdHdr1"/>' : '') +
    (pageNumbers ? '<w:footerReference w:type="default" r:id="rIdFtr1"/>' : '');
  const pgSz = layout.landscape
    ? '<w:pgSz w:w="16838" w:h="11906" w:orient="landscape"/>'
    : '<w:pgSz w:w="11906" w:h="16838"/>';
  const pgMar = layout.landscape
    ? '<w:pgMar w:top="567" w:right="567" w:bottom="567" w:left="567" w:header="360" w:footer="360" w:gutter="0"/>'
    : '<w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="567" w:footer="567" w:gutter="0"/>';
  const document =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><w:body>' +
    body.join('') +
    `<w:sectPr>${refs}${pgSz}${pgMar}</w:sectPr>` +
    '</w:body></w:document>';
  const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
  const fld = (instr) =>
    `<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> ${instr} </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>1</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>`;
  const extraParts = [];
  if (withHeader)
    extraParts.push({
      name: 'word/header1.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:hdr ${W}><w:p><w:pPr><w:jc w:val="right"/></w:pPr>${runXml({ text: cleanHeader.trim() }, '<w:color w:val="64748B"/><w:sz w:val="16"/>')}</w:p></w:hdr>`,
    });
  if (pageNumbers)
    extraParts.push({
      name: 'word/footer1.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:ftr ${W}><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:rPr>${FONT}<w:color w:val="64748B"/><w:sz w:val="16"/></w:rPr><w:t xml:space="preserve">Page </w:t></w:r>${fld('PAGE')}<w:r><w:rPr>${FONT}<w:color w:val="64748B"/><w:sz w:val="16"/></w:rPr><w:t xml:space="preserve"> of </w:t></w:r>${fld('NUMPAGES')}</w:p></w:ftr>`,
    });
  return zip([
    {
      name: '[Content_Types].xml',
      data:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
        '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
        '<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>' +
        (withHeader
          ? '<Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>'
          : '') +
        (pageNumbers
          ? '<Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>'
          : '') +
        charts
          .map((c) => `<Override PartName="/${c.name}" ContentType="${CHART_CONTENT_TYPE}"/>`)
          .join('') +
        '</Types>',
    },
    {
      name: '_rels/.rels',
      data:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    },
    {
      name: 'word/_rels/document.xml.rels',
      data:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
        '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>' +
        (withHeader
          ? '<Relationship Id="rIdHdr1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/>'
          : '') +
        (pageNumbers
          ? '<Relationship Id="rIdFtr1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>'
          : '') +
        charts
          .map(
            (c) =>
              `<Relationship Id="${c.id}" Type="${CHART_REL_TYPE}" Target="${c.name.slice('word/'.length)}"/>`,
          )
          .join('') +
        '</Relationships>',
    },
    { name: 'word/document.xml', data: document },
    { name: 'word/styles.xml', data: STYLES },
    { name: 'word/numbering.xml', data: NUMBERING },
    ...extraParts,
    ...charts.map((c) => ({ name: c.name, data: c.data })),
  ]);
}

// ---------- HTML (for PDF & web export) ----------
const html = (s) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

export const inlineHtml = (text) =>
  inlineRuns(text)
    .map((r) => {
      const escaped = html(r.text);
      if (r.code) return `<code>${escaped}</code>`;
      if (r.bold && r.italic) return `<b><i>${escaped}</i></b>`;
      if (r.bold) return `<b>${escaped}</b>`;
      if (r.italic) return `<i>${escaped}</i>`;
      return escaped;
    })
    .join('');

export const DOCUMENT_HTML_CSS = `
@page { size: A4; margin: 18mm 16mm 20mm; }
* { box-sizing: border-box; }
body { font-family: "Segoe UI", "Nirmala UI", "Latha", "Noto Sans Devanagari", "Noto Sans Tamil", "Noto Sans Kannada", "Noto Sans Telugu", "Noto Sans Malayalam", -apple-system, BlinkMacSystemFont, Arial, sans-serif; font-size: 10.5pt; line-height: 1.58; color: #1e293b; max-width: 820px; margin: 0 auto; }
h1.title { font-size: 21pt; font-weight: 700; color: #1f3864; margin: 0 0 14pt; padding-bottom: 8pt; border-bottom: 2.5px solid #2f5496; letter-spacing: -0.01em; }
h2 { font-size: 14.5pt; font-weight: 700; color: #1f3864; margin: 18pt 0 7pt; padding-bottom: 3pt; border-bottom: 1px solid #e2e8f0; break-after: avoid; page-break-after: avoid; }
h3 { font-size: 12pt; font-weight: 600; color: #2f5496; margin: 14pt 0 5pt; break-after: avoid; page-break-after: avoid; }
h4, h5, h6 { font-size: 10.8pt; font-weight: 600; color: #334e68; margin: 11pt 0 4pt; break-after: avoid; page-break-after: avoid; }
p { margin: 0 0 8.5pt; }
p.note { color: #64748b; font-style: italic; font-size: 9.5pt; }
ul, ol { margin: 0 0 10pt 0; padding-left: 20pt; }
li { margin: 0 0 4pt; }
li::marker { color: #2f5496; font-weight: 600; }
blockquote.callout { margin: 10pt 0 12pt; padding: 9pt 12pt; background: #f0f4fa; border-left: 3.5px solid #2f5496; border-radius: 0 4pt 4pt 0; color: #1e293b; break-inside: avoid; }
table { border-collapse: collapse; width: 100%; margin: 8pt 0 14pt; font-size: 9pt; page-break-inside: auto; }
thead { display: table-header-group; }
tr { break-inside: avoid; page-break-inside: avoid; }
th { background: #1f3864; color: #ffffff; font-weight: 600; text-align: left; border: 1px solid #1f3864; padding: 5.5pt 7pt; }
td { border: 1px solid #d0d7de; padding: 5pt 7pt; vertical-align: top; color: #1e293b; }
td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
tbody tr:nth-child(even) td { background: #f7f9fc; }
table.kv-table { border: 1px solid #d0d7de; }
table.kv-table td.kv-key { width: 30%; background: #f0f4fa; font-weight: 600; color: #1f3864; border-right: 1px solid #d0d7de; }
table.kv-table td.kv-val { background: #ffffff; }
code { font-family: Consolas, "Courier New", monospace; font-size: 9pt; background: #f1f5f9; padding: 1pt 3.5pt; border-radius: 3pt; color: #0f172a; }
pre.code { font-family: Consolas, "Courier New", monospace; font-size: 8.8pt; background: #f6f8fa; border: 1px solid #d0d7de; border-left: 3px solid #64748b; border-radius: 4pt; padding: 8pt 10pt; white-space: pre-wrap; word-break: break-word; margin: 6pt 0 12pt; break-inside: avoid; }
hr.divider { border: 0; border-top: 1px solid #cbd5e1; margin: 14pt 0; }
figure { margin: 10pt 0 14pt; break-inside: avoid; page-break-inside: avoid; }
figure.diagram-figure { margin: 12pt 0 16pt; text-align: center; break-inside: avoid; page-break-inside: avoid; }
figure.diagram-figure svg { max-width: 100%; height: auto; }
.pb { page-break-after: always; break-after: page; }
`;

export function renderHtmlTable(columns, rows, formatCell = (v) => String(v ?? '')) {
  const { shares } = computeColumnShares(columns, rows, formatCell);
  const colgroup = `<colgroup>${shares
    .map((s) => `<col style="width:${(s * 100).toFixed(2)}%"/>`)
    .join('')}</colgroup>`;
  const numericCols = columns.map((_, ci) => {
    const sample = (rows || []).slice(0, 20).map((r) => r?.[ci]).filter((v) => v !== '' && v !== null && v !== undefined);
    return sample.length > 0 && sample.every(isNumericCell);
  });
  const head = columns
    .map((c, i) => `<th${numericCols[i] ? ' class="num"' : ''}>${html(c)}</th>`)
    .join('');
  const body = (rows || [])
    .map(
      (r) =>
        `<tr>${columns
          .map((_, i) => `<td${numericCols[i] ? ' class="num"' : ''}>${html(formatCell(r?.[i]))}</td>`)
          .join('')}</tr>`,
    )
    .join('');
  return `<table>${colgroup}<thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

export function toHtml({ title, blocks }) {
  const cleanTitle = stripInlineRefs(title || '');
  const cleanBlocks = normalizeDocumentBlocks(blocks);
  const body = [];
  if (cleanTitle) body.push(`<h1 class="title">${html(cleanTitle)}</h1>`);
  for (const b of cleanBlocks) {
    if (b.type === 'heading')
      body.push(`<h${Math.min(6, (b.level || 1) + 1)}>${inlineHtml(b.text)}</h${Math.min(6, (b.level || 1) + 1)}>`);
    else if (b.type === 'paragraph')
      body.push(`<p${b.italic ? ' class="note"' : ''}>${inlineHtml(b.text)}</p>`);
    else if (b.type === 'callout')
      body.push(`<blockquote class="callout">${inlineHtml(b.text)}</blockquote>`);
    else if (b.type === 'kv' && b.pairs?.length)
      body.push(
        `<table class="kv-table"><tbody>${b.pairs
          .map(({ key, value }) => `<tr><td class="kv-key">${html(key)}</td><td class="kv-val">${inlineHtml(value)}</td></tr>`)
          .join('')}</tbody></table>`,
      );
    else if (b.type === 'bullets')
      body.push(`<ul>${b.items.map((i) => `<li>${inlineHtml(i)}</li>`).join('')}</ul>`);
    else if (b.type === 'numbered')
      body.push(`<ol>${b.items.map((i) => `<li>${inlineHtml(i)}</li>`).join('')}</ol>`);
    else if (b.type === 'code') body.push(`<pre class="code">${html(b.text)}</pre>`);
    else if (b.type === 'divider') body.push('<hr class="divider"/>');
    else if (b.type === 'pagebreak') body.push('<div class="pb"></div>');
    else if (b.type === 'table') body.push(renderHtmlTable(b.columns, b.rows));
    else if (b.type === 'diagram') {
      const svg = diagramToSvg(b);
      if (svg) body.push(`<figure class="diagram-figure">${svg}</figure>`);
    }
  }
  const layout = isWideTableBlocks(cleanBlocks);
  const wideCss = layout.landscape
    ? `\n@page { size: A4 landscape; margin: 10mm 8mm 12mm; }\ntable:not(.kv-table) { table-layout: fixed; width: 100%; font-size: ${layout.maxCols >= 12 ? '6pt' : layout.maxCols >= 9 ? '7pt' : '7.5pt'}; line-height: 1.25; }\ntable:not(.kv-table) th, table:not(.kv-table) td { padding: 2.5pt 4pt; vertical-align: top; overflow-wrap: break-word; word-wrap: break-word; }`
    : `\ntable:not(.kv-table) { table-layout: fixed; width: 100%; }\ntable:not(.kv-table) th, table:not(.kv-table) td { vertical-align: top; overflow-wrap: break-word; word-wrap: break-word; }`;
  const pdfCsp =
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:;">`;
  return `<!doctype html><html><head><meta charset="utf-8">${pdfCsp}<title>${html(cleanTitle || 'Report')}</title><style>${DOCUMENT_HTML_CSS}${wideCss}</style></head><body>${body.join('\n')}</body></html>`;
}

// ---------- PDF via Edge/Chrome headless ----------
let registryBrowsers;
function registryBrowserPaths() {
  if (registryBrowsers !== undefined) return registryBrowsers;
  registryBrowsers = [];
  if (process.platform !== 'win32') return registryBrowsers;
  for (const exe of ['msedge.exe', 'chrome.exe', 'brave.exe']) {
    for (const hive of ['HKLM', 'HKCU']) {
      try {
        const out = execFileSync(
          'reg',
          ['query', `${hive}\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exe}`, '/ve'],
          { encoding: 'utf8', windowsHide: true, timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'] },
        );
        const m = out.match(/REG_(?:EXPAND_)?SZ\s+(.+\.exe)/i);
        if (m) registryBrowsers.push(m[1].trim().replace(/^"|"$/g, ''));
      } catch {
        /* not registered */
      }
    }
  }
  return registryBrowsers;
}

export function findBrowsers(env = process.env, exists = fsSync.existsSync) {
  const list = [];
  if (env.CHANAKYA_PDF_BROWSER && exists(env.CHANAKYA_PDF_BROWSER))
    list.push(env.CHANAKYA_PDF_BROWSER);
  const roots = [
    env.ProgramFiles,
    env['ProgramFiles(x86)'],
    env.ProgramW6432,
    env.LOCALAPPDATA,
    ...(process.platform === 'win32' ? ['C:\\Program Files', 'C:\\Program Files (x86)'] : []),
  ].filter(Boolean);
  // Prefer Chrome first when installed (fewer corporate Edge startup delays), then Edge, then Brave.
  const candidates = [...new Set(roots)].flatMap((r) => [
    path.join(r, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(r, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(r, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
  ]);
  if (process.platform !== 'win32')
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/microsoft-edge',
    );
  for (const c of candidates) if (exists(c)) list.push(c);
  if (env === process.env) {
    for (const c of registryBrowserPaths()) if (exists(c)) list.push(c);
  }
  const seen = new Set();
  return list.filter((p) => {
    const key = p.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function findBrowser(env = process.env, exists = fsSync.existsSync) {
  return findBrowsers(env, exists)[0] || null;
}

function killProcessTree(child) {
  if (!child) return;
  if (child.exitCode !== null || child.signalCode !== null) {
    try {
      child.unref?.();
    } catch {
      /* ignore */
    }
    return;
  }
  try {
    if (process.platform === 'win32' && Number.isSafeInteger(child.pid)) {
      execFileSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 3000,
      });
      child.unref?.();
      return;
    }
  } catch {
    /* fall through to child.kill() */
  }
  try {
    child.kill('SIGKILL');
  } catch {
    /* already exited */
  }
  try {
    child.unref?.();
  } catch {
    /* ignore */
  }
}

export async function htmlToPdf(htmlText, { electron = true, ...options } = {}) {
  const viaBrowser = await browserHtmlToPdf(htmlText, options).catch(() => null);
  if (viaBrowser || !electron) return viaBrowser;
  return electronHtmlToPdf(htmlText, { timeoutMs: options.timeoutMs }).catch(() => null);
}

async function runSingleBrowserPdf(
  browser,
  htmlText,
  { timeoutMs = 25_000, spawnImpl = spawn, signal, headlessFlag = '--headless=new' } = {},
) {
  if (!browser) return null;
  if (signal?.aborted) return null;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chanakya-pdf-'));
  const input = path.join(dir, 'report.html');
  const output = path.join(dir, 'report.pdf');
  const profile = path.join(dir, 'profile');
  try {
    await fs.writeFile(input, htmlText, 'utf8');
    const complete = async () => {
      const pdf = await fs.readFile(output).catch(() => null);
      return pdf &&
        pdf.length > 100 &&
        pdf.subarray(0, 5).toString('latin1') === '%PDF-' &&
        pdf.subarray(-2048).toString('latin1').includes('%%EOF')
        ? pdf
        : null;
    };
    const headlessShell = /headless[_-]shell/i.test(path.basename(browser));
    const args = [
      ...(headlessShell ? [] : [headlessFlag]),
      // `--no-sandbox` prevents Windows Edge/Chrome headless from hanging indefinitely inside
      // restricted desktop/enterprise sessions when printing local static HTML.
      // Avoid `--disable-software-rasterizer` / `--run-all-compositor-stages-before-draw`:
      // on Windows Microsoft Edge they stall headless PDF printing indefinitely.
      '--no-sandbox',
      '--disable-gpu',
      '--disable-crash-reporter',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      '--disable-javascript',
      '--proxy-server=http://127.0.0.1:0',
      '--host-resolver-rules=MAP * ~NOTFOUND',
      '--disable-sync',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-default-apps',
      '--disable-dev-shm-usage',
      '--no-pdf-header-footer',
      `--user-data-dir=${profile}`,
      `--print-to-pdf=${output}`,
      `file:///${input.replace(/\\/g, '/').replace(/^\/+/, '')}`,
    ];
    const pdf = await new Promise((resolve) => {
      let done = false;
      let child;
      const finish = async () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        clearInterval(poll);
        signal?.removeEventListener?.('abort', onAbort);
        const result = await complete();
        killProcessTree(child);
        resolve(result);
      };
      const onAbort = () => finish();
      const poll = setInterval(async () => {
        if (!done && (await complete())) finish();
      }, 200);
      const timer = setTimeout(finish, timeoutMs);
      signal?.addEventListener?.('abort', onAbort, { once: true });
      try {
        child = spawnImpl(browser, args, { windowsHide: true, stdio: 'ignore', shell: false });
      } catch {
        return finish();
      }
      child.on('error', finish);
      child.on('close', finish);
    });
    return pdf;
  } finally {
    fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function browserHtmlToPdf(
  htmlText,
  { browser, timeoutMs = 25_000, spawnImpl = spawn, signal } = {},
) {
  // Explicit `browser: null` (e.g. unit tests verifying missing-browser fallback) returns null.
  if (browser === null) return null;
  const browsers = browser ? [browser] : findBrowsers();
  if (!browsers.length) return null;
  const perAttemptMs = Math.max(8_000, Math.min(timeoutMs, 35_000));
  for (const candidate of browsers) {
    if (signal?.aborted) return null;
    const pdf = await runSingleBrowserPdf(candidate, htmlText, {
      timeoutMs: perAttemptMs,
      spawnImpl,
      signal,
      headlessFlag: '--headless=new',
    });
    if (pdf) return pdf;
  }
  return null;
}

export function tableReportBlocks(tables, { maxRows = 500 } = {}) {
  const blocks = [];
  for (const t of tables) {
    if (tables.length > 1) blocks.push({ type: 'heading', level: 2, text: t.name });
    blocks.push({
      type: 'paragraph',
      text: `${t.rows.length.toLocaleString('en-IN')} row(s), ${t.columns.length} column(s).${t.rows.length > maxRows ? ` The first ${maxRows} rows are shown; the Excel file has all rows.` : ''}`,
    });
    blocks.push({
      type: 'table',
      columns: t.columns.map(String),
      rows: t.rows
        .slice(0, maxRows)
        .map((r) => r.map((v) => (v === null || v === undefined ? '' : String(v)))),
    });
  }
  return blocks;
}

export const tempId = () => randomUUID();
