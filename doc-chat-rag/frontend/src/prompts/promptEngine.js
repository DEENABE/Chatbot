/**
 * Pure deterministic Prompt Generator engine shared across all views.
 * Produces tailored prompt structures for each of the 6 supported AI platforms.
 */

export const PLATFORMS = Object.freeze([
  {
    id: 'hal_gpt',
    name: 'HAL GPT',
    dotColor: '#6366f1',
    templateDescription: 'Template: Structured enterprise blocks with clear directives',
  },
  {
    id: 'chatgpt',
    name: 'ChatGPT',
    dotColor: '#10a37f',
    templateDescription: 'Template: Markdown sections with ## headings',
  },
  {
    id: 'gemini',
    name: 'Gemini',
    dotColor: '#4285f4',
    templateDescription: 'Template: Persona, goal, context, and grounded instructions',
  },
  {
    id: 'google_ai_studio',
    name: 'Google AI Studio',
    dotColor: '#0ea5e9',
    templateDescription: 'Template: System instruction block + structured user prompt',
  },
  {
    id: 'claude',
    name: 'Claude',
    dotColor: '#d97706',
    templateDescription: 'Template: XML-tagged sections (<role>, <task>, <context>)',
  },
  {
    id: 'microsoft_copilot',
    name: 'Microsoft Copilot',
    dotColor: '#2563eb',
    templateDescription: 'Template: Goal, Context, Source, and Expectations',
  },
]);

export const PLATFORM_MAP = Object.freeze(
  Object.fromEntries(PLATFORMS.map((platform) => [platform.id, platform])),
);

export function getPlatform(platformId) {
  return PLATFORM_MAP[platformId] || PLATFORM_MAP.chatgpt;
}

export const ROLE_PRESETS = Object.freeze([
  'Training Instructor',
  'Software Engineer',
  'Technical Writer',
  'Data Analyst',
  'Product Manager',
  'Executive Assistant',
  'Research Scientist',
  'Business Analyst',
  'Legal & Compliance Advisor',
  'Marketing Strategist',
  'Customer Support Specialist',
  'Project Manager',
]);

export const EXAMPLE_PRESETS = Object.freeze([
  {
    id: 'lesson_plan',
    label: 'Lesson plan (Input → Output)',
    value:
      'Input: Topic = "Prompt Engineering Fundamentals", Duration = 45 minutes\nOutput:\n- 0-5 min: Welcome & Objectives\n- 5-20 min: Core Prompt Structure (Role, Task, Context, Constraints)\n- 20-35 min: Hands-On Rewrite Activity\n- 35-45 min: Review & Q&A',
  },
  {
    id: 'meeting_email',
    label: 'Meeting notes → Action email',
    value:
      'Input: "Reviewed Q3 rollout. Priya owns API migration by Friday. Raj will benchmark latency next Tuesday."\nOutput:\nSubject: Q3 Rollout Action Items\n- Priya: Complete API migration by Friday.\n- Raj: Share latency benchmarks next Tuesday.',
  },
  {
    id: 'code_review',
    label: 'Code review finding',
    value:
      'Input: const sql = "SELECT * FROM users WHERE id = " + req.params.id;\nOutput:\n- Severity: Critical (SQL Injection)\n- Fix: Use a parameterized query: db.prepare("SELECT * FROM users WHERE id = ?").get(req.params.id)',
  },
  {
    id: 'json_extraction',
    label: 'Unstructured text → JSON',
    value:
      'Input: "Invoice #4082 from Apex Labs dated 2026-04-12 for $1,450.00 (Net 30)."\nOutput: {"invoice_number": "4082", "vendor": "Apex Labs", "date": "2026-04-12", "amount": 1450.00, "terms": "Net 30"}',
  },
  {
    id: 'grounded_qa',
    label: 'Grounded document Q&A',
    value:
      'Input: Policy states "Hardware defects are covered for 24 months from purchase date."\nQuestion: How long is the hardware warranty?\nOutput: Hardware defects are covered for 24 months from the purchase date (Source: Policy clause).',
  },
]);

