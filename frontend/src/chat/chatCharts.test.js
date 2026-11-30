import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeChart, splitChartBlocks } from './chatCharts.js';

const charts = (content) => splitChartBlocks(content).filter((s) => s.type === 'chart');

test('a ```chart block becomes a chart segment between text segments', () => {
  const segments = splitChartBlocks(
    'Intro\n```chart\n{"chartType":"bar","title":"T","labels":["A","B"],"series":[{"name":"S","values":[1,2]}]}\n```\nAfter',
  );
  assert.deepEqual(
    segments.map((s) => s.type),
    ['text', 'chart', 'text'],
  );
  assert.deepEqual(segments[1].chart.labels, ['A', 'B']);
  assert.deepEqual(segments[1].chart.series[0].values, [1, 2]);
});

test('a chart the model fenced as ```json is drawn', () => {
  const [seg] = charts(
    'Here:\n```json\n{\n "chartType": "line",\n "title": "AI",\n "labels": ["2023", "2025", "2030"],\n "series": [\n  {"name": "NLP", "values": [60, 70, 90]},\n  {"name": "ML", "values": [50, 75, 100]}\n ]\n}\n```',
  );
  assert.equal(seg.chart.chartType, 'line');
  assert.equal(seg.chart.series.length, 2);
});

test('a pie written one slice per series, without labels, is drawn as one series', () => {
  const [seg] = charts(
    '```json\n{"chartType":"pie","title":"Focus","series":[{"name":"NLP","values":[45]},{"name":"ML","values":[35]},{"name":"Ethics","values":[20]}]}\n```',
  );
  assert.equal(seg.chart.chartType, 'pie');
  assert.deepEqual(seg.chart.labels, ['NLP', 'ML', 'Ethics']);
  assert.deepEqual(seg.chart.series[0].values, [45, 35, 20]);
});

test('Chart.js configs, row lists and value maps are read', () => {
  const chartJs = normalizeChart({
    type: 'doughnut',
    data: { labels: ['A', 'B'], datasets: [{ label: 'Share', data: [60, 40] }] },
  });
  assert.equal(chartJs.chartType, 'pie');
  assert.deepEqual(chartJs.series[0].values, [60, 40]);

  const rows = normalizeChart({
    chartType: 'Bar Chart',
    data: [
      { category: 'X', value: '1,200' },
      { category: 'Y', value: '45%' },
    ],
  });
  assert.equal(rows.chartType, 'bar');
  assert.deepEqual(rows.labels, ['X', 'Y']);
  assert.deepEqual(rows.series[0].values, [1200, 45]);

  const map = normalizeChart({ chartType: 'pie', data: { Yes: 70, No: 30 } });
  assert.deepEqual(map.labels, ['Yes', 'No']);

  const wide = normalizeChart({
    chartType: 'graph',
    data: [
      { year: 2023, NLP: 60, ML: 50 },
      { year: 2025, NLP: 70, ML: 75 },
    ],
  });
  assert.equal(wide.chartType, 'line');
  assert.deepEqual(wide.labels, ['2023', '2025']);
  assert.deepEqual(
    wide.series.map((s) => s.name),
    ['NLP', 'ML'],
  );
});

test('histograms: raw observations are binned and bin edges become ranges', () => {
  const raw = normalizeChart({ chartType: 'histogram', values: [1, 2, 2, 3, 3, 3, 4, 4, 5, 9] });
  assert.equal(raw.chartType, 'histogram');
  assert.equal(
    raw.series[0].values.reduce((a, b) => a + b, 0),
    10,
  );
  const edges = normalizeChart({ chartType: 'histogram', labels: [0, 10, 20], series: [{ name: 'n', values: [3, 5] }] });
  assert.deepEqual(edges.labels, ['0–10', '10–20']);
});

test('json with trailing commas or single quotes still parses', () => {
  const [seg] = charts("```js\n{chartType: 'pie', labels: ['A', 'B',], values: [1, 2,],}\n```");
  assert.equal(seg.chart.chartType, 'pie');
  assert.deepEqual(seg.chart.series[0].values, [1, 2]);
});

test('ordinary JSON and other code blocks are left as written', () => {
  const content =
    '```json\n{"name":"config","debug":true}\n```\n```python\nprint(1)\n```\n```json\n{"chartType":"bar","labels":["A"],"series":[{"name":"S","values":[3]}]}\n```';
  const segments = splitChartBlocks(content);
  assert.equal(charts(content).length, 1);
  assert.match(segments[0].text, /"debug":true/);
  assert.match(segments[0].text, /```python\nprint\(1\)\n```/);
});

test('a chartType "table" becomes a markdown table', () => {
  const segments = splitChartBlocks(
    '```chart\n{"chartType":"table","title":"Overview","columns":["Feature","Description"],"rows":[["Core","NLP | reasoning"]]}\n```',
  );
  assert.equal(segments.length, 1);
  assert.equal(segments[0].type, 'text');
  assert.match(segments[0].text, /\| Feature \| Description \|/);
  assert.match(segments[0].text, /NLP \\\| reasoning/);
});

test('a chart block still streaming shows the pending placeholder', () => {
  assert.equal(splitChartBlocks('Intro\n```chart\n{"chartType":').at(-1).type, 'chart-pending');
  assert.equal(splitChartBlocks('Intro\n```json\n{"chartType": "pie",').at(-1).type, 'chart-pending');
  assert.equal(splitChartBlocks('Intro\n```json\n{"name": "x",').at(-1).type, 'text');
});

test('JSON with no numbers stays text', () => {
  const content = '```chart\n{"chartType":"bar","labels":["A"],"series":[{"name":"S","values":["n/a"]}]}\n```';
  assert.equal(charts(content).length, 0);
  assert.match(splitChartBlocks(content)[0].text, /```chart/);
});
