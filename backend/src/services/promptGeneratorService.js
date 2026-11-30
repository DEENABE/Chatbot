import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { db } from './db.js';
import { config } from '../config.js';
import { ValidationError } from '../lib/validate.js';
import { parseDocument } from '../docintel/parser.js';
import { formatOf, safeFileName } from '../docintel/formats.js';
import { ocrImageBuffer } from '../docintel/ocr.js';
import { pdfOcr } from '../docintel/runtime.js';
import { display } from '../docintel/values.js';

export const PROMPT_PLATFORMS = Object.freeze([
  'hal_gpt',
  'chatgpt',
  'gemini',
  'google_ai_studio',
  'claude',
  'microsoft_copilot',
]);

export const MAX_PROMPT_ATTACHMENT_BYTES = 10 * 1024 * 1024; // 10 MB per file
const MAX_EXTRACTED_CHARS = 25_000;
const MAX_IMPORT_ITEMS = 1000;

const IMAGE_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.bmp',
  '.gif',
  '.tif',
  '.tiff',
]);

const EXTRA_TEXT_EXTENSIONS = new Set([
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.py',
  '.java',
  '.c',
  '.cpp',
  '.h',
  '.hpp',
  '.cs',
  '.go',
  '.rs',
  '.rb',
  '.php',
  '.sql',
  '.sh',
  '.bash',
  '.ps1',
  '.bat',
  '.cmd',
  '.css',
  '.scss',
  '.less',
  '.ini',
  '.toml',
  '.conf',
  '.cfg',
  '.properties',
  '.svg',
]);

export const DEFAULT_CATEGORIES = Object.freeze([
  {
    name: 'Writing',
    description: 'Emails, reports, documentation, articles, and communications',
    color: '#3b82f6',
  },
  {
    name: 'Coding',
    description: 'Code generation, debugging, refactoring, and architecture reviews',
    color: '#10b981',
  },
  {
    name: 'Analysis',
    description: 'Data exploration, document summaries, and structured extraction',
    color: '#8b5cf6',
  },
  {
    name: 'Training & Education',
    description: 'Lesson plans, curriculum design, exercises, and study guides',
    color: '#f59e0b',
  },
  {
    name: 'Business & Strategy',
    description: 'Executive briefs, proposals, project plans, and stakeholder memos',
    color: '#ec4899',
  },
]);

