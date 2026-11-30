import { DocIntelError } from './errors.js';
import { display, toNumber } from './values.js';

/**
 * Charts from calculated data only. One chart model feeds two renderers:
 *   chartSvg()  inline SVG for HTML / PDF output (no scripts, prints exactly)
 *   chartXml()  a native DrawingML chart part for DOCX, PPTX and XLSX, so Word,
 *               PowerPoint and Excel draw the chart from the same numbers.
 *
 * Chart model (also accepted as a `{ type: 'chart', ... }` content block):
 *   { chartType: 'bar'|'line'|'pie'|'area'|'scatter'|'histogram', title,
 *     labels: string[], series: [{ name, values: number[] }],
 *     points?: [[x, y]] (scatter), xTitle?, yTitle? }
 * The older block shape { labels, values, labelTitle, valueTitle } is still read.
 */

export const CHART_TYPES = Object.freeze(['bar', 'line', 'pie', 'area', 'scatter', 'histogram']);
export const MAX_CHART_POINTS = 60;

const esc = (s) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const PALETTE = ['2F5496', 'C55A11', '548235', 'BF8F00', '7030A0', '2E75B6', 'A5A5A5', '833C0B'];

/**
 * Validates and normalises a chart. Throws INVALID_CHART when there is nothing
 * real to draw (no labels, no numbers) — a chart is never padded with made-up data.
 */
export function normalizeChart(input) {
  if (!input || typeof input !== 'object')
    throw new DocIntelError('INVALID_CHART', 'A chart needs data.');
  const chartType = CHART_TYPES.includes(input.chartType)
    ? input.chartType
    : CHART_TYPES.includes(input.kind)
      ? input.kind
      : 'bar';
  const title = String(input.title || '').slice(0, 120);
  if (chartType === 'scatter') {
    const points = (input.points || [])
      .map(([x, y]) => [toNumber(x), toNumber(y)])
      .filter(([x, y]) => x !== null && y !== null)
      .slice(0, 2000);
    if (points.length < 2)
      throw new DocIntelError('INVALID_CHART', 'A scatter chart needs at least two numeric points.');
    return {
      chartType,
      title,
      points,
      xTitle: String(input.xTitle || 'X'),
      yTitle: String(input.yTitle || 'Y'),
      labels: [],
      series: [],
    };
  }
  const labels = (input.labels || []).map((l) => display(l).slice(0, 60) || '(blank)');
  let series = Array.isArray(input.series)
    ? input.series
    : input.values
      ? [{ name: input.valueTitle || title || 'Value', values: input.values }]
      : [];
  series = series
    .map((s, i) => ({
      name: String(s.name || `Series ${i + 1}`).slice(0, 60),
      values: labels.map((_, k) => toNumber(s.values?.[k])),
    }))
    .filter((s) => s.values.some((v) => v !== null));
  if (!labels.length || !series.length)
    throw new DocIntelError('INVALID_CHART', `The chart "${title}" has no numeric data.`);
  if (chartType === 'pie') series = series.slice(0, 1);
  if (labels.length > MAX_CHART_POINTS) {
    labels.length = MAX_CHART_POINTS;
    for (const s of series) s.values.length = MAX_CHART_POINTS;
  }
  return {
    chartType,
    title,
    labels,
    series,
    xTitle: String(input.xTitle || input.labelTitle || ''),
    yTitle: String(input.yTitle || input.valueTitle || ''),
  };
}

/** Equal-width bins for a histogram. Labels show the half-open range [a, b). */
export function histogramBins(values, { bins } = {}) {
  const nums = values.map(toNumber).filter((n) => n !== null);
  if (nums.length < 2) return null;
  let min = Infinity;
  let max = -Infinity;
  for (const n of nums) {
    if (n < min) min = n;
    if (n > max) max = n;
  }
  const count = Math.max(
    1,
    Math.min(30, bins || Math.ceil(Math.log2(nums.length) + 1)), // Sturges
  );
  if (min === max)
    return { labels: [display(min)], counts: [nums.length], min, max, width: 0, total: nums.length };
  const width = (max - min) / count;
  const counts = new Array(count).fill(0);
  for (const n of nums) counts[Math.min(count - 1, Math.floor((n - min) / width))]++;
  const round = (n) => Math.round(n * 100) / 100;
  // Bins are [a, b) except the last, which also holds the maximum.
  const labels = counts.map((_, i) => `${round(min + i * width)}–${round(min + (i + 1) * width)}`);
  return { labels, counts, min, max, width, total: nums.length };
}

