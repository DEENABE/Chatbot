// Pure helpers for charts the model draws in a chat answer.
//
// The model is asked for a fenced block tagged `chart` holding JSON in the same shape the document
// engine uses (backend/src/docintel/charts.js):
//   { chartType: 'bar'|'histogram'|'line'|'area'|'pie', title, xTitle, yTitle,
//     labels: string[], series: [{ name, values: number[] }] }
// Local models often tag it ```json (or leave it untagged) and use other layouts — one pie slice
// per series, Chart.js configs, [{label, value}] rows. backend/src/lib/chartSpec.js reads all of
// those; splitChartBlocks() cuts the blocks out of the message so ChatChart can draw them.

import {
  CHART_FENCE_TAGS,
  CHART_KINDS,
  FENCE_OPEN,
  JSON_FENCE_TAGS,
  coerceChartSpec,
  isClosingFence,
  looksLikeChart,
  parseChartJson,
  tableSpec,
} from '../../../backend/src/lib/chartSpec.js';

export const CHART_TYPES = CHART_KINDS;
const MAX_POINTS = 80;
const MAX_SERIES = 6;

// Fences that are always read as a chart, and fences read as one only when the JSON declares itself
// a chart (a chartType key or a Chart.js config).
const CHART_TAGS = new Set(CHART_FENCE_TAGS);
const JSON_TAGS = new Set(JSON_FENCE_TAGS);
// A still-streaming JSON fence that is going to be a chart.
const CHART_HINT =
  /["']?chart_?type["']?\s*:|["']type["']\s*:\s*["'](?:bar|column|line|area|pie|doughnut|donut|histogram|scatter)["']/i;

/** A drawable chart, or null when the JSON has nothing real to draw. */
export function normalizeChart(input) {
  const spec = coerceChartSpec(input);
  if (!spec) return null;
  const labels = spec.labels.slice(0, MAX_POINTS).map((l) => l.slice(0, 40));
  const series = spec.series.slice(0, MAX_SERIES).map((s) => ({
    name: s.name.slice(0, 40),
    values: s.values.slice(0, labels.length),
  }));
  return {
    chartType: spec.chartType,
    title: spec.title.slice(0, 120),
    xTitle: spec.xTitle,
    yTitle: spec.yTitle,
    labels,
    series,
  };
}

const cell = (value) =>
  String(value ?? '')
    .replace(/\r?\n/g, ' ')
    .replace(/\|/g, '\\|');

/** {columns, rows} → a GitHub markdown table (drawn by DataTable via splitMarkdownTables). */
function tableMarkdown({ title, columns, rows }) {
  const lines = [
    `| ${columns.map(cell).join(' | ')} |`,
    `| ${columns.map(() => '---').join(' | ')} |`,
    ...rows.map((r) => `| ${r.map(cell).join(' | ')} |`),
  ];
  return `${title ? `**${title}**\n\n` : ''}${lines.join('\n')}`;
}

/** Segments for one fenced block's body, or null to keep the block as written. */
function blockSegments(body, alwaysChart) {
  const parsed = parseChartJson(body);
  if (!parsed || typeof parsed !== 'object') return null;
  const many = Array.isArray(parsed) && parsed.length > 1 && parsed.every(looksLikeChart);
  const items = many ? parsed : [parsed];
  if (!alwaysChart && !items.every(looksLikeChart)) return null;
  const out = [];
  for (const item of items) {
    const table = tableSpec(item);
    if (table) {
      out.push({ type: 'text', text: tableMarkdown(table) });
      continue;
    }
    const chart = normalizeChart(item);
    if (!chart) return null;
    out.push({ type: 'chart', chart });
  }
  return out.length ? out : null;
}

/**
 * Splits a message into [{type:'text', text}], [{type:'chart', chart}] and, while a chart block
 * is still streaming, [{type:'chart-pending'}]. A block whose JSON cannot be drawn stays text,
 * so the user still sees what the model wrote. Other code blocks are passed through untouched.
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
    const open = lines[i].match(FENCE_OPEN);
    if (!open) {
      buffer.push(lines[i]);
      continue;
    }
    const fence = open[1];
    const tag = open[2].toLowerCase();
    let end = -1;
    for (let j = i + 1; j < lines.length; j++)
      if (isClosingFence(lines[j], fence)) {
        end = j;
        break;
      }
    const alwaysChart = CHART_TAGS.has(tag);
    if (!alwaysChart && !JSON_TAGS.has(tag)) {
      // Code in another language: kept verbatim, and its closing fence is never read as an opener.
      const stop = end === -1 ? lines.length - 1 : end;
      buffer.push(...lines.slice(i, stop + 1));
      i = stop;
      continue;
    }
    if (end === -1) {
      if (alwaysChart || CHART_HINT.test(lines.slice(i + 1).join('\n'))) {
        flush();
        segments.push({ type: 'chart-pending' });
        return segments;
      }
      buffer.push(...lines.slice(i));
      break;
    }
    const drawn = blockSegments(lines.slice(i + 1, end).join('\n'), alwaysChart);
    if (drawn) {
      flush();
      segments.push(...drawn);
    } else buffer.push(...lines.slice(i, end + 1));
    i = end;
  }
  flush();
  return segments;
}
