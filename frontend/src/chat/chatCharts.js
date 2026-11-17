// Pure helpers for charts the model draws in a chat answer.
//
// The model writes a fenced block tagged `chart` holding JSON in the same shape the document
// engine uses (backend/src/docintel/charts.js):
//   { chartType: 'bar'|'histogram'|'line'|'area'|'pie', title, xTitle, yTitle,
//     labels: string[], series: [{ name, values: number[] }] }
// splitChartBlocks() cuts those blocks out of the message so ChatChart can draw them.

export const CHART_TYPES = ['bar', 'histogram', 'line', 'area', 'pie'];
const MAX_POINTS = 80;
const OPEN = /^\s*(```|~~~)\s*chart\s*$/i;

const toNumber = (value) => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const text = String(value ?? '').replace(/[,\s%$€£₹]/g, '');
  if (!text) return null;
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
};

/** A drawable chart, or null when the JSON has nothing real to draw. */
export function normalizeChart(input) {
  if (!input || typeof input !== 'object') return null;
  const chartType = CHART_TYPES.includes(input.chartType)
    ? input.chartType
    : CHART_TYPES.includes(input.type)
      ? input.type
      : 'bar';
  const labels = (Array.isArray(input.labels) ? input.labels : [])
    .slice(0, MAX_POINTS)
    .map((l) => String(l ?? '').slice(0, 40));
  const rawSeries = Array.isArray(input.series)
    ? input.series
    : Array.isArray(input.values)
      ? [{ name: input.yTitle || input.title || 'Value', values: input.values }]
      : [];
  let series = rawSeries
    .filter((s) => s && typeof s === 'object')
    .map((s, i) => ({
      name: String(s.name || `Series ${i + 1}`).slice(0, 40),
      values: labels.map((_, k) => toNumber(s.values?.[k])),
    }))
    .filter((s) => s.values.some((v) => v !== null));
  if (!labels.length || !series.length) return null;
  if (chartType === 'pie') series = series.slice(0, 1);
  return {
    chartType,
    title: String(input.title || '').slice(0, 120),
    xTitle: String(input.xTitle || ''),
    yTitle: String(input.yTitle || ''),
    labels,
    series: series.slice(0, 6),
  };
}

/**
 * Splits a message into [{type:'text', text}], [{type:'chart', chart}] and, while a chart block
 * is still streaming, [{type:'chart-pending'}]. A block whose JSON cannot be drawn stays text,
 * so the user still sees what the model wrote.
 */
export function splitChartBlocks(content) {
  const lines = String(content ?? '').split('\n');
  const segments = [];
  let buffer = [];
  const flush = () => {
    if (buffer.length) segments.push({ type: 'text', text: buffer.join('\n') });
    buffer = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const open = lines[i].match(OPEN);
    if (!open) {
      buffer.push(lines[i]);
      continue;
    }
    const fence = open[1];
    let end = -1;
    for (let j = i + 1; j < lines.length; j++)
      if (lines[j].trim().startsWith(fence)) {
        end = j;
        break;
      }
    flush();
    if (end === -1) {
      segments.push({ type: 'chart-pending' });
      return segments;
    }
    const body = lines.slice(i + 1, end).join('\n');
    let chart = null;
    try {
      chart = normalizeChart(JSON.parse(body));
    } catch {
      chart = null;
    }
    if (chart) segments.push({ type: 'chart', chart });
    else segments.push({ type: 'text', text: lines.slice(i, end + 1).join('\n') });
    i = end;
  }
  flush();
  return segments;
}