/** Chart data as a plain table (for Word/Text fallbacks and accessibility). */
export function chartTable(chart) {
  const c = normalizeChart(chart);
  if (c.chartType === 'scatter')
    return { columns: [c.xTitle, c.yTitle], rows: c.points.slice(0, 200) };
  return {
    columns: [c.xTitle || 'Item', ...c.series.map((s) => s.name)],
    rows: c.labels.map((l, i) => [l, ...c.series.map((s) => s.values[i])]),
  };
}

// ------------------------------------------------------------------ SVG

const fmt = (n) =>
  n === null || n === undefined
    ? ''
    : Math.abs(n) >= 1e6
      ? `${Math.round(n / 1e5) / 10}M`
      : Math.abs(n) >= 1e4
        ? `${Math.round(n / 100) / 10}K`
        : String(Math.round(n * 100) / 100);

function niceRange(values) {
  const nums = values.filter((v) => v !== null && Number.isFinite(v));
  let lo = Math.min(0, ...nums);
  let hi = Math.max(0, ...nums);
  if (lo === hi) hi = lo + 1;
  return { lo, hi };
}

function svgFrame(title, w, h, inner) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(title || 'chart')}"><text x="0" y="14" font-size="12" font-weight="bold">${esc(title || '')}</text>${inner}</svg>`;
}

function axes({ x0, y0, w, h, lo, hi }) {
  const ticks = 4;
  let out = `<line x1="${x0}" y1="${y0}" x2="${x0 + w}" y2="${y0}" stroke="#888"/><line x1="${x0}" y1="${y0 - h}" x2="${x0}" y2="${y0}" stroke="#888"/>`;
  for (let i = 0; i <= ticks; i++) {
    const v = lo + ((hi - lo) * i) / ticks;
    const y = y0 - (h * i) / ticks;
    out += `<line x1="${x0}" y1="${y}" x2="${x0 + w}" y2="${y}" stroke="#e5e5e5"/><text x="${x0 - 4}" y="${y + 3}" font-size="9" text-anchor="end" fill="#555">${esc(fmt(v))}</text>`;
  }
  return out;
}

function legend(series, x, y) {
  if (series.length < 2) return '';
  return series
    .map(
      (s, i) =>
        `<rect x="${x + i * 130}" y="${y}" width="10" height="10" fill="#${PALETTE[i % PALETTE.length]}"/><text x="${x + i * 130 + 14}" y="${y + 9}" font-size="10">${esc(s.name.slice(0, 18))}</text>`,
    )
    .join('');
}

function barSvg(c) {
  // Horizontal bars read well with long category names; one series keeps value labels.
  const rowH = 22 * Math.max(1, Math.min(c.series.length, 3));
  const labelW = 170;
  const barW = 380;
  const all = c.series.flatMap((s) => s.values.map((v) => Math.abs(v ?? 0)));
  const max = Math.max(1, ...all);
  const h = c.labels.length * rowH + 40;
  const bars = c.labels
    .map((l, i) => {
      const y = 24 + i * rowH;
      const each = (rowH - 6) / c.series.length;
      return (
        `<text x="${labelW - 6}" y="${y + rowH / 2 + 3}" text-anchor="end" font-size="11">${esc(String(l).slice(0, 28))}</text>` +
        c.series
          .map((s, k) => {
            const v = s.values[i] ?? 0;
            const w = Math.round((Math.abs(v) / max) * barW);
            return `<rect x="${labelW}" y="${y + 3 + k * each}" width="${w}" height="${Math.max(2, each - 2)}" fill="#${PALETTE[k % PALETTE.length]}"/><text x="${labelW + w + 5}" y="${y + 3 + k * each + each / 2 + 3}" font-size="10" fill="#333">${esc(display(s.values[i]))}</text>`;
          })
          .join('')
      );
    })
    .join('');
  return svgFrame(c.title, labelW + barW + 90, h, bars + legend(c.series, labelW, h - 14));
}

