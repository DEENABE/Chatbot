import { getOrgDataConfig } from './config.js';
import { OrgDataError } from './errors.js';
import { parsePeriod } from './dateRange.js';
import { fetchDataset, getOrgViewer } from './service.js';
import { getOrgLink } from './identity.js';

/**
 * The chat fast path for organization records. "List my attendance from April to now, salary slip
 * and medical record" is recognised in code, each record is read with its fixed query (all of them
 * at the same time), and the answer is built straight from the rows: no language model, so the
 * reply comes back in milliseconds and every number in it is the database's own.
 */

// Words that name each standard record type, including common misspellings and Tamil words.
// `strong` words name the record on their own ("show payslip"); `weak` words are everyday words
// too ("salary trends in IT"), so they only count with "my"/"en" or an employee ID.
// A dataset in orgdata.json can replace these with its own "keywords" (all treated as strong).
const BUILTIN_KEYWORDS = {
  attendance: {
    strong: ['attendance', 'attendence', 'attendace', 'atendance', 'attandance', 'attendanc', 'present days', 'absent days', 'punch in', 'punch out', 'varugai', 'varugai pathivu'],
    weak: ['working days', 'punching', 'in time', 'out time', 'check in', 'check-in', 'late coming'],
  },
  payslip: {
    strong: ['payslip', 'pay slip', 'payslips', 'salary slip', 'salary silp', 'salary sleep', 'pay stub', 'sambalam'],
    weak: ['salary', 'salery', 'sallary', 'net pay', 'gross pay', 'take home', 'ctc', 'payroll'],
  },
  hr_profile: {
    strong: ['hr info', 'hr information', 'hr informatio', 'hr details', 'hr record', 'hr profile', 'employment details', 'service record', 'employee profile'],
    weak: ['employee details', 'job details', 'date of joining', 'joining date', 'doj', 'reporting manager', 'designation', 'manager'],
  },
  biodata: {
    strong: ['bio data', 'biodata', 'bio-data', 'personal details', 'personal info', 'personal information'],
    weak: ['date of birth', 'dob', 'blood group', 'home address', 'address', 'contact details', 'emergency contact', 'family details'],
  },
  medical: {
    strong: ['medical record', 'medical records', 'medical history', 'health record', 'mediclaim', 'fitness certificate'],
    weak: ['medical', 'health check', 'health checkup', 'insurance claim'],
  },
  leave: {
    strong: ['leave balance', 'leave history', 'leave record', 'leaves taken', 'leave details', 'leave status', 'leaves left'],
    weak: ['leaves', 'casual leave', 'sick leave', 'earned leave'],
  },
};

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function keywordRegex(words) {
  if (!words.length) return null;
  const parts = words.map((word) => {
    const body = escapeRe(word).replace(/[\s-]+/g, '[\\s_-]*');
    // Longer keywords also match a word they begin ("hr informatio", "attendance's"); short ones
    // ("dob", "ctc") must match whole.
    return word.length >= 4 ? `\\b${body}` : `\\b${body}\\b`;
  });
  return new RegExp(parts.join('|'), 'i');
}

// "my" in English and Tamil (en, enoda, ennudaya, enakku): the person is asking about themselves.
const PERSONAL = /\b(?:my|mine|our|en|enoda|ennoda|ennudaya|ennudaiya|enakku|enaku)\b/i;
const REQUEST =
  /\b(?:show|list|get|fetch|give|display|view|see|check|pull|send|tell|find|download|print|open|need|want|kaattu|kattu|kaatu|sollu|kudu|venum|vendum|paaru|paakanum)\b/i;
