/**
 * Context Validator: checks the resolved operation before execution and the produced answer after it.
 *
 * Checks follow the OPERATION and the task's OUTPUT CONTRACT, never a particular sentence:
 *   pre  - resolution schema (resolver), plan/tool arguments (planner), intent consistency (a value that resolved to
 *          a period may not be answered by the arithmetic shortcut), date ranges (order, bounds, future years),
 *          required slots.
 *   post - a chart task must contain a real chart block whose data validates (docintel/charts.normalizeChart);
 *          a file task must contain a file link, not instructions; a calculation must match the exact result;
 *          figures the model produced without sources must be labelled as estimates; future years as projections.
 * Every failed post-check has one safe repair: a corrective model call that must itself validate, or an honest note.
 */
import { normalizeChart } from '../docintel/charts.js';
import {
  CHART_FENCE_TAGS,
  JSON_FENCE_TAGS,
  coerceChartSpec,
  fencedBlocks,
  looksLikeChart,
  parseChartJson,
} from '../lib/chartSpec.js';

const FILE_LINK = /#chanakya-(?:output|docintel)=/;
// Fences a model mis-tags a chart with (```json, ```js, untagged, ```graph …).
const OTHER_CHART_TAGS = new Set([...JSON_FENCE_TAGS, ...CHART_FENCE_TAGS.filter((t) => t !== 'chart')]);

/** The canonical ```chart block for a validated chart. */
const chartBlock = (chart) =>
  `\`\`\`chart\n${JSON.stringify({
    chartType: chart.chartType,
    title: chart.title,
    xTitle: chart.xTitle,
    yTitle: chart.yTitle,
    labels: chart.labels,
    series: chart.series,
    ...(chart.points ? { points: chart.points } : {}),
  })}\n\`\`\``;
const ESTIMATE_WORDS =
  /\b(?:estimate[sd]?|approximate(?:ly)?|approx\.?|roughly|around|projected|projection|forecast|illustrative|indicative|not (?:verified|official)|based on (?:publicly|available|reported)|source[sd]?:|according to|as reported|reported by|unverified)\b/i;
const INSTRUCTIONS =
  /\b(?:you can (?:use|open|convert|save)|steps? to convert|follow these steps|open (?:the file )?in (?:microsoft )?word|use an? (?:online )?(?:converter|tool)|save as\b[^.]{0,40}\bfrom the file menu|click (?:on )?file)\b/i;

/** Pre-execution checks. Returns {ok, issues, resolution} with a possibly corrected resolution. */
export function validateBeforeExecution(resolution, plan, { now = new Date() } = {}) {
  const issues = [];
  const out = { ...resolution };
  // Intent consistency: only a resolved calculation may use the deterministic arithmetic shortcut.
  if (out.allowDirectMath && out.taskIntent !== 'MATH' && out.intent !== 'MATH') {
    out.allowDirectMath = false;
    issues.push({
      code: 'MATH_SHORTCUT_BLOCKED',
      detail: `resolved as ${out.intent}/${out.operation}, not a calculation`,
    });
  }
  const range = out.task?.slots?.date_range;
  if (range) {
    const start = range.start?.year;
    const end = range.end?.year;
    if ((start && (start < 1900 || start > 2100)) || (end && (end < 1900 || end > 2100)))
      issues.push({ code: 'DATE_OUT_OF_BOUNDS', detail: `${start}–${end}` });
    if (range.reordered) issues.push({ code: 'DATE_RANGE_REORDERED', detail: `${start}–${end}` });
    if (end && end > now.getFullYear())
      issues.push({
        code: 'FUTURE_YEARS',
        detail: `${end} is after ${now.getFullYear()}: values for it are projections`,
      });
  }
  if (plan && !plan.valid) issues.push({ code: 'PLAN_INVALID', detail: plan.errors.join('; ') });
  if (plan?.missing?.length)
    issues.push({ code: 'MISSING_SLOTS', detail: plan.missing.join(', ') });
  return {
    ok: !issues.some((i) => ['PLAN_INVALID', 'DATE_OUT_OF_BOUNDS'].includes(i.code)),
    issues,
    resolution: out,
  };
}

/**
 * A chart written in the wrong fence (```json or an untagged fence) that is otherwise valid: the content is right,
 * only the tag is wrong, so it can be repaired exactly, without another model call.
 */
export function mistaggedChart(answer) {
  for (const block of fencedBlocks(answer)) {
    if (!OTHER_CHART_TAGS.has(block.tag)) continue;
    try {
      const raw = parseChartJson(block.body);
      if (!looksLikeChart(raw) && !Array.isArray(raw?.labels)) continue;
      const spec = coerceChartSpec(raw);
      // Labels and values that disagree in length are not "otherwise valid": leave them to the repair.
      if (!spec?.aligned) continue;
      const chart = normalizeChart(spec);
      return { fence: block.raw, chart, block: chartBlock(chart) };
    } catch {
      // not a chart
    }
  }
  return null;
}

/**
 * Every ```chart block in an answer, parsed and validated. Layout variants the chat draws (one pie slice
 * per series, [{label, value}] rows, Chart.js configs) are read the same way here.
 */
export function extractCharts(answer) {
  const charts = [];
  for (const block of fencedBlocks(answer)) {
    if (block.tag !== 'chart') continue;
    try {
      const raw = parseChartJson(block.body);
      const spec = coerceChartSpec(raw);
      const chart = normalizeChart(spec || raw);
      charts.push({ ok: Boolean(spec?.aligned), chart, raw });
    } catch (error) {
      charts.push({ ok: false, error: error.message });
    }
  }
  return charts;
}