function columnsSvg(c, { gap = true } = {}) {
  const x0 = 50;
  const y0 = 220;
  const w = 520;
  const h = 180;
  const { lo, hi } = niceRange(c.series.flatMap((s) => s.values));
  const slot = w / c.labels.length;
  const bw = (gap ? slot * 0.7 : slot) / c.series.length;
  const yOf = (v) => y0 - ((v - lo) / (hi - lo)) * h;
  let inner = axes({ x0, y0, w, h, lo, hi });
  c.labels.forEach((l, i) => {
    c.series.forEach((s, k) => {
      const v = s.values[i] ?? 0;
      const top = Math.min(yOf(v), yOf(0));
      const height = Math.abs(yOf(v) - yOf(0));
      inner += `<rect x="${x0 + i * slot + (gap ? slot * 0.15 : 0) + k * bw}" y="${top}" width="${Math.max(1, bw - (gap ? 1 : 0.5))}" height="${height}" fill="#${PALETTE[k % PALETTE.length]}" stroke="${gap ? 'none' : '#fff'}"/>`;
    });
    if (c.labels.length <= 24 || i % Math.ceil(c.labels.length / 24) === 0)
      inner += `<text x="${x0 + i * slot + slot / 2}" y="${y0 + 12}" font-size="8" text-anchor="middle">${esc(String(l).slice(0, 12))}</text>`;
  });
  return svgFrame(c.title, 600, 260, inner + legend(c.series, x0, 246));
}

function lineSvg(c, { area = false } = {}) {
  const x0 = 50;
  const y0 = 220;
  const w = 520;
  const h = 180;
  const { lo, hi } = niceRange(c.series.flatMap((s) => s.values));
  const step = c.labels.length > 1 ? w / (c.labels.length - 1) : 0;
  const yOf = (v) => y0 - ((v - lo) / (hi - lo)) * h;
  let inner = axes({ x0, y0, w, h, lo, hi });
  c.series.forEach((s, k) => {
    const pts = s.values.map((v, i) => `${x0 + i * step},${yOf(v ?? 0)}`);
    const color = PALETTE[k % PALETTE.length];
    if (area)
      inner += `<polygon points="${x0},${yOf(0)} ${pts.join(' ')} ${x0 + (s.values.length - 1) * step},${yOf(0)}" fill="#${color}" fill-opacity="0.35" stroke="#${color}"/>`;
    else
      inner += `<polyline points="${pts.join(' ')}" fill="none" stroke="#${color}" stroke-width="2"/>${pts.map((p) => `<circle cx="${p.split(',')[0]}" cy="${p.split(',')[1]}" r="2.5" fill="#${color}"/>`).join('')}`;
  });
  c.labels.forEach((l, i) => {
    if (c.labels.length <= 16 || i % Math.ceil(c.labels.length / 16) === 0)
      inner += `<text x="${x0 + i * step}" y="${y0 + 12}" font-size="8" text-anchor="middle">${esc(String(l).slice(0, 12))}</text>`;
  });
  return svgFrame(c.title, 600, 260, inner + legend(c.series, x0, 246));
}

function pieSvg(c) {
  const values = c.series[0].values.map((v) => Math.max(0, v ?? 0));
  const total = values.reduce((a, b) => a + b, 0);
  const cx = 120;
  const cy = 140;
  const r = 100;
  let angle = -Math.PI / 2;
  let inner = '';
  if (!total) inner = `<text x="20" y="60" font-size="11">All values are zero.</text>`;
  values.forEach((v, i) => {
    if (!total || !v) return;
    const a = (v / total) * Math.PI * 2;
    const color = PALETTE[i % PALETTE.length];
    if (v === total) inner += `<circle cx="${cx}" cy="${cy}" r="${r}" fill="#${color}"/>`;
    else {
      const x1 = cx + r * Math.cos(angle);
      const y1 = cy + r * Math.sin(angle);
      const x2 = cx + r * Math.cos(angle + a);
      const y2 = cy + r * Math.sin(angle + a);
      inner += `<path d="M${cx},${cy} L${x1},${y1} A${r},${r} 0 ${a > Math.PI ? 1 : 0} 1 ${x2},${y2} Z" fill="#${color}" stroke="#fff"/>`;
    }
    angle += a;
  });
  const items = c.labels.slice(0, 14);
  inner += items
    .map(
      (l, i) =>
        `<rect x="250" y="${40 + i * 16}" width="10" height="10" fill="#${PALETTE[i % PALETTE.length]}"/><text x="265" y="${49 + i * 16}" font-size="10">${esc(String(l).slice(0, 26))} — ${total ? Math.round((values[i] / total) * 1000) / 10 : 0}%</text>`,
    )
    .join('');
  return svgFrame(c.title, 520, Math.max(260, 60 + items.length * 16), inner);
}