const GENERAL_QUESTION =
  /^\s*(?:what\s+(?:is|are|does)|what's|explain|define|describe|meaning\s+of|difference\s+between|how\s+(?:to|do|does|is|are|can)|why|write|draft|create|generate|make|design|calculate)\b/i;
const EMPLOYEE_REF =
  /\b(?:employee|emp|staff|batch|associate)\s*(?:id|no\.?|number|code|#)?\s*[:#-]?\s*([A-Za-z]{0,5}[-_]?\d{1,12}[A-Za-z]?)\b|\b(?:for|of)\s+(?!fy\d)([A-Za-z]{1,5}[-_]?\d{2,12})\b/i;

const keywordCache = new WeakMap();
function datasetMatchers(dataset) {
  if (keywordCache.has(dataset)) return keywordCache.get(dataset);
  const builtin = BUILTIN_KEYWORDS[dataset.id];
  const strong = dataset.keywords || builtin?.strong || [dataset.id.replace(/_/g, ' '), dataset.label.toLowerCase()];
  const weak = dataset.keywords ? [] : builtin?.weak || [];
  const matchers = { strong: keywordRegex(strong), weak: keywordRegex(weak) };
  keywordCache.set(dataset, matchers);
  return matchers;
}

/**
 * What the message asks for, or null when it is not a request for organization records.
 * @returns {{ datasetIds: string[], targetEmployeeId: string|null, period: object|null } | null}
 */
export function detectOrgDataRequest(message, cfg, { now = new Date() } = {}) {
  const text = String(message || '').trim();
  if (!text || text.length > 400 || !cfg) return null;
  const ref = text.match(EMPLOYEE_REF);
  const targetEmployeeId = ref ? ref[1] || ref[2] : null;
  const personal = PERSONAL.test(text) || !!targetEmployeeId;

  const datasetIds = Object.values(cfg.datasets)
    .filter((dataset) => {
      const { strong, weak } = datasetMatchers(dataset);
      return strong?.test(text) || (personal && weak?.test(text));
    })
    .map((d) => d.id);
  if (!datasetIds.length) return null;

  // "What is a salary slip?" or "write a leave policy" is a general question for the model;
  // "show my salary slip", "en attendance kaattu" or "attendance for E1050" is a records request.
  if (GENERAL_QUESTION.test(text) && !personal) return null;
  if (!personal && !REQUEST.test(text)) return null;

  const withoutRef = ref ? text.replace(ref[0], ' ') : text;
  return { datasetIds, targetEmployeeId, period: parsePeriod(withoutRef, { now }) };
}

// ── formatting ─────────────────────────────────────────────────────────

const headerText = (key) =>
  String(key)
    .replace(/_/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^./, (c) => c.toUpperCase());

const pad = (n) => String(n).padStart(2, '0');
const moneyFormat = new Intl.NumberFormat('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
// Only amounts get thousands separators (45,000.50); IDs, codes and counts stay as stored.
const MONEY_WORDS =
  /amount|amt|salary|pay|gross|net|basic|allowance|deduction|total|ctc|tax|tds|pf|esi|hra|bonus|incentive|earning|arrear|reimburse|premium|claim|wage/i;
const IDENTIFIER_COLUMN = /(?:^|[_\s])(?:no|num|number|id|code|account|acct|uan|pan)$|(?:No|Number|Id|Code)$/;
const MONEY_COLUMN = { test: (column) => MONEY_WORDS.test(column) && !IDENTIFIER_COLUMN.test(column) };

export function formatValue(value, column = '') {
  if (value === null || value === undefined || value === '') return '—';
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return '—';
    const date = `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
    const hasTime = value.getHours() || value.getMinutes() || value.getSeconds();
    if (value.getFullYear() === 1970 && value.getMonth() === 0 && value.getDate() === 1 && hasTime)
      return `${pad(value.getHours())}:${pad(value.getMinutes())}`; // a TIME column
    return hasTime ? `${date} ${pad(value.getHours())}:${pad(value.getMinutes())}` : date;
  }
  if (Buffer.isBuffer(value)) return '[binary]';
  const numeric =
    typeof value === 'number' || typeof value === 'bigint'
      ? value
      : typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value) && MONEY_COLUMN.test(column)
        ? Number(value) // MySQL and Oracle return DECIMAL amounts as text
        : null;
  if (numeric !== null) return MONEY_COLUMN.test(column) ? moneyFormat.format(numeric) : String(value);
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

const cell = (value, column) =>
  formatValue(value, column).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').slice(0, 200);

function table(rows, limit) {
  const columns = Object.keys(rows[0]);
  const lines = [
    `| ${columns.map(headerText).join(' | ')} |`,
    `| ${columns.map(() => '---').join(' | ')} |`,
    ...rows.slice(0, limit).map((row) => `| ${columns.map((c) => cell(row[c], c)).join(' | ')} |`),
  ];
  return lines.join('\n');
}

const fieldList = (row) =>
  Object.entries(row)
    .map(([key, value]) => `- **${headerText(key)}:** ${cell(value, key)}`)
    .join('\n');

function section(result) {
  const who = result.self ? '' : ` · Employee ${result.employeeId}`;
  const when = result.period?.label ? ` · ${result.period.label}` : '';
  const lines = [`### ${result.label}${who}${when}`];
  if (result.sensitive) lines.push('_Confidential. This access is recorded._');
  if (result.summary) lines.push(fieldList(result.summary));
  if (!result.rows.length) {
    lines.push(result.period?.label ? `No records for ${result.period.label}.` : 'No records found.');
  } else if (result.rows.length === 1 && Object.keys(result.rows[0]).length > 4) {
    lines.push(fieldList(result.rows[0])); // one wide record (profile, bio data) reads better as a list
  } else {
    lines.push(table(result.rows, result.displayRows));
    const shown = Math.min(result.rows.length, result.displayRows);
    if (result.rows.length > shown || result.truncated)
      lines.push(
        `_Showing ${shown} of ${result.truncated ? `more than ${result.rows.length}` : result.rows.length} rows. Ask for a shorter period to see the rest._`,
      );
  }
  return lines.join('\n\n');
}

function footer(results) {
  const fetched = results.filter((r) => !r.cached);
  const slowest = Math.max(0, ...results.map((r) => r.ms));
  const cachedNote = results.some((r) => r.cached)
    ? ` · some from a ${Math.max(...results.filter((r) => r.cached).map((r) => r.cacheAgeSeconds || 0))} s old copy`
    : '';
  return `_Live from the company database${fetched.length ? '' : ' (recent copy)'} · ${slowest} ms${cachedNote}_`;
}

/**
 * Answers a chat message from organization records, or returns null when the message is not such
 * a request (the normal chat pipeline then answers it).
 * @returns {Promise<{ text: string, datasets: string[] } | null>}
 */
export async function answerOrgDataQuestion({ userId, message, now = new Date() }) {
  const cfg = getOrgDataConfig();
  if (!cfg) return null;
  const request = detectOrgDataRequest(message, cfg, { now });
  if (!request) return null;

  if (!getOrgLink(userId)?.employeeId)
    return {
      text: 'Your chatbot account is not linked to an employee record, so I can’t show HR records. Sign out and sign in with your employee ID and company password.',
      datasets: [],
    };

  let viewer;
  try {
    viewer = await getOrgViewer(userId);
  } catch (error) {
    if (error instanceof OrgDataError) return { text: error.message, datasets: [] };
    throw error;
  }

  const settled = await Promise.allSettled(
    request.datasetIds.map((datasetId) => {
      const dataset = cfg.datasets[datasetId];
      const period = dataset.usesPeriod ? request.period : null;
      return fetchDataset({ userId, datasetId, targetEmployeeId: request.targetEmployeeId, period, viewer });
    }),
  );

  const sections = [];
  const results = [];
  settled.forEach((outcome, index) => {
    const dataset = cfg.datasets[request.datasetIds[index]];
    if (outcome.status === 'fulfilled') {
      results.push(outcome.value);
      sections.push(section(outcome.value));
    } else {
      const reason =
        outcome.reason instanceof OrgDataError
          ? outcome.reason.message
          : 'Something went wrong reading this record.';
      if (!(outcome.reason instanceof OrgDataError))
        console.error('[orgdata] unexpected error:', outcome.reason);
      sections.push(`### ${dataset.label}\n\n${reason}`);
    }
  });

  const greeting = viewer.name ? `Here you go, **${viewer.name}**` : 'Here you go';
  const identity = [viewer.employeeId, viewer.designation, viewer.department].filter(Boolean).join(' · ');
  const text = [
    `${greeting}${identity ? ` (${identity})` : ''}.`,
    ...sections,
    results.length ? footer(results) : '',
  ]
    .filter(Boolean)
    .join('\n\n');
  return { text, datasets: request.datasetIds };
}