export const OUTPUT_FORMAT_PRESETS = Object.freeze([
  'Bullet points',
  'Numbered list',
  'Markdown table',
  'JSON',
  'Step-by-step guide',
  'Executive summary',
  'Email / Memo',
  'Code with explanation',
  'Structured Markdown report',
  'Concise paragraph',
]);

export const TONE_PRESETS = Object.freeze([
  'Professional',
  'Formal',
  'Friendly',
  'Concise',
  'Technical',
  'Persuasive',
  'Instructional',
  'Empathetic',
  'Creative',
  'Neutral',
]);

export const EXPORT_FORMATS = Object.freeze([
  { id: 'txt', label: '.txt', mime: 'text/plain;charset=utf-8' },
  { id: 'md', label: '.md', mime: 'text/markdown;charset=utf-8' },
  { id: 'json', label: '.json', mime: 'application/json;charset=utf-8' },
]);

export const CATEGORY_COLOR_SWATCHES = Object.freeze([
  '#3b82f6',
  '#10b981',
  '#8b5cf6',
  '#f59e0b',
  '#ec4899',
  '#06b6d4',
  '#ef4444',
  '#6366f1',
]);

export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024; // 10 MB

function formatRoleSentence(role, verb = 'You are') {
  const clean = String(role || '').trim();
  if (!clean) return '';
  if (/^(you are|act as|assume the role)/i.test(clean)) {
    return /[.!?]$/.test(clean) ? clean : `${clean}.`;
  }
  const hasArticle = /^(a|an|the)\s+/i.test(clean);
  if (hasArticle) {
    return `${verb} ${clean.replace(/\.$/, '')}.`;
  }
  const article = /^[aeiou]/i.test(clean) ? 'an' : 'a';
  return `${verb} ${article} ${clean.replace(/\.$/, '')}.`;
}

function splitConstraints(constraints) {
  return String(constraints || '')
    .split(/\r?\n/)
    .map((line) => line.replace(/^[-*•]\s*/, '').trim())
    .filter(Boolean);
}

function activeDocuments(attachments) {
  if (!Array.isArray(attachments)) return [];
  return attachments.filter((item) => item && item.included !== false);
}