function scatterSvg(c) {
  const x0 = 50;
  const y0 = 220;
  const w = 520;
  const h = 180;
  const xs = c.points.map((p) => p[0]);
  const ys = c.points.map((p) => p[1]);
  const xr = { lo: Math.min(...xs), hi: Math.max(...xs) };
  if (xr.lo === xr.hi) xr.hi += 1;
  const yr = niceRange(ys);
  let inner = axes({ x0, y0, w, h, ...yr });
  for (const [x, y] of c.points)
    inner += `<circle cx="${x0 + ((x - xr.lo) / (xr.hi - xr.lo)) * w}" cy="${y0 - ((y - yr.lo) / (yr.hi - yr.lo)) * h}" r="3" fill="#2F5496" fill-opacity="0.7"/>`;
  inner += `<text x="${x0}" y="${y0 + 14}" font-size="9">${esc(fmt(xr.lo))}</text><text x="${x0 + w}" y="${y0 + 14}" font-size="9" text-anchor="end">${esc(fmt(xr.hi))}</text><text x="${x0 + w / 2}" y="${y0 + 28}" font-size="10" text-anchor="middle">${esc(c.xTitle)}</text>`;
  return svgFrame(c.title, 600, 260, inner);
}

export function chartSvg(input) {
  const c = normalizeChart(input);
  switch (c.chartType) {
    case 'line':
      return lineSvg(c);
    case 'area':
      return lineSvg(c, { area: true });
    case 'pie':
      return pieSvg(c);
    case 'scatter':
      return scatterSvg(c);
    case 'histogram':
      return columnsSvg(c, { gap: false });
    default:
      return c.labels.length > 14 && c.series.length === 1 ? columnsSvg(c) : barSvg(c);
  }
}

// ------------------------------------------------------- DrawingML (native)

const NS_C = 'http://schemas.openxmlformats.org/drawingml/2006/chart';
const NS_A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const NS_R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
export const CHART_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.drawingml.chart+xml';
export const CHART_REL_TYPE = `${NS_R}/chart`;
export const CHART_URI = NS_C;

const strData = (values, ref) => {
  const pts = `<c:ptCount val="${values.length}"/>${values.map((v, i) => `<c:pt idx="${i}"><c:v>${esc(v)}</c:v></c:pt>`).join('')}`;
  return ref ? `<c:strRef><c:f>${esc(ref)}</c:f><c:strCache>${pts}</c:strCache></c:strRef>` : `<c:strLit>${pts}</c:strLit>`;
};
const numData = (values, ref) => {
  const pts = `<c:formatCode>General</c:formatCode><c:ptCount val="${values.length}"/>${values
    .map((v, i) => (v === null || v === undefined ? '' : `<c:pt idx="${i}"><c:v>${v}</c:v></c:pt>`))
    .join('')}`;
  return ref ? `<c:numRef><c:f>${esc(ref)}</c:f><c:numCache>${pts}</c:numCache></c:numRef>` : `<c:numLit>${pts}</c:numLit>`;
};
const fill = (k) =>
  `<c:spPr><a:solidFill><a:srgbClr val="${PALETTE[k % PALETTE.length]}"/></a:solidFill></c:spPr>`;
const lineFill = (k) =>
  `<c:spPr><a:ln w="28575"><a:solidFill><a:srgbClr val="${PALETTE[k % PALETTE.length]}"/></a:solidFill></a:ln></c:spPr>`;
const title = (text) =>
  text
    ? `<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="1200" b="1"/></a:pPr><a:r><a:rPr lang="en-US" sz="1200" b="1"/><a:t>${esc(text)}</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title><c:autoTitleDeleted val="0"/>`
    : '<c:autoTitleDeleted val="1"/>';
const axisTitle = (text) =>
  text
    ? `<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>${esc(text)}</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title>`
    : '';
const GRID =
  '<c:majorGridlines><c:spPr><a:ln w="6350"><a:solidFill><a:srgbClr val="D9D9D9"/></a:solidFill></a:ln></c:spPr></c:majorGridlines>';
