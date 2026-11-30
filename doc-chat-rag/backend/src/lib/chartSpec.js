// Reads the chart JSON a model writes into one canonical shape:
//   { chartType, title, xTitle, yTitle, labels: string[], series: [{ name, values: (number|null)[] }],
//     points?: [x, y][] (scatter only), aligned: boolean }
//
// Shared by the chat renderer (frontend/src/chat/chatCharts.js), the answer validator
// (backend/src/context/validator.js) and the document exporter (backend/src/lib/documentFormatter.js),
// so a chart that draws in the chat also validates and exports the same way.
//
// Local models rarely follow one schema exactly. They tag the fence ```json instead of ```chart, write
// Chart.js configs, put one pie slice per series with no labels, send [{label, value}] rows or a
// {"A": 45, "B": 35} map, or use "doughnut" / "column" / "graph" as the type. Each of those is read
// here. Nothing is invented: data without real numbers gives null.
//
// Pure module, no imports: the frontend bundles it.

export const CHART_KINDS = Object.freeze(['bar', 'histogram', 'line', 'area', 'pie', 'scatter']);

const TYPE_ALIASES = {
  column: 'bar',
  columns: 'bar',
  bars: 'bar',
  horizontalbar: 'bar',
  stackedbar: 'bar',
  groupedbar: 'bar',
  stackedcolumn: 'bar',
  doughnut: 'pie',
  donut: 'pie',
  polararea: 'pie',
  graph: 'line',
  linegraph: 'line',
  trend: 'line',
  timeline: 'line',
  timeseries: 'line',
  spline: 'line',
  hist: 'histogram',
  distribution: 'histogram',
  frequency: 'histogram',
  stackedarea: 'area',
  bubble: 'scatter',
  scatterplot: 'scatter',
  dot: 'scatter',
};

const LABEL_KEYS = [
  'label',
  'name',
  'category',
  'x',
  'key',
  'group',
  'item',
  'bin',
  'range',
  'bucket',
  'year',
  'month',
  'date',
  'period',
  'segment',
  'slice',
  'type',
];
const VALUE_KEYS = [
  'value',
  'values',
  'y',
  'count',
  'percent',
  'percentage',
  'share',
  'amount',
  'total',
  'frequency',
  'size',
  'score',
  'number',
  'val',
  'data',
];
const LIMIT = 500;

/** Chart type from whatever the model wrote ("Pie Chart", "doughnut", "column", …), or null. */
export function chartKind(value) {
  let s = String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z]/g, '');
  if (!s) return null;
  if (CHART_KINDS.includes(s) || TYPE_ALIASES[s]) return TYPE_ALIASES[s] || s;
  for (const suffix of ['chart', 'graph', 'plot', 'diagram'])
    if (s.length > suffix.length && s.endsWith(suffix)) {
      s = s.slice(0, -suffix.length);
      break;
    }
  return CHART_KINDS.includes(s) ? s : TYPE_ALIASES[s] || null;
}

/** A finite number from 45, "45%", "1,200", "₹3.5M", "~20" — or null. */
export function chartNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const text = value.replace(/[,\s%$€£₹~≈]/g, '');
  if (!text) return null;
  const m = text.match(/^([-+]?\d*\.?\d+(?:e[-+]?\d+)?)(k|m|mn|b|bn)?$/i);
  if (!m) return null;
  const scale = { k: 1e3, m: 1e6, mn: 1e6, b: 1e9, bn: 1e9 }[String(m[2] || '').toLowerCase()] || 1;
  const n = Number(m[1]) * scale;
  return Number.isFinite(n) ? n : null;
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = (v) => (v === null || v === undefined ? '' : String(v));
const firstText = (...values) => {
  for (const v of values) if (typeof v === 'string' || typeof v === 'number') return String(v);
  return '';
};
const axisTitle = (axis) => (isObject(axis) ? firstText(axis.title?.text, axis.title, axis.label, axis.name) : firstText(axis));

/**
 * Parses a fence body as JSON, forgiving the slips models make: a `const x =` prefix, a trailing
 * semicolon, whole-line // comments, trailing commas, smart quotes, unquoted keys, single quotes.
 */
export function parseChartJson(body) {
  let source = String(body ?? '').trim();
  if (!source) return null;
  try {
    return JSON.parse(source);
  } catch {
    // try the repairs below
  }
  source = source
    .replace(/^\s*(?:export\s+)?(?:const|let|var)\s+[\w$]+\s*=\s*/, '')
    .replace(/;\s*$/, '')
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/,\s*([}\]])/g, '$1');
  try {
    return JSON.parse(source);
  } catch {
    // JS object literal: unquoted keys, single-quoted strings
  }
  const quoted = source
    .replace(/'((?:[^'\\\n]|\\.)*)'/g, (_, s) => JSON.stringify(s.replace(/\\'/g, "'")))
    .replace(/([{,]\s*)([A-Za-z_$][\w$]*)\s*:/g, '$1"$2":');
  try {
    return JSON.parse(quoted);
  } catch {
    return null;
  }
}

