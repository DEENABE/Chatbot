import { zip } from '../fileagent/writers.js';
import { inlineRuns } from '../fileagent/documents.js';
import { CHART_CONTENT_TYPE, CHART_REL_TYPE, CHART_URI, chartXml, normalizeChart } from './charts.js';
import { DocIntelError } from './errors.js';
import { display } from './values.js';

/**
 * PowerPoint (.pptx) writer with no external dependency. Slides are laid out
 * from content, so the slide count follows the data: long bullet lists and big
 * tables continue on extra slides, and a slide with nothing on it is never written.
 *
 * deck: { title, subtitle?, slides: Slide[] }
 *   Slide = { kind: 'title', title, subtitle }
 *         | { kind: 'bullets', title, bullets: string[] }
 *         | { kind: 'text', title, text }
 *         | { kind: 'table', title, columns, rows }
 *         | { kind: 'chart', title, chart, caption? }
 *         | { kind: 'stats', title, stats: [{ label, value }] }   (big-number tiles)
 */

export const PPTX_MIME = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
const W = 12192000; // 16:9
const H = 6858000;
const M = 457200; // 0.5 inch margin
const BULLETS_PER_SLIDE = 7;
const ROWS_PER_SLIDE = 12;
const COLS_PER_SLIDE = 7;
const TEXT_PER_SLIDE = 900;
const MAX_SLIDES = 80;