export const DEFAULT_TEMPLATES = Object.freeze([
  {
    name: 'Lesson Plan Builder',
    description: 'Build a structured 45-minute training session with objectives and exercises.',
    platform: 'chatgpt',
    category: 'Training & Education',
    role: 'Training Instructor',
    task: 'Create a 45-minute lesson plan on the topic below.',
    context: 'Audience consists of working professionals who need practical takeaways they can apply right away.',
    constraints:
      'Include 3 clear learning objectives\nBreak the session into timed segments totaling 45 minutes\nAdd one hands-on activity and a quick knowledge check',
    example: '',
    outputFormat: 'Step-by-step guide',
    tone: 'Professional',
  },
  {
    name: 'Executive Decision Brief',
    description: 'Distill notes or reports into a concise leadership summary with key actions.',
    platform: 'hal_gpt',
    category: 'Business & Strategy',
    role: 'Executive Assistant',
    task: 'Synthesize the provided material into a concise executive decision brief.',
    context: 'Prepared for senior leadership who need risks, options, and recommended next steps in under two minutes.',
    constraints:
      'Keep total length under 300 words\nSeparate confirmed facts from recommendations\nHighlight top 3 decisions and owners',
    example: '',
    outputFormat: 'Executive summary',
    tone: 'Formal',
  },
  {
    name: 'Code Review & Security Audit',
    description: 'Identify bugs, security flaws, and maintainability issues with fixes.',
    platform: 'claude',
    category: 'Coding',
    role: 'Software Engineer',
    task: 'Review the provided code for bugs, security vulnerabilities, edge cases, and maintainability improvements.',
    context: 'Production application where input validation, reliability, and clear error handling are critical.',
    constraints:
      'Group findings by severity (Critical, High, Medium, Low)\nProvide exact corrected code snippets\nExplain the root cause of each issue briefly',
    example: '',
    outputFormat: 'Code with explanation',
    tone: 'Technical',
  },
  {
    name: 'Document & Data Insights',
    description: 'Extract grounded trends, metrics, and anomalies from uploaded documents or tables.',
    platform: 'gemini',
    category: 'Analysis',
    role: 'Data Analyst',
    task: 'Analyze the attached document or dataset and surface key trends, anomalies, and actionable insights.',
    context: 'Rely strictly on the supplied material and flag any missing or ambiguous data points.',
    constraints:
      'Cite specific sections, rows, or numbers for every finding\nDo not invent figures not present in the source\nSummarize key metrics in a Markdown table',
    example: '',
    outputFormat: 'Markdown table',
    tone: 'Professional',
  },
  {
    name: 'Workplace Memo & Policy Draft',
    description: 'Draft clear internal announcements or policy updates for cross-functional teams.',
    platform: 'microsoft_copilot',
    category: 'Writing',
    role: 'Technical Writer',
    task: 'Draft a clear internal announcement memo communicating the updates below.',
    context: 'Shared across departments with mixed technical backgrounds.',
    constraints:
      'Lead with the primary takeaway in the opening two sentences\nInclude explicit action items, owners, and due dates\nUse plain, jargon-free language',
    example: '',
    outputFormat: 'Email / Memo',
    tone: 'Friendly',
  },
  {
    name: 'Structured JSON Extractor',
    description: 'Few-shot extraction template for turning unstructured text into strict JSON.',
    platform: 'google_ai_studio',
    category: 'Analysis',
    role: 'Research Scientist',
    task: 'Extract structured fields from the input text strictly matching the schema in the example.',
    context: 'Output feeds an automated downstream parser and must adhere to exact field names.',
    constraints:
      'Return valid JSON only with no markdown fences or commentary\nUse null for missing fields rather than guessing\nPreserve original dates, currencies, and units',
    example:
      'Input: "Invoice #4082 from Apex Labs dated 2026-04-12 for $1,450.00 (Net 30)."\nOutput: {"invoice_number": "4082", "vendor": "Apex Labs", "date": "2026-04-12", "amount": 1450.00, "terms": "Net 30"}',
    outputFormat: 'JSON',
    tone: 'Concise',
  },
]);

function normalizeText(value, maxLen = 10_000) {
  if (value == null) return '';
  const text = String(value).replace(/\r\n/g, '\n');
  return text.length > maxLen ? text.slice(0, maxLen) : text;
}

function normalizePlatform(value, fallback = 'chatgpt') {
  const clean = String(value || '')
    .trim()
    .toLowerCase();
  if (PROMPT_PLATFORMS.includes(clean)) return clean;
  return fallback;
}

function normalizeColor(value, fallback = '#6366f1') {
  const clean = String(value || '').trim();
  return /^#[0-9a-fA-F]{6}$/.test(clean) ? clean : fallback;
}

