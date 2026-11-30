import JSZip from 'jszip';
import { CHART_CONTENT_TYPE, CHART_REL_TYPE, CHART_URI, chartXml } from './charts.js';
import { DocIntelError } from './errors.js';

/**
 * Adds native Excel charts to a workbook written by ExcelJS (which cannot write
 * charts itself). Each chart is a DrawingML chart part anchored on its sheet;
 * when `refs` is given the series point at the real cells, so the chart follows
 * edits to the data. The workbook is otherwise unchanged.
 *
 * charts: [{ sheet: 'Summary', chart: {...chart model}, refs?, at?: { col, row }, size?: { cols, rows } }]
 */

const NS_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const DRAWING_REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing';
const DRAWING_TYPE = 'application/vnd.openxmlformats-officedocument.drawing+xml';

const attr = (tag, name) => tag.match(new RegExp(`\\b${name}="([^"]*)"`))?.[1];
const unescape = (s) =>
  String(s)
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');

async function sheetParts(zip) {
  const wb = await zip.file('xl/workbook.xml')?.async('string');
  const rels = await zip.file('xl/_rels/workbook.xml.rels')?.async('string');
  if (!wb || !rels) throw new DocIntelError('CORRUPT_OUTPUT', 'The workbook package is incomplete.');
  const targets = new Map(
    [...rels.matchAll(/<Relationship\b[^>]*>/g)].map((m) => [attr(m[0], 'Id'), attr(m[0], 'Target')]),
  );
  return [...wb.matchAll(/<sheet\b[^>]*\/>/g)].map((m) => {
    const target = targets.get(attr(m[0], 'r:id'));
    return {
      name: unescape(attr(m[0], 'name')),
      path: target.startsWith('/') ? target.slice(1) : `xl/${target.replace(/^\.\//, '')}`,
    };
  });
}

function insertDrawing(sheetXml, relId) {
  if (/<drawing\b/.test(sheetXml)) throw new DocIntelError('CORRUPT_OUTPUT', 'The sheet already has a drawing.');
  let xml = sheetXml;
  if (!/xmlns:r=/.test(xml.slice(0, 600)))
    xml = xml.replace(
      /<worksheet\b/,
      '<worksheet xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"',
    );
  const tag = `<drawing r:id="${relId}"/>`;
  // CT_Worksheet order: … headerFooter, rowBreaks, colBreaks, customProperties, cellWatches,
  // ignoredErrors, smartTags, drawing, legacyDrawing, … tableParts, extLst
  const before = xml.search(/<(?:legacyDrawing|legacyDrawingHF|picture|oleObjects|controls|webPublishItems|tableParts|extLst)\b/);
  if (before >= 0) return xml.slice(0, before) + tag + xml.slice(before);
  return xml.replace('</worksheet>', `${tag}</worksheet>`);
}

export async function addXlsxCharts(buffer, charts) {
  if (!charts?.length) return { buffer, charts: 0 };
  const zip = await JSZip.loadAsync(buffer);
  const sheets = await sheetParts(zip);
  let types = await zip.file('[Content_Types].xml').async('string');
  let chartNo = 0;
  let drawingNo = 0;
  const bySheet = new Map();
  for (const c of charts) {
    const sheet = sheets.find((s) => s.name === c.sheet) || (c.sheet ? null : sheets[0]);
    if (!sheet) throw new DocIntelError('CORRUPT_OUTPUT', `There is no sheet "${c.sheet}" for a chart.`);
    if (!bySheet.has(sheet.path)) bySheet.set(sheet.path, []);
    bySheet.get(sheet.path).push(c);
  }
  for (const [sheetPath, list] of bySheet) {
    drawingNo++;
    const anchors = [];
    const drawingRels = [];
    list.forEach((c, k) => {
      chartNo++;
      const xml = chartXml(c.chart, { refs: c.refs });
      zip.file(`xl/charts/chart${chartNo}.xml`, xml);
      types = types.replace('</Types>', `<Override PartName="/xl/charts/chart${chartNo}.xml" ContentType="${CHART_CONTENT_TYPE}"/></Types>`);
      const size = c.size || { cols: 9, rows: 18 };
      // explicit anchors are used as given; otherwise charts stack down the sheet
      const from = c.at ? { col: c.at.col, row: c.at.row } : { col: 0, row: k * (size.rows + 2) };
      anchors.push(
        `<xdr:twoCellAnchor editAs="oneCell"><xdr:from><xdr:col>${from.col}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${from.row}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>` +
          `<xdr:to><xdr:col>${from.col + size.cols}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${from.row + size.rows}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>` +
          `<xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="${k + 2}" name="Chart ${chartNo}"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr><xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm>` +
          `<a:graphic><a:graphicData uri="${CHART_URI}"><c:chart xmlns:c="${CHART_URI}" r:id="rId${k + 1}"/></a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData/></xdr:twoCellAnchor>`,
      );
      drawingRels.push(`<Relationship Id="rId${k + 1}" Type="${CHART_REL_TYPE}" Target="../charts/chart${chartNo}.xml"/>`);
    });
    zip.file(
      `xl/drawings/drawing${drawingNo}.xml`,
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">${anchors.join('')}</xdr:wsDr>`,
    );
    zip.file(
      `xl/drawings/_rels/drawing${drawingNo}.xml.rels`,
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${NS_REL}">${drawingRels.join('')}</Relationships>`,
    );
    types = types.replace('</Types>', `<Override PartName="/xl/drawings/drawing${drawingNo}.xml" ContentType="${DRAWING_TYPE}"/></Types>`);
    const dir = sheetPath.slice(0, sheetPath.lastIndexOf('/'));
    const base = sheetPath.slice(sheetPath.lastIndexOf('/') + 1);
    const relsPath = `${dir}/_rels/${base}.rels`;
    let rels =
      (await zip.file(relsPath)?.async('string')) ||
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${NS_REL}"></Relationships>`;
    const relId = `rIdChanakyaDrawing${drawingNo}`;
    rels = rels.replace('</Relationships>', `<Relationship Id="${relId}" Type="${DRAWING_REL}" Target="../drawings/drawing${drawingNo}.xml"/></Relationships>`);
    zip.file(relsPath, rels);
    zip.file(sheetPath, insertDrawing(await zip.file(sheetPath).async('string'), relId));
  }
  zip.file('[Content_Types].xml', types);
  const out = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  return { buffer: out, charts: chartNo };
}

/** Sheet range reference for chart series: 'My Sheet'!$B$2:$B$9 */
export function sheetRef(sheet, colLetter, fromRow, toRow) {
  return `'${String(sheet).replace(/'/g, "''")}'!$${colLetter}$${fromRow}:$${colLetter}$${toRow}`;
}