const esc = (s) =>
  String(s ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const NS =
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';

const run = (text, { size = 1800, bold = false, italic = false, color = '1F2328' } = {}) =>
  `<a:r><a:rPr lang="en-US" sz="${size}"${bold ? ' b="1"' : ''}${italic ? ' i="1"' : ''} dirty="0"><a:solidFill><a:srgbClr val="${color}"/></a:solidFill><a:latin typeface="Segoe UI"/><a:cs typeface="Nirmala UI"/></a:rPr><a:t>${esc(text)}</a:t></a:r>`;

const richRuns = (text, opts = {}) =>
  inlineRuns(text)
    .map((r) =>
      run(r.text, {
        ...opts,
        bold: opts.bold || r.bold,
        italic: opts.italic || r.italic,
      }),
    )
    .join('');

function textBox(id, name, { x, y, cx, cy }, paragraphs, { anchor = 't' } = {}) {
  return (
    `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${esc(name)}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>` +
    `<p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr>` +
    `<p:txBody><a:bodyPr wrap="square" lIns="91440" tIns="45720" rIns="91440" bIns="45720" anchor="${anchor}"><a:normAutofit/></a:bodyPr><a:lstStyle/>${paragraphs.join('')}</p:txBody></p:sp>`
  );
}

const titleShape = (text) =>
  textBox(2, 'Title', { x: M, y: 300000, cx: W - 2 * M, cy: 800000 }, [`<a:p>${run(text, { size: 2800, bold: true, color: '1F3864' })}</a:p>`], { anchor: 'b' }) +
  `<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="3" name="Rule"/><p:cNvCxnSpPr/><p:nvPr/></p:nvCxnSpPr><p:spPr><a:xfrm><a:off x="${M}" y="1150000"/><a:ext cx="${W - 2 * M}" cy="0"/></a:xfrm><a:prstGeom prst="line"><a:avLst/></a:prstGeom><a:ln w="19050"><a:solidFill><a:srgbClr val="2F5496"/></a:solidFill></a:ln></p:spPr></p:cxnSp>`;

const BODY = { x: M, y: 1300000, cx: W - 2 * M, cy: H - 1300000 - 500000 };

function tableFrame(id, columns, rows) {
  const colW = Math.floor(BODY.cx / columns.length);
  const rowH = 370840;
  const cell = (text, header, zebra) =>
    `<a:tc><a:txBody><a:bodyPr anchor="ctr"/><a:lstStyle/><a:p>${run(String(text).slice(0, 80), { size: header ? 1200 : 1100, bold: header, color: header ? 'FFFFFF' : '1F2328' })}</a:p></a:txBody><a:tcPr marL="68580" marR="68580" marT="34290" marB="34290">` +
    ['lnL', 'lnR', 'lnT', 'lnB'].map((l) => `<a:${l} w="6350"><a:solidFill><a:srgbClr val="${header ? '1F3864' : 'D0D7DE'}"/></a:solidFill></a:${l}>`).join('') +
    `${header ? '<a:solidFill><a:srgbClr val="1F3864"/></a:solidFill>' : zebra ? '<a:solidFill><a:srgbClr val="F7F9FC"/></a:solidFill>' : '<a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill>'}</a:tcPr></a:tc>`;
  const tr = (values, header, ri = 0) => `<a:tr h="${rowH}">${values.map((v) => cell(display(v), header, !header && ri % 2 === 1)).join('')}</a:tr>`;
  return (
    `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="${id}" name="Table ${id}"/><p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr><p:nvPr/></p:nvGraphicFramePr>` +
    `<p:xfrm><a:off x="${BODY.x}" y="${BODY.y}"/><a:ext cx="${colW * columns.length}" cy="${rowH * (rows.length + 1)}"/></p:xfrm>` +
    `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr firstRow="1" bandRow="1"/><a:tblGrid>${columns.map(() => `<a:gridCol w="${colW}"/>`).join('')}</a:tblGrid>` +
    tr(columns, true) +
    rows.map((r, ri) => tr(columns.map((_, i) => r[i]), false, ri)).join('') +
    `</a:tbl></a:graphicData></a:graphic></p:graphicFrame>`
  );
}

const chartFrame = (id, relId) =>
  `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="${id}" name="Chart ${id}"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>` +
  `<p:xfrm><a:off x="${BODY.x + 600000}" y="${BODY.y}"/><a:ext cx="${BODY.cx - 1200000}" cy="${BODY.cy - 300000}"/></p:xfrm>` +
  `<a:graphic><a:graphicData uri="${CHART_URI}"><c:chart xmlns:c="${CHART_URI}" r:id="${relId}"/></a:graphicData></a:graphic></p:graphicFrame>`;

function chunk(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

function splitText(text) {
  const parts = [];
  let current = '';
  for (const para of String(text).split(/\n{2,}|\r?\n/).map((p) => p.trim()).filter(Boolean)) {
    if (current && current.length + para.length > TEXT_PER_SLIDE) {
      parts.push(current);
      current = '';
    }
    current = current ? `${current}\n${para}` : para.slice(0, TEXT_PER_SLIDE * 2);
  }
  if (current) parts.push(current);
  return parts;
}

/** Content → concrete slides (pagination, no empty slides). */
export function layoutSlides(deck) {
  const out = [];
  const cont = (title, i) => (i ? `${title} (continued)` : title);
  for (const s of deck.slides || []) {
    const title = String(s.title || deck.title || '').slice(0, 120);
    if (s.kind === 'title') {
      if (s.title || s.subtitle) out.push({ kind: 'title', title: s.title || deck.title, subtitle: s.subtitle || '' });
    } else if (s.kind === 'bullets') {
      const items = (s.bullets || []).map((b) => String(b).trim()).filter(Boolean);
      chunk(items, BULLETS_PER_SLIDE).forEach((part, i) => out.push({ kind: 'bullets', title: cont(title, i), bullets: part }));
    } else if (s.kind === 'text') {
      splitText(s.text || '').forEach((part, i) => out.push({ kind: 'text', title: cont(title, i), text: part }));
    } else if (s.kind === 'table') {
      const columns = (s.columns || []).slice(0, COLS_PER_SLIDE).map(String);
      const rows = (s.rows || []).filter((r) => Array.isArray(r) && r.some((v) => display(v).trim()));
      if (!columns.length || !rows.length) continue;
      const note = (s.columns || []).length > COLS_PER_SLIDE ? ` — first ${COLS_PER_SLIDE} of ${s.columns.length} columns` : '';
      chunk(rows, ROWS_PER_SLIDE).forEach((part, i) => out.push({ kind: 'table', title: `${cont(title, i)}${note}`, columns, rows: part }));
    } else if (s.kind === 'chart') {
      try {
        out.push({ kind: 'chart', title, chart: normalizeChart(s.chart), caption: s.caption || '' });
      } catch {
        /* a chart without numeric data is left out rather than drawn empty */
      }
    } else if (s.kind === 'stats') {
      const stats = (s.stats || []).filter((x) => x && display(x.value).trim()).slice(0, 8);
      if (stats.length) out.push({ kind: 'stats', title, stats });
    }
  }
  if (out.length > MAX_SLIDES) {
    const kept = out.slice(0, MAX_SLIDES - 1);
    kept.push({ kind: 'bullets', title: 'More content', bullets: [`${out.length - kept.length} further slide(s) were not added. Ask for a Word or Excel export to get everything.`] });
    return kept;
  }
  return out;
}

function slideXml(slide, index, chartRelId) {
  const shapes = [];
  if (slide.kind === 'title') {
    shapes.push(
      `<p:sp><p:nvSpPr><p:cNvPr id="4" name="Band"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="2400000"/><a:ext cx="${W}" cy="2100000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="1F3864"/></a:solidFill><a:ln><a:noFill/></a:ln></p:spPr></p:sp>`,
      textBox(2, 'Title', { x: M, y: 2500000, cx: W - 2 * M, cy: 1200000 }, [`<a:p>${run(slide.title, { size: 3600, bold: true, color: 'FFFFFF' })}</a:p>`], { anchor: 'b' }),
    );
    if (slide.subtitle)
      shapes.push(textBox(3, 'Subtitle', { x: M, y: 3700000, cx: W - 2 * M, cy: 700000 }, [`<a:p>${run(slide.subtitle, { size: 1800, color: 'D9E2F3' })}</a:p>`]));
  } else {
    shapes.push(titleShape(slide.title));
    if (slide.kind === 'bullets')
      shapes.push(
        textBox(
          4,
          'Body',
          BODY,
          slide.bullets.map(
            (b) =>
              `<a:p><a:pPr marL="342900" indent="-342900"><a:spcBef><a:spcPts val="700"/></a:spcBef><a:buFont typeface="Arial"/><a:buChar char="•"/></a:pPr>${richRuns(b.slice(0, 400), { size: 1900 })}</a:p>`,
          ),
        ),
      );
    else if (slide.kind === 'text')
      shapes.push(textBox(4, 'Body', BODY, slide.text.split('\n').map((p) => `<a:p><a:pPr><a:spcAft><a:spcPts val="700"/></a:spcAft></a:pPr>${richRuns(p, { size: 1650 })}</a:p>`)));
    else if (slide.kind === 'table') shapes.push(tableFrame(4, slide.columns, slide.rows));
    else if (slide.kind === 'chart') {
      shapes.push(chartFrame(4, chartRelId));
      if (slide.caption)
        shapes.push(textBox(5, 'Caption', { x: M, y: H - 600000, cx: W - 2 * M, cy: 400000 }, [`<a:p>${run(slide.caption, { size: 1200, color: '57606A' })}</a:p>`]));
    } else if (slide.kind === 'stats') {
      const per = Math.min(4, slide.stats.length);
      const tileW = Math.floor((BODY.cx - (per - 1) * 228600) / per);
      slide.stats.forEach((s, i) => {
        const x = BODY.x + (i % per) * (tileW + 228600);
        const y = BODY.y + Math.floor(i / per) * 1900000;
        shapes.push(
          `<p:sp><p:nvSpPr><p:cNvPr id="${10 + i}" name="Tile ${i + 1}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${tileW}" cy="1700000"/></a:xfrm><a:prstGeom prst="roundRect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="EEF2F9"/></a:solidFill><a:ln><a:noFill/></a:ln></p:spPr>` +
            `<p:txBody><a:bodyPr wrap="square" anchor="ctr"><a:normAutofit/></a:bodyPr><a:lstStyle/><a:p><a:pPr algn="ctr"/>${run(display(s.value).slice(0, 24), { size: 3200, bold: true, color: '1F3864' })}</a:p><a:p><a:pPr algn="ctr"/>${run(String(s.label).slice(0, 60), { size: 1400, color: '57606A' })}</a:p></p:txBody></p:sp>`,
        );
      });
    }
  }
  shapes.push(textBox(90, 'Slide number', { x: W - M - 1200000, y: H - 450000, cx: 1200000, cy: 300000 }, [`<a:p><a:pPr algn="r"/>${run(String(index + 1), { size: 1000, color: '8C959F' })}</a:p>`]));
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sld ${NS}><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>` +
    shapes.join('') +
    `</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`
  );
}

const THEME = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Chanakya"><a:themeElements><a:clrScheme name="Chanakya"><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="1F3864"/></a:dk2><a:lt2><a:srgbClr val="E7E6E6"/></a:lt2><a:accent1><a:srgbClr val="2F5496"/></a:accent1><a:accent2><a:srgbClr val="C55A11"/></a:accent2><a:accent3><a:srgbClr val="548235"/></a:accent3><a:accent4><a:srgbClr val="BF8F00"/></a:accent4><a:accent5><a:srgbClr val="7030A0"/></a:accent5><a:accent6><a:srgbClr val="2E75B6"/></a:accent6><a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink></a:clrScheme><a:fontScheme name="Chanakya"><a:majorFont><a:latin typeface="Segoe UI"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="Segoe UI"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme><a:fmtScheme name="Chanakya"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst><a:lnStyleLst><a:ln w="6350"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="12700"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="19050"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst><a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst><a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme></a:themeElements><a:objectDefaults/><a:extraClrSchemeLst/></a:theme>`;

const EMPTY_TREE = `<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr></p:spTree>`;
const MASTER = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sldMaster ${NS}><p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>${EMPTY_TREE}</p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst><p:txStyles><p:titleStyle><a:lvl1pPr><a:defRPr sz="3200"/></a:lvl1pPr></p:titleStyle><p:bodyStyle><a:lvl1pPr><a:defRPr sz="2000"/></a:lvl1pPr></p:bodyStyle><p:otherStyle><a:lvl1pPr><a:defRPr sz="1800"/></a:lvl1pPr></p:otherStyle></p:txStyles></p:sldMaster>`;
const LAYOUT = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sldLayout ${NS} type="blank" preserve="1"><p:cSld name="Blank">${EMPTY_TREE}</p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`;
const REL = (id, type, target) =>
  `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"/>`;
const RELS = (items) =>
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items.join('')}</Relationships>`;

/**
 * @returns {{ buffer: Buffer, slides: number, charts: number, layout: object[] }}
 */
export function writePptx(deck) {
  const slides = layoutSlides(deck);
  if (!slides.length) throw new DocIntelError('EMPTY_DECK', 'There is no content to put on slides.');
  const entries = [];
  const overrides = [];
  let charts = 0;
  slides.forEach((s, i) => {
    const n = i + 1;
    const rels = [REL('rId1', 'slideLayout', '../slideLayouts/slideLayout1.xml')];
    let chartRel = null;
    if (s.kind === 'chart') {
      charts++;
      chartRel = 'rId2';
      entries.push({ name: `ppt/charts/chart${charts}.xml`, data: chartXml(s.chart) });
      overrides.push(`<Override PartName="/ppt/charts/chart${charts}.xml" ContentType="${CHART_CONTENT_TYPE}"/>`);
      rels.push(`<Relationship Id="rId2" Type="${CHART_REL_TYPE}" Target="../charts/chart${charts}.xml"/>`);
    }
    entries.push({ name: `ppt/slides/slide${n}.xml`, data: slideXml(s, i, chartRel) });
    entries.push({ name: `ppt/slides/_rels/slide${n}.xml.rels`, data: RELS(rels) });
    overrides.push(`<Override PartName="/ppt/slides/slide${n}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`);
  });
  const presentation =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:presentation ${NS} saveSubsetFonts="1"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>` +
    `<p:sldIdLst>${slides.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 3}"/>`).join('')}</p:sldIdLst>` +
    `<p:sldSz cx="${W}" cy="${H}"/><p:notesSz cx="6858000" cy="9144000"/><p:defaultTextStyle><a:lvl1pPr><a:defRPr lang="en-US"/></a:lvl1pPr></p:defaultTextStyle></p:presentation>`;
  const now = new Date(0).toISOString().replace(/\.\d+Z$/, 'Z');
  entries.unshift(
    {
      name: '[Content_Types].xml',
      data:
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>` +
        `<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>` +
        `<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>` +
        `<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>` +
        `<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>` +
        `<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>` +
        `<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>` +
        overrides.join('') +
        `</Types>`,
    },
    {
      name: '_rels/.rels',
      data: RELS([
        REL('rId1', 'officeDocument', 'ppt/presentation.xml'),
        `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>`,
        REL('rId3', 'extended-properties', 'docProps/app.xml'),
      ]),
    },
    {
      name: 'docProps/core.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${esc(deck.title || 'Presentation')}</dc:title><dc:creator>Chanakya AI</dc:creator><dcterms:created xsi:type="dcterms:W3CDTF">${now}</dcterms:created></cp:coreProperties>`,
    },
    {
      name: 'docProps/app.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Chanakya AI</Application><Slides>${slides.length}</Slides></Properties>`,
    },
    { name: 'ppt/presentation.xml', data: presentation },
    {
      name: 'ppt/_rels/presentation.xml.rels',
      data: RELS([
        REL('rId1', 'slideMaster', 'slideMasters/slideMaster1.xml'),
        REL('rId2', 'theme', 'theme/theme1.xml'),
        ...slides.map((_, i) => REL(`rId${i + 3}`, 'slide', `slides/slide${i + 1}.xml`)),
      ]),
    },
    { name: 'ppt/slideMasters/slideMaster1.xml', data: MASTER },
    {
      name: 'ppt/slideMasters/_rels/slideMaster1.xml.rels',
      data: RELS([REL('rId1', 'slideLayout', '../slideLayouts/slideLayout1.xml'), REL('rId2', 'theme', '../theme/theme1.xml')]),
    },
    { name: 'ppt/slideLayouts/slideLayout1.xml', data: LAYOUT },
    { name: 'ppt/slideLayouts/_rels/slideLayout1.xml.rels', data: RELS([REL('rId1', 'slideMaster', '../slideMasters/slideMaster1.xml')]) },
    { name: 'ppt/theme/theme1.xml', data: THEME },
  );
  return {
    buffer: zip(entries),
    slides: slides.length,
    charts,
    layout: slides.map((s) => ({ kind: s.kind, title: s.title })),
  };
}