/**
 * Post-execution checks of a model answer against the plan's output contract.
 * @returns {{ok:boolean, issues:Array<{code:string,detail?:string}>, charts:Array, needsChartRepair:boolean, notes:string[]}}
 */
export function validateAnswer(answer, { resolution, plan, hasSources = false, now = new Date() }) {
  const issues = [];
  const notes = [];
  const text = String(answer || '');
  const expects = plan?.expects;
  const charts = extractCharts(text);
  let needsChartRepair = false;

  if (
    expects === 'chart' &&
    resolution?.operation !== 'QUERY_OUTPUT' &&
    resolution?.operation !== 'SUPPRESS_TOPIC'
  ) {
    const valid = charts.filter((c) => c.ok);
    const retag = !valid.length ? mistaggedChart(text) : null;
    if (retag) {
      issues.push({ code: 'CHART_MISTAGGED', detail: 'valid chart JSON in the wrong code fence' });
      return { ok: false, issues, charts, needsChartRepair: false, retag, notes };
    }
    if (!valid.length) {
      issues.push({
        code: charts.length ? 'CHART_INVALID' : 'CHART_MISSING',
        detail: charts[0]?.error || 'no chart block',
      });
      needsChartRepair = true;
    } else {
      const wanted = resolution?.task?.slots?.chart_type;
      const drawn = valid.at(-1).chart.chartType;
      if (
        wanted &&
        wanted !== 'table' &&
        drawn !== wanted &&
        !(wanted === 'bar' && drawn === 'histogram')
      )
        issues.push({ code: 'CHART_TYPE_MISMATCH', detail: `asked ${wanted}, drew ${drawn}` });
      const range = resolution?.task?.slots?.date_range;
      const years = valid
        .at(-1)
        .chart.labels.map((l) => Number(String(l).match(/\b(19|20)\d{2}\b/)?.[0]))
        .filter(Boolean);
      if (range?.start?.year && range?.end?.year && years.length) {
        const outside = years.filter((y) => y < range.start.year || y > range.end.year);
        if (outside.length)
          issues.push({
            code: 'CHART_OUTSIDE_RANGE',
            detail: `${outside.join(', ')} outside ${range.start.year}–${range.end.year}`,
          });
      }
    }
  }
  // Figures produced without sources must say they are estimates; future years must say projection.
  const numeric =
    charts.some((c) => c.ok) || (expects === 'table' && /\d{2,}/.test(text) && /\|/.test(text));
  if (numeric && !hasSources && !ESTIMATE_WORDS.test(text)) {
    issues.push({ code: 'UNLABELLED_FIGURES' });
    notes.push(
      '_These figures are model estimates, not verified data — check them against an official source before relying on them._',
    );
  }
  const end = resolution?.task?.slots?.date_range?.end?.year;
  if (
    numeric &&
    end &&
    end > now.getFullYear() &&
    !/\b(?:project(?:ed|ion)s?|forecast|expected|estimate)/i.test(text)
  ) {
    issues.push({ code: 'UNLABELLED_PROJECTION' });
    notes.push(`_Values after ${now.getFullYear()} are projections, not reported figures._`);
  }
  if (expects === 'file' && !FILE_LINK.test(text)) {
    issues.push({
      code: INSTRUCTIONS.test(text) ? 'INSTRUCTIONS_INSTEAD_OF_FILE' : 'FILE_MISSING',
    });
  }
  if (resolution?.math && expects === 'number') {
    const value = resolution.math.value;
    const numbers = (text.match(/-?\d[\d,]*(?:\.\d+)?/g) || []).map((n) =>
      Number(n.replace(/,/g, '')),
    );
    if (
      numbers.length &&
      !numbers.some((n) => Math.abs(n - value) < 1e-9 * Math.max(1, Math.abs(value)))
    )
      issues.push({ code: 'MATH_MISMATCH', detail: `expected ${value}` });
  }
  return { ok: issues.length === 0, issues, charts, needsChartRepair, notes };
}

/** Corrective prompt for a chart that was asked for but not (validly) drawn. */
export function chartRepairPrompt(resolution) {
  const slots = resolution?.task?.slots || {};
  return {
    system:
      'Return ONLY a JSON object for a chart: {"chartType": "bar|line|pie|area|scatter|histogram", "title": string, "xTitle": string, "yTitle": string, "labels": [string], "series": [{"name": string, "values": [number]}], "estimated": boolean}. Every series has exactly one number per label. Use figures you know; when they are estimates set "estimated": true. If you cannot give real figures, return {"error": "no reliable data"}.',
    prompt: `Chart request: ${resolution?.standaloneQuery || ''}\nFields: ${JSON.stringify(slots).slice(0, 800)}`,
  };
}

/** Validate a repaired chart object and render it as a fenced block (or null). */
export function repairedChartBlock(object, resolution) {
  if (!object || object.error) return null;
  try {
    const wanted = resolution?.task?.slots?.chart_type;
    const chart = normalizeChart({
      ...object,
      chartType: wanted && wanted !== 'table' ? wanted : object.chartType,
    });
    const lengths = (object.series || []).map((s) => s.values?.length || 0);
    if (!lengths.every((n) => n === (object.labels || []).length)) return null;
    const block = {
      chartType: chart.chartType,
      title: chart.title,
      xTitle: chart.xTitle,
      yTitle: chart.yTitle,
      labels: chart.labels,
      series: chart.series,
    };
    return {
      chart,
      block: `\n\n\`\`\`chart\n${JSON.stringify(block)}\n\`\`\`\n`,
      estimated: object.estimated !== false,
    };
  } catch {
    return null;
  }
}