// Any fence opener; group 2 is the info string's first word (the language tag).
export const FENCE_OPEN = /^\s*(`{3,}|~{3,})\s*([^\s`]*)[^`]*$/;
// Fences always read as a chart, and fences read as one only when the JSON declares itself a chart.
export const CHART_FENCE_TAGS = Object.freeze(['chart', 'charts', 'chartjs', 'chart.js', 'graph', 'plot']);
export const JSON_FENCE_TAGS = Object.freeze(['', 'json', 'json5', 'jsonc', 'js', 'javascript']);

/** True when `line` closes a block opened with `fence` (same character, at least as long). */
export function isClosingFence(line, fence) {
  const t = String(line ?? '').trim();
  return t.length >= fence.length && t[0] === fence[0] && /^(?:`+|~+)$/.test(t);
}

/**
 * Fenced blocks of a markdown text, paired line by line so one block's closing fence is never taken
 * for the next block's opener: [{ tag, body, raw }]. `raw` is the exact source text of the block.
 * An unclosed (still streaming) block is left out.
 */
export function fencedBlocks(markdown) {
  const lines = String(markdown ?? '').split('\n');
  const blocks = [];
  for (let i = 0; i < lines.length; i++) {
    const open = lines[i].match(FENCE_OPEN);
    if (!open) continue;
    let end = -1;
    for (let j = i + 1; j < lines.length; j++)
      if (isClosingFence(lines[j], open[1])) {
        end = j;
        break;
      }
    if (end === -1) break;
    blocks.push({
      tag: open[2].toLowerCase(),
      body: lines.slice(i + 1, end).join('\n'),
      raw: lines.slice(i, end + 1).join('\n'),
    });
    i = end;
  }
  return blocks;
}

/** True for JSON that declares itself a chart (a chart type key, or a Chart.js config). */
export function looksLikeChart(value) {
  if (!isObject(value)) return false;
  if ('chartType' in value || 'chart_type' in value || 'charttype' in value) return true;
  if (isObject(value.chart)) return looksLikeChart(value.chart) || Boolean(chartKind(value.chart.type));
  const kind = chartKind(value.type ?? value.kind);
  if (!kind) return false;
  return ['data', 'labels', 'series', 'datasets', 'values', 'points', 'slices'].some((k) => k in value);
}

/** A "table" the model sent as chart JSON ({chartType:"table", columns, rows}) → {columns, rows}, else null. */
export function tableSpec(value) {
  if (!isObject(value)) return null;
  const kind = String(value.chartType ?? value.chart_type ?? value.type ?? '').toLowerCase();
  if (kind !== 'table') return null;
  let columns = value.columns ?? value.headers ?? value.header;
  let rows = value.rows ?? value.data;
  if (!Array.isArray(rows) || !rows.length) return null;
  if (!Array.isArray(columns) && rows.every(isObject)) columns = [...new Set(rows.flatMap(Object.keys))];
  if (!Array.isArray(columns) || !columns.length) return null;
  columns = columns.map((c) => (isObject(c) ? firstText(c.title, c.label, c.name, c.key) : text(c)));
  rows = rows.map((r) =>
    Array.isArray(r) ? columns.map((_, i) => text(r[i])) : isObject(r) ? columns.map((c) => text(r[c])) : [text(r)],
  );
  return { title: text(value.title), columns, rows };
}

/** Values of a series-ish entry: an array of numbers, of {x, y} / {label, value} objects, or of [x, y] pairs. */
function seriesValues(entry) {
  if (Array.isArray(entry)) return { values: entry };
  if (!isObject(entry)) return { values: [entry] };
  for (const key of ['values', 'data', 'y', 'counts', 'points']) if (Array.isArray(entry[key])) return { values: entry[key] };
  for (const key of ['value', 'y', 'count', 'percent', 'percentage', 'share', 'amount', 'total'])
    if (key in entry && !Array.isArray(entry[key]) && !isObject(entry[key])) return { values: [entry[key]], single: true };
  return { values: [] };
}

/** Splits values that are objects or [x, y] pairs into their own labels. */
function unpairValues(values) {
  if (!values.length) return null;
  if (values.every((v) => Array.isArray(v) && v.length >= 2))
    return { labels: values.map((v) => text(v[0])), values: values.map((v) => v[1]) };
  if (values.every(isObject)) {
    const rows = rowsData(values);
    if (rows && rows.series.length) return { labels: rows.labels, values: rows.series[0].values };
  }
  return null;
}