function escapeXmlAttr(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function formatDocsMarkdown(docs) {
  return docs
    .map((doc) => {
      const body = String(doc.text || '').trim();
      return body
        ? `### ${doc.name}\n${body}`
        : `### ${doc.name}\n[Attached reference file: ${doc.name}]`;
    })
    .join('\n\n');
}

function formatDocsBracket(docs) {
  return docs
    .map((doc) => {
      const body = String(doc.text || '').trim();
      return body
        ? `--- ${doc.name} ---\n${body}`
        : `--- ${doc.name} ---\n[Attached reference file: ${doc.name}]`;
    })
    .join('\n\n');
}

/**
 * Generates the live prompt text for the selected platform and form fields.
 */
export function buildPrompt(platformId, rawFields = {}) {
  const role = String(rawFields.role || '').trim();
  const task = String(rawFields.task || '').trim();
  const context = String(rawFields.context || '').trim();
  const constraintLines = splitConstraints(rawFields.constraints);
  const example = String(rawFields.example || '').trim();
  const outputFormat = String(rawFields.outputFormat || '').trim();
  const tone =
    rawFields.tone && String(rawFields.tone).trim().toLowerCase() !== 'none'
      ? String(rawFields.tone).trim()
      : '';
  const docs = activeDocuments(rawFields.attachments);

  const platform = getPlatform(platformId).id;

  // 1. ChatGPT — Markdown sections with ## headings (exact structure matching reference images)
  if (platform === 'chatgpt') {
    const parts = [];
    if (role) parts.push(formatRoleSentence(role, 'You are'));
    if (task) parts.push(`## Task\n${task}`);
    if (context) parts.push(`## Context\n${context}`);
    if (constraintLines.length) {
      parts.push(`## Constraints\n${constraintLines.map((c) => `- ${c}`).join('\n')}`);
    }
    if (example) parts.push(`## Example\n${example}`);
    if (docs.length) parts.push(`## Reference Documents\n${formatDocsMarkdown(docs)}`);
    if (outputFormat) parts.push(`## Output Format\n${outputFormat}`);
    if (tone) parts.push(`Tone: ${tone}.`);
    return parts.join('\n\n');
  }

  // 2. HAL GPT — Structured enterprise blocks
  if (platform === 'hal_gpt') {
    const parts = [];
    if (role) parts.push(`[ROLE]\n${formatRoleSentence(role, 'You are')}`);
    if (task) parts.push(`[TASK]\n${task}`);
    if (context) parts.push(`[CONTEXT]\n${context}`);
    if (constraintLines.length) {
      parts.push(`[CONSTRAINTS]\n${constraintLines.map((c) => `- ${c}`).join('\n')}`);
    }
    if (example) parts.push(`[EXAMPLE]\n${example}`);
    if (docs.length) parts.push(`[REFERENCE DOCUMENTS]\n${formatDocsBracket(docs)}`);
    if (outputFormat) parts.push(`[OUTPUT FORMAT]\n${outputFormat}`);
    if (tone) parts.push(`Tone: ${tone}.`);
    return parts.join('\n\n');
  }

  // 3. Gemini — Persona, goal, context, grounded instructions
  if (platform === 'gemini') {
    const parts = [];
    if (role) parts.push(formatRoleSentence(role, 'Act as'));
    if (task) parts.push(`Goal:\n${task}`);
    if (context) parts.push(`Context:\n${context}`);
    if (constraintLines.length) {
      parts.push(`Guidelines & Constraints:\n${constraintLines.map((c) => `- ${c}`).join('\n')}`);
    }
    if (example) parts.push(`Example:\n${example}`);
    if (docs.length) parts.push(`Reference Material:\n${formatDocsBracket(docs)}`);
    if (outputFormat) parts.push(`Response Format:\n${outputFormat}`);
    if (tone) parts.push(`Tone: ${tone}.`);
    return parts.join('\n\n');
  }

  // 4. Google AI Studio — System instructions + structured user prompt
  if (platform === 'google_ai_studio') {
    const systemLines = [];
    if (role) systemLines.push(formatRoleSentence(role, 'You are'));
    if (outputFormat) systemLines.push(`Format your response as: ${outputFormat}.`);
    if (tone) systemLines.push(`Tone: ${tone}.`);

    const userParts = [];
    if (task) userParts.push(`Task:\n${task}`);
    if (context) userParts.push(`Context:\n${context}`);
    if (constraintLines.length) {
      userParts.push(`Constraints:\n${constraintLines.map((c) => `- ${c}`).join('\n')}`);
    }
    if (example) userParts.push(`Few-Shot Example:\n${example}`);
    if (docs.length) userParts.push(`Reference Documents:\n${formatDocsBracket(docs)}`);

    if (!userParts.length && systemLines.length === 1 && tone && !role && !outputFormat) {
      return `Tone: ${tone}.`;
    }
    const sections = [];
    if (systemLines.length) {
      sections.push(`### System Instructions\n${systemLines.join('\n')}`);
    }
    if (userParts.length) {
      sections.push(`### User Prompt\n${userParts.join('\n\n')}`);
    }
    return sections.join('\n\n');
  }

  // 5. Claude — XML-tagged sections
  if (platform === 'claude') {
    const parts = [];
    if (role) parts.push(`<role>\n${formatRoleSentence(role, 'You are')}\n</role>`);
    if (task) parts.push(`<task>\n${task}\n</task>`);
    if (context) parts.push(`<context>\n${context}\n</context>`);
    if (constraintLines.length) {
      parts.push(`<constraints>\n${constraintLines.map((c) => `- ${c}`).join('\n')}\n</constraints>`);
    }
    if (example) parts.push(`<example>\n${example}\n</example>`);
    if (docs.length) {
      const xmlDocs = docs
        .map((doc) => {
          const body = String(doc.text || '').trim() || `[Attached file: ${doc.name}]`;
          return `  <document name="${escapeXmlAttr(doc.name)}">\n${body}\n  </document>`;
        })
        .join('\n');
      parts.push(`<documents>\n${xmlDocs}\n</documents>`);
    }
    if (outputFormat) parts.push(`<output_format>\n${outputFormat}\n</output_format>`);
    if (tone) parts.push(`<tone>${tone}</tone>`);
    return parts.join('\n\n');
  }

  // 6. Microsoft Copilot — Goal, Context, Source, Expectations
  const parts = [];
  if (task) parts.push(`Goal: ${task}`);
  if (context) parts.push(`Context: ${context}`);
  if (docs.length) parts.push(`Source:\n${formatDocsBracket(docs)}`);
  if (example) parts.push(`Example:\n${example}`);

  const expectations = [];
  if (role) expectations.push(`- ${formatRoleSentence(role, 'Act as')}`);
  for (const line of constraintLines) expectations.push(`- ${line}`);
  if (outputFormat) expectations.push(`- Format the output as: ${outputFormat}.`);
  if (tone) expectations.push(`- Maintain a ${tone.toLowerCase()} tone.`);

  if (!parts.length && expectations.length === 1 && tone && !role && !outputFormat && !constraintLines.length) {
    return `Tone: ${tone}.`;
  }
  if (expectations.length) {
    parts.push(`Expectations:\n${expectations.join('\n')}`);
  }
  return parts.join('\n\n');
}

/**
 * Formats prompt text into a single-line compact preview (used on Dashboard Recent prompts).
 */
export function compactPromptPreview(promptText, maxLen = 110) {
  const flat = String(promptText || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (flat.length <= maxLen) return flat;
  return `${flat.slice(0, maxLen).trimEnd()}...`;
}

/**
 * Prepares downloadable content + filename for Export prompt (.txt / .md / .json).
 */
export function buildExportPayload(promptText, meta = {}, format = 'txt') {
  const platform = getPlatform(meta.platform);
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  const slug = platform.id.replace(/[^a-z0-9]+/gi, '-');

  if (format === 'json') {
    const content = JSON.stringify(
      {
        platform: platform.name,
        platformId: platform.id,
        category: meta.category || '',
        role: meta.role || '',
        task: meta.task || '',
        context: meta.context || '',
        constraints: meta.constraints || '',
        example: meta.example || '',
        outputFormat: meta.outputFormat || '',
        tone: meta.tone || '',
        attachments: (meta.attachments || []).map((a) => ({
          name: a.name,
          size: a.size,
          chars: a.chars,
        })),
        generatedPrompt: promptText,
        charCount: promptText.length,
        exportedAt: new Date().toISOString(),
      },
      null,
      2,
    );
    return {
      filename: `prompt-${slug}-${stamp}.json`,
      mime: 'application/json;charset=utf-8',
      content,
    };
  }

  if (format === 'md') {
    const header = [
      `# ${platform.name} Prompt`,
      '',
      meta.category ? `> **Category:** ${meta.category}` : null,
      `> **Generated:** ${new Date().toLocaleString()}`,
      '',
      '---',
      '',
    ]
      .filter((line) => line !== null)
      .join('\n');
    return {
      filename: `prompt-${slug}-${stamp}.md`,
      mime: 'text/markdown;charset=utf-8',
      content: `${header}${promptText}\n`,
    };
  }

  return {
    filename: `prompt-${slug}-${stamp}.txt`,
    mime: 'text/plain;charset=utf-8',
    content: promptText,
  };
}

export function triggerTextDownload(content, filename, mime = 'text/plain;charset=utf-8') {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