/** Category axis. `reverse` lists categories top-down on horizontal bar charts (first = top). */
const catAx = (id, cross, t, { pos = 'b', reverse = false } = {}) =>
  `<c:catAx><c:axId val="${id}"/><c:scaling><c:orientation val="${reverse ? 'maxMin' : 'minMax'}"/></c:scaling><c:delete val="0"/><c:axPos val="${pos}"/>${axisTitle(t)}<c:numFmt formatCode="General" sourceLinked="0"/><c:majorTickMark val="out"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/><c:crossAx val="${cross}"/><c:crosses val="autoZero"/><c:auto val="1"/><c:lblAlgn val="ctr"/><c:lblOffset val="100"/><c:noMultiLvlLbl val="0"/></c:catAx>`;
/**
 * Value axis. `zero` pins the scale at 0 so bar lengths stay proportional to the values;
 * `crossesMax` keeps it at the bottom when the category axis is reversed.
 */
const valAx = (
  id,
  cross,
  pos,
  t,
  { grid = true, zero = false, between = pos === 'l', crossesMax = false, big = false } = {},
) =>
  `<c:valAx><c:axId val="${id}"/><c:scaling><c:orientation val="minMax"/>${zero ? '<c:min val="0"/>' : ''}</c:scaling><c:delete val="0"/><c:axPos val="${pos}"/>${grid ? GRID : ''}${axisTitle(t)}<c:numFmt formatCode="${big ? '#,##0' : 'General'}" sourceLinked="0"/><c:majorTickMark val="out"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/><c:crossAx val="${cross}"/><c:crosses val="${crossesMax ? 'max' : 'autoZero'}"/><c:crossBetween val="${between ? 'between' : 'midCat'}"/></c:valAx>`;
const nonNegative = (c) => c.series.every((s) => s.values.every((v) => v === null || v >= 0));
// Thousands separators only where the axis reaches the thousands.
const isBig = (values) => values.some((v) => v !== null && Math.abs(v) >= 1000);

/**
 * Native chart part (xl/charts/chartN.xml, word/charts/chartN.xml, ppt/charts/chartN.xml).
 * `refs` (XLSX only) points the series at real sheet cells:
 *   { categories: "'Data'!$A$2:$A$9", values: ["'Data'!$B$2:$B$9", ...], x?, y? }
 * Without refs the numbers are embedded as literals — same values, no external workbook.
 */