/** [{label, value}] / [{year, NLP, ML}] rows → {labels, series}. */
function rowsData(rows) {
  const objects = rows.filter(isObject);
  if (!objects.length) return null;
  const keys = [...new Set(objects.flatMap(Object.keys))];
  const numericShare = (k) => objects.filter((o) => chartNumber(o[k]) !== null).length / objects.length;
  let labelKey = LABEL_KEYS.find((k) => keys.includes(k) && numericShare(k) < 1);
  if (!labelKey) labelKey = keys.find((k) => numericShare(k) === 0);
  if (!labelKey) labelKey = LABEL_KEYS.find((k) => keys.includes(k));
  let valueKeys = keys.filter((k) => k !== labelKey && numericShare(k) >= 0.5);
  const preferred = VALUE_KEYS.filter((k) => valueKeys.includes(k));
  if (preferred.length === 1 && valueKeys.length > 1 && ['value', 'y', 'count'].includes(preferred[0]))
    valueKeys = preferred;
  if (!valueKeys.length) return null;
  return {
    labels: objects.map((o, i) => (labelKey ? text(o[labelKey]) : String(i + 1))),
    series: valueKeys.map((k) => ({ name: k, values: objects.map((o) => o[k]) })),
  };
}

/** {"A": 45, "B": 35} → {labels, series}. */
function mapData(map, name) {
  const entries = Object.entries(map).filter(([, v]) => chartNumber(v) !== null);
  if (!entries.length) return null;
  return { labels: entries.map(([k]) => k), series: [{ name, values: entries.map(([, v]) => v) }] };
}

/** Equal-width bins for raw observations (Sturges' rule). */
function binValues(values) {
  const nums = values.map(chartNumber).filter((n) => n !== null);
  if (nums.length < 2) return null;
  const min = Math.min(...nums);
  const max = Math.max(...nums);
  if (min === max) return { labels: [String(min)], counts: [nums.length] };
  const count = Math.max(2, Math.min(30, Math.ceil(Math.log2(nums.length) + 1)));
  const width = (max - min) / count;
  const counts = new Array(count).fill(0);
  for (const n of nums) counts[Math.min(count - 1, Math.floor((n - min) / width))]++;
  const round = (n) => Math.round(n * 100) / 100;
  return { labels: counts.map((_, i) => `${round(min + i * width)}–${round(min + (i + 1) * width)}`), counts };
}

/** Pulls {labels, series} out of the many data layouts models use. */
function extractData(input, kind, valueName) {
  let labels = null;
  for (const key of ['labels', 'categories', 'bins', 'ranges', 'buckets', 'x'])
    if (Array.isArray(input[key]) && input[key].length) {
      labels = input[key];
      break;
    }
  if (!labels && isObject(input.xAxis) && Array.isArray(input.xAxis.categories)) labels = input.xAxis.categories;
  if (!labels && isObject(input.xAxis) && Array.isArray(input.xAxis.data)) labels = input.xAxis.data;
  if (labels && labels.every(isObject)) labels = null; // rows, read below

  // Chart.js: { data: { labels, datasets: [{ label, data }] } }
  const nested = isObject(input.data) ? input.data : null;
  if (nested && (Array.isArray(nested.datasets) || Array.isArray(nested.series))) {
    const inner = extractData(nested, kind, valueName);
    if (inner) return { labels: labels && !inner.labelsFromData ? labels : inner.labels, series: inner.series };
  }

  let series = null;
  for (const key of ['series', 'datasets'])
    if (Array.isArray(input[key]) && input[key].length) {
      const list = input[key];
      if (list.every((v) => !isObject(v) && !Array.isArray(v))) {
        series = [{ name: valueName, values: list }];
        break;
      }
      // One pie slice per entry: [{name:"NLP", values:[45]}, …] with no labels.
      const entries = list.map((s, i) => {
        const { values, single } = seriesValues(s);
        return { name: isObject(s) ? firstText(s.name, s.label, s.category, s.key) || `Series ${i + 1}` : `Series ${i + 1}`, values, single };
      });
      if (!labels && entries.length > 1 && entries.every((e) => e.values.length === 1))
        return {
          labels: entries.map((e) => e.name),
          series: [{ name: valueName, values: entries.map((e) => e.values[0]) }],
          labelsFromData: true,
        };
      if (!labels && entries.length === 1 && list.every(isObject) && !entries[0].values.length) {
        const rows = rowsData(list);
        if (rows) return { ...rows, labelsFromData: true };
      }
      series = entries.map((e) => {
        const paired = !labels ? unpairValues(e.values) : null;
        if (paired) {
          labels = labels || paired.labels;
          return { name: e.name, values: paired.values };
        }
        return { name: e.name, values: e.values };
      });
      break;
    }

  if (!series)
    for (const key of ['values', 'data', 'y', 'counts', 'frequencies', 'slices', 'items', 'points', 'rows', 'segments']) {
      const v = input[key];
      if (Array.isArray(v) && v.length) {
        if (v.every(isObject)) {
          const rows = rowsData(v);
          if (rows) {
            if (labels && labels.length === rows.labels.length) rows.labels = labels;
            return { ...rows, labelsFromData: true };
          }
          continue;
        }
        const paired = !labels ? unpairValues(v) : null;
        if (paired) return { labels: paired.labels, series: [{ name: valueName, values: paired.values }], labelsFromData: true };
        series = [{ name: valueName, values: v }];
        break;
      }
      if (isObject(v)) {
        const mapped = mapData(v, valueName);
        if (mapped) return { ...mapped, labelsFromData: true };
      }
    }

  if (!series) return null;
  const longest = Math.max(0, ...series.map((s) => s.values.length));
  if (!labels) {
    if (kind === 'histogram' && series.length === 1 && longest >= 8) {
      const bins = binValues(series[0].values);
      if (bins) return { labels: bins.labels, series: [{ name: 'Count', values: bins.counts }] };
    }
    labels = Array.from({ length: longest }, (_, i) => String(i + 1));
  } else if (
    kind === 'histogram' &&
    labels.length === longest + 1 &&
    labels.every((l) => chartNumber(l) !== null)
  ) {
    // Bin edges [0, 10, 20] for counts [3, 5] → "0–10", "10–20".
    labels = labels.slice(0, -1).map((l, i) => `${l}–${labels[i + 1]}`);
  }
  return { labels, series };
}