function safeParseAttachments(raw) {
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function sanitizeAttachments(attachments) {
  if (!Array.isArray(attachments)) return [];
  return attachments.slice(0, 12).map((item) => ({
    id: normalizeText(item?.id || randomUUID(), 80),
    name: normalizeText(item?.name || 'document', 260),
    size: Number.isFinite(Number(item?.size)) ? Math.max(0, Number(item.size)) : 0,
    kind: normalizeText(item?.kind || 'file', 40),
    chars: Number.isFinite(Number(item?.chars)) ? Math.max(0, Number(item.chars)) : 0,
    truncated: Boolean(item?.truncated),
    included: item?.included !== false,
    note: normalizeText(item?.note || '', 300),
    // Store bounded snippet in history metadata so DB rows stay compact.
    preview: normalizeText(item?.preview || item?.text || '', 500),
  }));
}

function seedDefaultsForUser(userId, { forceCategories = false, forceTemplates = false } = {}) {
  const now = new Date().toISOString();
  const insertCat = db.prepare(`
    INSERT OR IGNORE INTO prompt_categories
      (id, userId, name, description, color, isDefault, createdAt, updatedAt)
    VALUES (?, ?, ?, ?, ?, 1, ?, ?)
  `);
  const insertTpl = db.prepare(`
    INSERT INTO prompt_templates
      (id, userId, name, description, platform, category, role, task, context, constraints, example, outputFormat, tone, isDefault, createdAt, updatedAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
  `);
  const markSeeded = db.prepare(`
    INSERT OR IGNORE INTO prompt_user_meta (userId, seededAt) VALUES (?, ?)
  `);

  const run = db.transaction(() => {
    const meta = db.prepare('SELECT userId FROM prompt_user_meta WHERE userId = ?').get(userId);
    const shouldSeedCats = forceCategories || !meta;
    const shouldSeedTpls = forceTemplates || !meta;

    if (shouldSeedCats) {
      for (const cat of DEFAULT_CATEGORIES) {
        insertCat.run(randomUUID(), userId, cat.name, cat.description, cat.color, now, now);
      }
    }
    if (shouldSeedTpls) {
      const existingNames = new Set(
        db
          .prepare('SELECT lower(name) AS name FROM prompt_templates WHERE userId = ?')
          .all(userId)
          .map((row) => row.name),
      );
      for (const tpl of DEFAULT_TEMPLATES) {
        if (!existingNames.has(tpl.name.toLowerCase())) {
          insertTpl.run(
            randomUUID(),
            userId,
            tpl.name,
            tpl.description,
            tpl.platform,
            tpl.category,
            tpl.role,
            tpl.task,
            tpl.context,
            tpl.constraints,
            tpl.example,
            tpl.outputFormat,
            tpl.tone,
            now,
            now,
          );
        }
      }
    }
    markSeeded.run(userId, now);
  });

  run();
}

export function ensureUserSeeded(userId) {
  const meta = db.prepare('SELECT userId FROM prompt_user_meta WHERE userId = ?').get(userId);
  if (!meta) {
    seedDefaultsForUser(userId);
  }
}

function mapCategory(row) {
  return {
    id: row.id,
    name: row.name,
    description: row.description || '',
    color: row.color || '#6366f1',
    isDefault: Boolean(row.isDefault),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapTemplate(row) {
  return {
    id: row.id,
    name: row.name,
    description: row.description || '',
    platform: normalizePlatform(row.platform),
    category: row.category || '',
    role: row.role || '',
    task: row.task || '',
    context: row.context || '',
    constraints: row.constraints || '',
    example: row.example || '',
    outputFormat: row.outputFormat || '',
    tone: row.tone || 'Professional',
    isDefault: Boolean(row.isDefault),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapHistory(row) {
  return {
    id: row.id,
    platform: normalizePlatform(row.platform),
    category: row.category || '',
    role: row.role || '',
    task: row.task || '',
    context: row.context || '',
    constraints: row.constraints || '',
    example: row.example || '',
    outputFormat: row.outputFormat || '',
    tone: row.tone || 'Professional',
    attachments: safeParseAttachments(row.attachmentsJson),
    generatedPrompt: row.generatedPrompt || '',
    charCount: Number(row.charCount) || String(row.generatedPrompt || '').length,
    createdAt: row.createdAt,
  };
}

export function getPromptState(userId) {
  ensureUserSeeded(userId);

  const categories = db
    .prepare(
      'SELECT * FROM prompt_categories WHERE userId = ? ORDER BY isDefault DESC, lower(name) ASC',
    )
    .all(userId)
    .map(mapCategory);

  const templates = db
    .prepare('SELECT * FROM prompt_templates WHERE userId = ? ORDER BY updatedAt DESC, lower(name) ASC')
    .all(userId)
    .map(mapTemplate);

  const history = db
    .prepare('SELECT * FROM prompt_history WHERE userId = ? ORDER BY createdAt DESC LIMIT 500')
    .all(userId)
    .map(mapHistory);

  const usageByPlatform = {};
  for (const platform of PROMPT_PLATFORMS) {
    usageByPlatform[platform] = 0;
  }
  const usageRows = db
    .prepare(
      'SELECT platform, COUNT(*) AS total FROM prompt_history WHERE userId = ? GROUP BY platform',
    )
    .all(userId);
  for (const row of usageRows) {
    const key = normalizePlatform(row.platform, '');
    if (key && key in usageByPlatform) {
      usageByPlatform[key] = Number(row.total) || 0;
    }
  }

  const totalPromptsRow = db
    .prepare('SELECT COUNT(*) AS total FROM prompt_history WHERE userId = ?')
    .get(userId);

  return {
    categories,
    templates,
    history,
    stats: {
      promptsGenerated: Number(totalPromptsRow?.total) || 0,
      templatesCount: templates.length,
      categoriesCount: categories.length,
      usageByPlatform,
    },
  };
}

export function createCategory(userId, payload = {}) {
  ensureUserSeeded(userId);
  const name = normalizeText(payload.name, 80).trim();
  if (!name) throw new ValidationError('Category name is required.');
  const description = normalizeText(payload.description, 300).trim();
  const color = normalizeColor(payload.color, '#6366f1');

  const duplicate = db
    .prepare('SELECT id FROM prompt_categories WHERE userId = ? AND lower(name) = lower(?)')
    .get(userId, name);
  if (duplicate) {
    throw new ValidationError(`Category "${name}" already exists.`);
  }

  const now = new Date().toISOString();
  const id = randomUUID();
  db.prepare(
    `INSERT INTO prompt_categories
      (id, userId, name, description, color, isDefault, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
  ).run(id, userId, name, description, color, now, now);

  const row = db
    .prepare('SELECT * FROM prompt_categories WHERE id = ? AND userId = ?')
    .get(id, userId);
  return mapCategory(row);
}

export function updateCategory(userId, categoryId, payload = {}) {
  const existing = db
    .prepare('SELECT * FROM prompt_categories WHERE id = ? AND userId = ?')
    .get(categoryId, userId);
  if (!existing) {
    throw new ValidationError('Category not found.', 404);
  }

  const nextName =
    payload.name !== undefined ? normalizeText(payload.name, 80).trim() : existing.name;
  if (!nextName) throw new ValidationError('Category name cannot be empty.');

  const duplicate = db
    .prepare(
      'SELECT id FROM prompt_categories WHERE userId = ? AND lower(name) = lower(?) AND id != ?',
    )
    .get(userId, nextName, categoryId);
  if (duplicate) {
    throw new ValidationError(`Category "${nextName}" already exists.`);
  }

  const nextDescription =
    payload.description !== undefined
      ? normalizeText(payload.description, 300).trim()
      : existing.description;
  const nextColor =
    payload.color !== undefined ? normalizeColor(payload.color, existing.color) : existing.color;
  const now = new Date().toISOString();

  const run = db.transaction(() => {
    db.prepare(
      `UPDATE prompt_categories
       SET name = ?, description = ?, color = ?, updatedAt = ?
       WHERE id = ? AND userId = ?`,
    ).run(nextName, nextDescription, nextColor, now, categoryId, userId);

    // Keep templates and history aligned when a category is renamed.
    if (nextName !== existing.name) {
      db.prepare(
        'UPDATE prompt_templates SET category = ? WHERE userId = ? AND lower(category) = lower(?)',
      ).run(nextName, userId, existing.name);
      db.prepare(
        'UPDATE prompt_history SET category = ? WHERE userId = ? AND lower(category) = lower(?)',
      ).run(nextName, userId, existing.name);
    }
  });
  run();

  const updated = db
    .prepare('SELECT * FROM prompt_categories WHERE id = ? AND userId = ?')
    .get(categoryId, userId);
  return mapCategory(updated);
}

export function deleteCategory(userId, categoryId) {
  const res = db
    .prepare('DELETE FROM prompt_categories WHERE id = ? AND userId = ?')
    .run(categoryId, userId);
  if (res.changes === 0) {
    throw new ValidationError('Category not found.', 404);
  }
  return { deleted: true, id: categoryId };
}

export function createTemplate(userId, payload = {}) {
  ensureUserSeeded(userId);
  const name = normalizeText(payload.name, 120).trim();
  if (!name) throw new ValidationError('Template name is required.');

  const platform = normalizePlatform(payload.platform, 'chatgpt');
  const category = normalizeText(payload.category, 80).trim() || 'Writing';
  const description = normalizeText(payload.description, 400).trim();
  const role = normalizeText(payload.role, 200).trim();
  const task = normalizeText(payload.task, 8_000).trim();
  const context = normalizeText(payload.context, 8_000).trim();
  const constraints = normalizeText(payload.constraints, 6_000).trim();
  const example = normalizeText(payload.example, 8_000).trim();
  const outputFormat = normalizeText(payload.outputFormat, 300).trim();
  const tone = normalizeText(payload.tone, 100).trim() || 'Professional';

  const now = new Date().toISOString();
  const id = randomUUID();

  db.prepare(
    `INSERT INTO prompt_templates
      (id, userId, name, description, platform, category, role, task, context, constraints, example, outputFormat, tone, isDefault, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
  ).run(
    id,
    userId,
    name,
    description,
    platform,
    category,
    role,
    task,
    context,
    constraints,
    example,
    outputFormat,
    tone,
    now,
    now,
  );

  const row = db
    .prepare('SELECT * FROM prompt_templates WHERE id = ? AND userId = ?')
    .get(id, userId);
  return mapTemplate(row);
}

export function updateTemplate(userId, templateId, payload = {}) {
  const existing = db
    .prepare('SELECT * FROM prompt_templates WHERE id = ? AND userId = ?')
    .get(templateId, userId);
  if (!existing) {
    throw new ValidationError('Template not found.', 404);
  }

  const name =
    payload.name !== undefined ? normalizeText(payload.name, 120).trim() : existing.name;
  if (!name) throw new ValidationError('Template name cannot be empty.');

  const now = new Date().toISOString();
  db.prepare(
    `UPDATE prompt_templates
     SET name = ?, description = ?, platform = ?, category = ?, role = ?, task = ?,
         context = ?, constraints = ?, example = ?, outputFormat = ?, tone = ?, updatedAt = ?
     WHERE id = ? AND userId = ?`,
  ).run(
    name,
    payload.description !== undefined
      ? normalizeText(payload.description, 400).trim()
      : existing.description,
    payload.platform !== undefined ? normalizePlatform(payload.platform, existing.platform) : existing.platform,
    payload.category !== undefined ? normalizeText(payload.category, 80).trim() : existing.category,
    payload.role !== undefined ? normalizeText(payload.role, 200).trim() : existing.role,
    payload.task !== undefined ? normalizeText(payload.task, 8_000).trim() : existing.task,
    payload.context !== undefined ? normalizeText(payload.context, 8_000).trim() : existing.context,
    payload.constraints !== undefined
      ? normalizeText(payload.constraints, 6_000).trim()
      : existing.constraints,
    payload.example !== undefined ? normalizeText(payload.example, 8_000).trim() : existing.example,
    payload.outputFormat !== undefined
      ? normalizeText(payload.outputFormat, 300).trim()
      : existing.outputFormat,
    payload.tone !== undefined ? normalizeText(payload.tone, 100).trim() : existing.tone,
    now,
    templateId,
    userId,
  );

  const updated = db
    .prepare('SELECT * FROM prompt_templates WHERE id = ? AND userId = ?')
    .get(templateId, userId);
  return mapTemplate(updated);
}

export function deleteTemplate(userId, templateId) {
  const res = db
    .prepare('DELETE FROM prompt_templates WHERE id = ? AND userId = ?')
    .run(templateId, userId);
  if (res.changes === 0) {
    throw new ValidationError('Template not found.', 404);
  }
  return { deleted: true, id: templateId };
}

export function savePromptHistory(userId, payload = {}) {
  ensureUserSeeded(userId);
  const generatedPrompt = normalizeText(payload.generatedPrompt, 120_000).trim();
  if (!generatedPrompt) {
    throw new ValidationError('Generated prompt cannot be empty.');
  }

  const platform = normalizePlatform(payload.platform, 'chatgpt');
  const category = normalizeText(payload.category, 80).trim();
  const role = normalizeText(payload.role, 200).trim();
  const task = normalizeText(payload.task, 8_000).trim();
  const context = normalizeText(payload.context, 8_000).trim();
  const constraints = normalizeText(payload.constraints, 6_000).trim();
  const example = normalizeText(payload.example, 8_000).trim();
  const outputFormat = normalizeText(payload.outputFormat, 300).trim();
  const tone = normalizeText(payload.tone, 100).trim();
  const attachments = sanitizeAttachments(payload.attachments);
  const now = new Date().toISOString();
  const id = randomUUID();

  db.prepare(
    `INSERT INTO prompt_history
      (id, userId, platform, category, role, task, context, constraints, example, outputFormat, tone, attachmentsJson, generatedPrompt, charCount, createdAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    userId,
    platform,
    category,
    role,
    task,
    context,
    constraints,
    example,
    outputFormat,
    tone,
    JSON.stringify(attachments),
    generatedPrompt,
    generatedPrompt.length,
    now,
  );

  const row = db
    .prepare('SELECT * FROM prompt_history WHERE id = ? AND userId = ?')
    .get(id, userId);
  return mapHistory(row);
}

export function deleteHistoryItem(userId, historyId) {
  const res = db
    .prepare('DELETE FROM prompt_history WHERE id = ? AND userId = ?')
    .run(historyId, userId);
  if (res.changes === 0) {
    throw new ValidationError('History entry not found.', 404);
  }
  return { deleted: true, id: historyId };
}

export function clearPromptHistory(userId) {
  const res = db.prepare('DELETE FROM prompt_history WHERE userId = ?').run(userId);
  return { cleared: res.changes };
}

export function exportPromptData(userId) {
  const state = getPromptState(userId);
  return {
    version: 1,
    exportedAt: new Date().toISOString(),
    app: 'Chanakya Prompt Generator',
    categories: state.categories,
    templates: state.templates,
    history: state.history,
  };
}

export function importPromptData(userId, payload = {}, mode = 'merge') {
  ensureUserSeeded(userId);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new ValidationError('Import payload must be a JSON object.');
  }
  const importMode = mode === 'replace' ? 'replace' : 'merge';
  const categories = Array.isArray(payload.categories)
    ? payload.categories.slice(0, MAX_IMPORT_ITEMS)
    : [];
  const templates = Array.isArray(payload.templates)
    ? payload.templates.slice(0, MAX_IMPORT_ITEMS)
    : [];
  const history = Array.isArray(payload.history)
    ? payload.history.slice(0, MAX_IMPORT_ITEMS)
    : [];

  if (!categories.length && !templates.length && !history.length) {
    throw new ValidationError('No categories, templates, or history found in the imported file.');
  }

  const now = new Date().toISOString();
  const imported = { categories: 0, templates: 0, history: 0 };

  const run = db.transaction(() => {
    if (importMode === 'replace') {
      db.prepare('DELETE FROM prompt_categories WHERE userId = ?').run(userId);
      db.prepare('DELETE FROM prompt_templates WHERE userId = ?').run(userId);
      db.prepare('DELETE FROM prompt_history WHERE userId = ?').run(userId);
    }

    const insertCat = db.prepare(
      `INSERT OR IGNORE INTO prompt_categories
        (id, userId, name, description, color, isDefault, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
    );
    for (const item of categories) {
      const name = normalizeText(item?.name, 80).trim();
      if (!name) continue;
      const res = insertCat.run(
        randomUUID(),
        userId,
        name,
        normalizeText(item?.description, 300).trim(),
        normalizeColor(item?.color, '#6366f1'),
        normalizeText(item?.createdAt, 40) || now,
        now,
      );
      if (res.changes > 0) imported.categories += 1;
    }

    const existingTplNames = new Set(
      db
        .prepare('SELECT lower(name) AS name FROM prompt_templates WHERE userId = ?')
        .all(userId)
        .map((r) => r.name),
    );
    const insertTpl = db.prepare(
      `INSERT INTO prompt_templates
        (id, userId, name, description, platform, category, role, task, context, constraints, example, outputFormat, tone, isDefault, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
    );
    for (const item of templates) {
      let name = normalizeText(item?.name, 120).trim();
      if (!name) continue;
      if (importMode === 'merge' && existingTplNames.has(name.toLowerCase())) {
        name = `${name} (Imported)`;
      }
      existingTplNames.add(name.toLowerCase());
      insertTpl.run(
        randomUUID(),
        userId,
        name,
        normalizeText(item?.description, 400).trim(),
        normalizePlatform(item?.platform, 'chatgpt'),
        normalizeText(item?.category, 80).trim() || 'Writing',
        normalizeText(item?.role, 200).trim(),
        normalizeText(item?.task, 8_000).trim(),
        normalizeText(item?.context, 8_000).trim(),
        normalizeText(item?.constraints, 6_000).trim(),
        normalizeText(item?.example, 8_000).trim(),
        normalizeText(item?.outputFormat, 300).trim(),
        normalizeText(item?.tone, 100).trim() || 'Professional',
        normalizeText(item?.createdAt, 40) || now,
        now,
      );
      imported.templates += 1;
    }

    const insertHistory = db.prepare(
      `INSERT INTO prompt_history
        (id, userId, platform, category, role, task, context, constraints, example, outputFormat, tone, attachmentsJson, generatedPrompt, charCount, createdAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const item of history) {
      const generatedPrompt = normalizeText(item?.generatedPrompt, 120_000).trim();
      if (!generatedPrompt) continue;
      insertHistory.run(
        randomUUID(),
        userId,
        normalizePlatform(item?.platform, 'chatgpt'),
        normalizeText(item?.category, 80).trim(),
        normalizeText(item?.role, 200).trim(),
        normalizeText(item?.task, 8_000).trim(),
        normalizeText(item?.context, 8_000).trim(),
        normalizeText(item?.constraints, 6_000).trim(),
        normalizeText(item?.example, 8_000).trim(),
        normalizeText(item?.outputFormat, 300).trim(),
        normalizeText(item?.tone, 100).trim(),
        JSON.stringify(sanitizeAttachments(item?.attachments)),
        generatedPrompt,
        generatedPrompt.length,
        normalizeText(item?.createdAt, 40) || now,
      );
      imported.history += 1;
    }
  });

  run();
  return { imported, state: getPromptState(userId) };
}

export function resetPromptDefaults(userId, { clearHistory = false } = {}) {
  const run = db.transaction(() => {
    db.prepare('DELETE FROM prompt_categories WHERE userId = ?').run(userId);
    db.prepare('DELETE FROM prompt_templates WHERE userId = ?').run(userId);
    if (clearHistory) {
      db.prepare('DELETE FROM prompt_history WHERE userId = ?').run(userId);
    }
    db.prepare('DELETE FROM prompt_user_meta WHERE userId = ?').run(userId);
  });
  run();
  seedDefaultsForUser(userId, { forceCategories: true, forceTemplates: true });
  return getPromptState(userId);
}

function formatTablesPreview(tables) {
  if (!Array.isArray(tables) || !tables.length) return '';
  const blocks = [];
  for (const table of tables.slice(0, 4)) {
    const cols = Array.isArray(table.columns) ? table.columns : [];
    const rows = Array.isArray(table.rows) ? table.rows.slice(0, 60) : [];
    const lines = [];
    if (table.name) lines.push(`Sheet/Table: ${table.name}`);
    if (cols.length) lines.push(cols.join(' | '));
    for (const row of rows) {
      const vals = Array.isArray(row) ? row : row?.values || [];
      lines.push(vals.map((v) => display(v).replace(/\s+/g, ' ').trim()).join(' | '));
    }
    if (table.rows?.length > 60) {
      lines.push(`... (${table.rows.length - 60} more rows omitted)`);
    }
    blocks.push(lines.join('\n'));
  }
  return blocks.join('\n\n');
}

function capExtractedText(raw) {
  const clean = String(raw || '')
    .replace(/\r\n/g, '\n')
    .replace(/\u0000/g, '')
    .trim();
  if (clean.length <= MAX_EXTRACTED_CHARS) {
    return { text: clean, truncated: false };
  }
  return {
    text: `${clean.slice(0, MAX_EXTRACTED_CHARS)}\n...[truncated]`,
    truncated: true,
  };
}

/**
 * Extracts text from an uploaded prompt reference file (image OCR, PDF, Word, Excel, CSV,
 * PowerPoint, Markdown, JSON, plain text, or source code) up to 10 MB.
 * Always deletes the temporary uploaded file once read.
 */
export async function extractPromptAttachment({ filePath, originalName, mimeType, size }) {
  const safeName = safeFileName(originalName || path.basename(filePath || 'document'));
  const ext = path.extname(safeName).toLowerCase();

  try {
    const stat = await fs.stat(filePath);
    const actualSize = Number.isFinite(Number(size)) && Number(size) > 0 ? Number(size) : stat.size;
    if (actualSize > MAX_PROMPT_ATTACHMENT_BYTES) {
      throw new ValidationError(`"${safeName}" exceeds the 10 MB limit.`, 413);
    }

    // 1. Images: run bundled offline Tesseract OCR if available; never fail hard if image has no text
    if (IMAGE_EXTENSIONS.has(ext) || String(mimeType || '').startsWith('image/')) {
      const bytes = await fs.readFile(filePath);
      let ocrText = '';
      let note = '';
      try {
        const result = await ocrImageBuffer(bytes, { langDir: config.ocrDir });
        ocrText = result.text || '';
        if (!result.available) {
          note = 'Attached image reference (offline OCR language data not installed).';
        } else if (!ocrText) {
          note = 'Attached image reference (no readable text detected via OCR).';
        } else {
          note = `OCR extracted (${result.confidence}% confidence)`;
        }
      } catch {
        note = 'Attached image reference.';
      }
      const { text, truncated } = capExtractedText(ocrText);
      return {
        id: randomUUID(),
        name: safeName,
        size: actualSize,
        kind: 'image',
        text,
        chars: text.length,
        truncated,
        included: true,
        note,
      };
    }

    // 2. Document Intelligence supported formats (PDF, DOCX, XLSX, CSV, PPTX, HTML, JSON, TXT, RTF...)
    if (formatOf(safeName)) {
      const parsed = await parseDocument(filePath, safeName, {
        mime: mimeType,
        ocr: pdfOcr,
      });
      const tablePreview = formatTablesPreview(parsed.tables);
      let combined = String(parsed.text || '').trim();
      if (!combined && tablePreview) {
        combined = tablePreview;
      } else if (tablePreview && parsed.kind === 'spreadsheet') {
        combined = tablePreview;
      }
      const { text, truncated } = capExtractedText(combined);
      const warnings = Array.isArray(parsed.warnings) && parsed.warnings.length ? parsed.warnings[0] : '';
      return {
        id: randomUUID(),
        name: safeName,
        size: actualSize,
        kind: parsed.kind || 'document',
        text,
        chars: text.length,
        truncated,
        included: true,
        note:
          warnings ||
          (text ? `Extracted ${text.length.toLocaleString()} chars` : 'No readable text found in document.'),
      };
    }

    // 3. Plain-text / code files
    const buffer = await fs.readFile(filePath);
    const probe = buffer.subarray(0, Math.min(buffer.length, 8192));
    const hasNull = probe.includes(0);
    if (
      !hasNull &&
      (EXTRA_TEXT_EXTENSIONS.has(ext) ||
        String(mimeType || '').startsWith('text/') ||
        String(mimeType || '').includes('json') ||
        String(mimeType || '').includes('xml'))
    ) {
      const { text, truncated } = capExtractedText(buffer.toString('utf8'));
      return {
        id: randomUUID(),
        name: safeName,
        size: actualSize,
        kind: 'text',
        text,
        chars: text.length,
        truncated,
        included: true,
        note: text ? `Read ${text.length.toLocaleString()} chars` : 'Empty text file.',
      };
    }

    // 4. Unknown binary file — attach as named reference without crashing
    return {
      id: randomUUID(),
      name: safeName,
      size: actualSize,
      kind: 'file',
      text: '',
      chars: 0,
      truncated: false,
      included: true,
      note: 'Attached as file reference (binary format).',
    };
  } finally {
    if (filePath) {
      await fs.unlink(filePath).catch(() => {});
    }
  }
}