export function chartXml(input, { refs } = {}) {
  const c = normalizeChart(input);
  const [ax1, ax2] = [500100, 500200];
  let plot;
  if (c.chartType === 'scatter') {
    const xs = c.points.map((p) => p[0]);
    const ys = c.points.map((p) => p[1]);
    plot =
      `<c:scatterChart><c:scatterStyle val="lineMarker"/><c:varyColors val="0"/><c:ser><c:idx val="0"/><c:order val="0"/><c:tx><c:v>${esc(c.yTitle)}</c:v></c:tx>` +
      `<c:spPr><a:ln w="19050"><a:noFill/></a:ln></c:spPr><c:marker><c:symbol val="circle"/><c:size val="5"/></c:marker>` +
      `<c:xVal>${numData(xs, refs?.x)}</c:xVal><c:yVal>${numData(ys, refs?.y)}</c:yVal><c:smooth val="0"/></c:ser>` +
      `<c:axId val="${ax1}"/><c:axId val="${ax2}"/></c:scatterChart>` +
      valAx(ax1, ax2, 'b', c.xTitle, { grid: false, between: false, big: isBig(xs) }) +
      valAx(ax2, ax1, 'l', c.yTitle, { between: false, big: isBig(ys) });
  } else {
    const cat = (k) => `<c:cat>${strData(c.labels, refs?.categories)}</c:cat>`;
    const val = (s, k) => `<c:val>${numData(s.values, refs?.values?.[k])}</c:val>`;
    const head = (s, k) =>
      `<c:idx val="${k}"/><c:order val="${k}"/><c:tx><c:v>${esc(s.name)}</c:v></c:tx>`;
    if (c.chartType === 'pie') {
      const s = c.series[0];
      plot =
        `<c:pieChart><c:varyColors val="1"/><c:ser>${head(s, 0)}` +
        c.labels
          .map(
            (_, i) =>
              `<c:dPt><c:idx val="${i}"/><c:bubble3D val="0"/><c:spPr><a:solidFill><a:srgbClr val="${PALETTE[i % PALETTE.length]}"/></a:solidFill></c:spPr></c:dPt>`,
          )
          .join('') +
        `<c:dLbls><c:showLegendKey val="0"/><c:showVal val="0"/><c:showCatName val="0"/><c:showSerName val="0"/><c:showPercent val="1"/><c:showBubbleSize val="0"/><c:showLeaderLines val="1"/></c:dLbls>` +
        `${cat(0)}${val(s, 0)}</c:ser><c:firstSliceAng val="0"/></c:pieChart>`;
    } else if (c.chartType === 'line') {
      plot =
        `<c:lineChart><c:grouping val="standard"/><c:varyColors val="0"/>` +
        c.series
          .map(
            (s, k) =>
              `<c:ser>${head(s, k)}${lineFill(k)}<c:marker><c:symbol val="circle"/><c:size val="5"/></c:marker>${cat(k)}${val(s, k)}<c:smooth val="0"/></c:ser>`,
          )
          .join('') +
        `<c:marker val="1"/><c:axId val="${ax1}"/><c:axId val="${ax2}"/></c:lineChart>` +
        catAx(ax1, ax2, c.xTitle) +
        valAx(ax2, ax1, 'l', c.yTitle, { zero: nonNegative(c), big: isBig(c.series.flatMap((s) => s.values)) });
    } else if (c.chartType === 'area') {
      plot =
        `<c:areaChart><c:grouping val="standard"/><c:varyColors val="0"/>` +
        c.series.map((s, k) => `<c:ser>${head(s, k)}${fill(k)}${cat(k)}${val(s, k)}</c:ser>`).join('') +
        `<c:axId val="${ax1}"/><c:axId val="${ax2}"/></c:areaChart>` +
        catAx(ax1, ax2, c.xTitle) +
        valAx(ax2, ax1, 'l', c.yTitle, { zero: nonNegative(c), big: isBig(c.series.flatMap((s) => s.values)) });
    } else {
      // bar and histogram (a histogram is a column chart with touching bins)
      const histogram = c.chartType === 'histogram';
      const columns = histogram || c.labels.length > 14;
      plot =
        `<c:barChart><c:barDir val="${columns ? 'col' : 'bar'}"/><c:grouping val="clustered"/><c:varyColors val="0"/>` +
        c.series
          .map(
            (s, k) =>
              `<c:ser>${head(s, k)}${fill(k)}<c:invertIfNegative val="0"/>${cat(k)}${val(s, k)}</c:ser>`,
          )
          .join('') +
        `<c:gapWidth val="${histogram ? 0 : 80}"/><c:axId val="${ax1}"/><c:axId val="${ax2}"/></c:barChart>` +
        catAx(ax1, ax2, c.xTitle, { pos: columns ? 'b' : 'l', reverse: !columns }) +
        valAx(ax2, ax1, columns ? 'l' : 'b', c.yTitle, {
          zero: nonNegative(c),
          between: true,
          crossesMax: !columns,
          big: isBig(c.series.flatMap((s) => s.values)),
        });
    }
  }
  const showLegend = c.chartType === 'pie' || c.series.length > 1;
  return (
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<c:chartSpace xmlns:c="${NS_C}" xmlns:a="${NS_A}" xmlns:r="${NS_R}"><c:roundedCorners val="0"/>` +
    `<c:chart>${title(c.title)}<c:plotArea><c:layout/>${plot}</c:plotArea>` +
    (showLegend ? '<c:legend><c:legendPos val="r"/><c:overlay val="0"/></c:legend>' : '') +
    `<c:plotVisOnly val="1"/><c:dispBlanksAs val="gap"/></c:chart></c:chartSpace>`
  );
}

/** Reads back the cached numbers of a native chart part (used by the verifier). */
export function chartValuesFromXml(xml) {
  const text = String(xml);
  const kind =
    text.match(/<c:(bar|line|pie|area|scatter)Chart>/)?.[1] ||
    text.match(/<c:(bar|line|pie|area|scatter)Chart\b/)?.[1] ||
    null;
  const series = [];
  for (const m of text.matchAll(/<c:(?:val|yVal)>([\s\S]*?)<\/c:(?:val|yVal)>/g)) {
    const values = [...m[1].matchAll(/<c:pt idx="(\d+)"><c:v>([^<]*)<\/c:v><\/c:pt>/g)].map((p) =>
      Number(p[2]),
    );
    series.push(values);
  }
  return { kind, series, points: series.reduce((n, s) => n + s.length, 0) };
}