/**
 * Canonical chart spec from model-written JSON, or null when it has nothing real to draw.
 * `aligned` is false when the model's labels and values disagreed in length (values were cut or padded).
 */
export function coerceChartSpec(input, { fallbackType = 'bar' } = {}) {
  if (Array.isArray(input)) input = { data: input };
  if (!isObject(input)) return null;
  if (isObject(input.chart)) input = { ...input.chart, ...input, chart: undefined };
  const options = isObject(input.options) ? input.options : {};
  const kind =
    chartKind(input.chartType ?? input.chart_type ?? input.charttype) ||
    chartKind(input.type) ||
    chartKind(input.kind) ||
    chartKind(fallbackType) ||
    'bar';
  const title = firstText(input.title?.text, input.title, options.plugins?.title?.text, options.title?.text, input.name, input.caption).slice(0, 160);
  const xTitle = firstText(input.xTitle, input.xLabel, input.x_label, input.xAxisLabel, input.labelTitle, axisTitle(input.xAxis), axisTitle(input.x_axis), axisTitle(options.scales?.x));
  const yTitle = firstText(input.yTitle, input.yLabel, input.y_label, input.yAxisLabel, input.valueTitle, axisTitle(input.yAxis), axisTitle(input.y_axis), axisTitle(options.scales?.y));
  const valueName = yTitle || (kind === 'pie' ? title : '') || 'Value';

  let points = null;
  if (kind === 'scatter' && Array.isArray(input.points)) {
    points = input.points
      .map((p) => (Array.isArray(p) ? [chartNumber(p[0]), chartNumber(p[1])] : isObject(p) ? [chartNumber(p.x), chartNumber(p.y)] : [null, null]))
      .filter(([x, y]) => x !== null && y !== null)
      .slice(0, 2000);
  }

  const data = extractData(input, kind, valueName);
  let labels = (data?.labels || []).slice(0, LIMIT).map((l) => (isObject(l) ? firstText(l.label, l.name) : text(l)).slice(0, 80));
  let aligned = true;
  let series = (data?.series || [])
    .map((s, i) => {
      if (s.values.length !== labels.length) aligned = false;
      return {
        name: text(s.name || `Series ${i + 1}`).slice(0, 60),
        values: labels.map((_, k) => chartNumber(s.values[k])),
      };
    })
    .filter((s) => s.values.some((v) => v !== null));

  if (kind === 'scatter') {
    if (!points?.length && series.length) {
      const xs = labels.map(chartNumber);
      if (xs.every((x) => x !== null))
        points = xs.map((x, i) => [x, series[0].values[i]]).filter(([, y]) => y !== null);
    }
    if (points?.length && !series.length) {
      const sorted = [...points].sort((a, b) => a[0] - b[0]);
      labels = sorted.map(([x]) => String(x));
      series = [{ name: yTitle || 'Y', values: sorted.map(([, y]) => y) }];
    }
  }

  if (!labels.length || !series.length) return null;
  if (kind === 'pie') series = series.slice(0, 1);
  const spec = { chartType: kind, title, xTitle, yTitle, labels, series, aligned };
  if (kind === 'scatter') {
    if (!points || points.length < 2) spec.chartType = 'line';
    else spec.points = points;
  }
  return spec;
}
