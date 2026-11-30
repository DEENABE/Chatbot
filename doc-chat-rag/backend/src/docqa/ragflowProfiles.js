// Reverse-engineered from infiniflow/ragflow (Apache-2.0):
//   - `rag/app/{laws,paper,qa,resume,manual,book,presentation,table,naive}.py`:
//     Domain profile auto-detection and template-based structural chunking
//   - `rag/nlp/{query,search,synonym}.py` (`FulltextQueryer`):
//     Weighted query analysis, synonym expansion, and RAPTOR hierarchical overview synthesis
import { chunkText } from '../lib/chunkText.js';
import { HybridChunker, toDoclingDocument } from '../docintel/doclingDocument.js';
import { keywordTokens } from './structuredStore.js';

export const DOCUMENT_PROFILES = Object.freeze({
  LAWS: 'laws',
  PAPER: 'paper',
  QA: 'qa',
  RESUME: 'resume',
  MANUAL: 'manual',
  PRESENTATION: 'presentation',
  TABLE: 'table',
  GENERAL: 'general',
});

const QA_PAIR_RE =
  /(?:^|\n)\s*(?:Q(?:\d+)?|Question(?:\s+\d+)?)[\s.:)-]+([^\n]+)\n+\s*(?:A(?:\d+)?|Answer(?:\s+\d+)?)[\s.:)-]+([\s\S]*?)(?=(?:\n\s*(?:Q(?:\d+)?|Question(?:\s+\d+)?)[\s.:)-]+)|$)/gi;

const LEGAL_MARKER_RE =
  /(?:^|\n)\s*((?:ARTICLE|SECTION|CLAUSE|PART|SCHEDULE)\s+[IVXLCDM\d]+(?:\.\d+)*(?:\s*[:.—-]\s*[^\n]{1,90})?)/gi;

const RESUME_SECTION_RE =
  /(?:^|\n)\s*(?:#{1,4}\s*)?(EDUCATION|EXPERIENCE|WORK\s+EXPERIENCE|PROFESSIONAL\s+EXPERIENCE|EMPLOYMENT\s+HISTORY|TECHNICAL\s+SKILLS|SKILLS|CORE\s+COMPETENCIES|PROJECTS|KEY\s+PROJECTS|CERTIFICATIONS|ACHIEVEMENTS|AWARDS|PUBLICATIONS|SUMMARY|PROFESSIONAL\s+SUMMARY|OBJECTIVE|LANGUAGES)\s*[:\n]/gi;

const PAPER_SECTION_RE =
  /(?:^|\n)\s*(?:#{1,4}\s*|\d+(?:\.\d+)*\s+)?(ABSTRACT|INTRODUCTION|RELATED\s+WORK|BACKGROUND|METHODOLOGY|METHODS|EXPERIMENTAL\s+SETUP|EXPERIMENTS|RESULTS|DISCUSSION|LIMITATIONS|CONCLUSION|CONCLUSIONS|REFERENCES)\s*[:\n]/gi;

// Curated offline synonym dictionary inspired by `rag/nlp/synonym.py`
const SYNONYM_MAP = new Map(
  Object.entries({
    salary: ['compensation', 'remuneration', 'pay', 'ctc', 'wage', 'earnings'],
    compensation: ['salary', 'remuneration', 'pay', 'ctc'],
    leave: ['vacation', 'pto', 'absence', 'holiday', 'time-off'],
    vacation: ['leave', 'pto', 'holiday'],
    revenue: ['turnover', 'sales', 'income', 'earnings', 'receipts'],
    turnover: ['revenue', 'sales', 'attrition'],
    profit: ['margin', 'ebitda', 'net-income', 'surplus'],
    employee: ['staff', 'worker', 'personnel', 'member', 'associate'],
    staff: ['employee', 'personnel', 'team'],
    joined: ['hired', 'onboarded', 'started', 'appointed'],
    hired: ['joined', 'onboarded', 'recruited'],
    termination: ['cancellation', 'dismissal', 'severance', 'exit'],
    contract: ['agreement', 'covenant', 'pact', 'deed'],
    agreement: ['contract', 'understanding', 'arrangement'],
    risk: ['hazard', 'threat', 'vulnerability', 'exposure', 'liability'],
    vendor: ['supplier', 'contractor', 'provider', 'seller'],
    supplier: ['vendor', 'provider', 'manufacturer'],
    invoice: ['bill', 'receipt', 'statement', 'ledger'],
    budget: ['allocation', 'allowance', 'funding', 'outlay'],
    allowance: ['budget', 'stipend', 'benefit', 'entitlement'],
    policy: ['guideline', 'rule', 'regulation', 'standard', 'handbook'],
  }),
);

/**
 * Auto-detects the RAGFlow document template profile (`rag/app/*`) from file metadata & content.
 */
export function detectDocumentProfile({
  filename = '',
  text = '',
  blocks = [],
  tables = [],
  metadata = {},
} = {}) {
  const lowerName = String(filename || '').toLowerCase();
  const sample = String(text || '').slice(0, 25_000);

  if (metadata?.slides || /\.(?:pptx|ppt)$/i.test(lowerName)) {
    return DOCUMENT_PROFILES.PRESENTATION;
  }
  if (/\.(?:xlsx|xlsm|xls|csv|tsv)$/i.test(lowerName) || (tables.length > 0 && !sample.trim())) {
    return DOCUMENT_PROFILES.TABLE;
  }

  // 1. Q&A / FAQ profile (`rag/app/qa.py`)
  const qaMatches = [...sample.matchAll(QA_PAIR_RE)];
  if (qaMatches.length >= 2 || /\b(?:faq|q&a|qna)\b/i.test(lowerName) && qaMatches.length >= 1) {
    return DOCUMENT_PROFILES.QA;
  }

  // 2. Resume / CV profile (`rag/app/resume.py`)
  const resumeSections = new Set(
    [...sample.matchAll(RESUME_SECTION_RE)].map((m) => m[1].toUpperCase().replace(/\s+/g, ' ')),
  );
  if (
    (/\b(?:resume|cv|curriculum[-_ ]vitae|biodata)\b/i.test(lowerName) &&
      resumeSections.size >= 1) ||
    resumeSections.size >= 3
  ) {
    return DOCUMENT_PROFILES.RESUME;
  }

  // 3. Academic Paper profile (`rag/app/paper.py`)
  const paperSections = new Set(
    [...sample.matchAll(PAPER_SECTION_RE)].map((m) => m[1].toUpperCase().replace(/\s+/g, ' ')),
  );
  if (
    (paperSections.has('ABSTRACT') && paperSections.size >= 3) ||
    paperSections.size >= 4
  ) {
    return DOCUMENT_PROFILES.PAPER;
  }

  // 4. Legal / Laws / Contract profile (`rag/app/laws.py`)
  const legalMatches = [...sample.matchAll(LEGAL_MARKER_RE)];
  const hasLegalTerms =
    /\b(?:hereinafter|whereas|indemnif|governing\s+law|jurisdiction|force\s+majeure|severability|arbitration|sub-clause)\b/i.test(
      sample,
    );
  if (legalMatches.length >= 2 || (legalMatches.length >= 1 && hasLegalTerms)) {
    return DOCUMENT_PROFILES.LAWS;
  }

  // 5. Manual / Technical Guide (`rag/app/manual.py`)
  const headingCount =
    blocks.filter((b) => b.type === 'heading').length ||
    (sample.match(/^(?:#{1,6}\s+.+|\d+(?:\.\d+)+\s+[A-Z].+)$/gm) || []).length;
  if (headingCount >= 2) {
    return DOCUMENT_PROFILES.MANUAL;
  }

  return DOCUMENT_PROFILES.GENERAL;
}

/**
 * `rag/app/qa.py`: Extracts Question-Answer pairs as self-contained atomic chunks.
 */
export function chunkQaProfile(text, { size = 900, overlap = 140 } = {}) {
  const clean = String(text || '').replace(/\r/g, '');
  const chunks = [];
  let lastIndex = 0;

  for (const match of clean.matchAll(QA_PAIR_RE)) {
    const before = clean.slice(lastIndex, match.index).trim();
    if (before) {
      for (const c of chunkText(before, { size, overlap })) chunks.push(c);
    }
    const q = match[1].trim();
    const a = match[2].trim();
    const combined = `[Q&A] Q: ${q}\nA: ${a}`;
    if (combined.length <= size) {
      chunks.push(combined);
    } else {
      for (const part of chunkText(a, { size: Math.max(200, size - q.length - 25), overlap })) {
        chunks.push(`[Q&A] Q: ${q}\nA: ${part}`);
      }
    }
    lastIndex = match.index + match[0].length;
  }

  const tail = clean.slice(lastIndex).trim();
  if (tail) {
    for (const c of chunkText(tail, { size, overlap })) chunks.push(c);
  }
  return chunks.length ? chunks : chunkText(clean, { size, overlap });
}

/**
 * `rag/app/laws.py`: Splits legal/contract documents by Article / Section / Clause hierarchy.
 */
export function chunkLawsProfile(text, { size = 900, overlap = 140 } = {}) {
  const clean = String(text || '').replace(/\r/g, '');
  const matches = [...clean.matchAll(LEGAL_MARKER_RE)];
  if (!matches.length) return chunkText(clean, { size, overlap });

  const chunks = [];
  const preamble = clean.slice(0, matches[0].index).trim();
  if (preamble) {
    for (const c of chunkText(preamble, { size, overlap })) {
      chunks.push(`[Preamble] ${c}`);
    }
  }

  let currentArticle = null;
  for (let i = 0; i < matches.length; i++) {
    const header = matches[i][1].replace(/\s+/g, ' ').trim();
    if (/^(?:ARTICLE|PART|SCHEDULE)\b/i.test(header)) {
      currentArticle = header;
    }
    const bodyStart = matches[i].index + matches[i][0].length;
    const bodyEnd = i + 1 < matches.length ? matches[i + 1].index : clean.length;
    const sectionBody = clean.slice(bodyStart, bodyEnd).trim();
    const breadcrumb =
      currentArticle && currentArticle !== header ? `${currentArticle} › ${header}` : header;
    const prefix = `[${breadcrumb}]`;
    const fullSection = sectionBody ? `${header}\n${sectionBody}` : header;
    const subBudget = Math.max(200, size - prefix.length - 2);
    for (const part of chunkText(fullSection, { size: subBudget, overlap })) {
      chunks.push(`${prefix} ${part}`);
    }
  }

  return chunks;
}

/**
 * `rag/app/resume.py`: Keeps candidate name/header attached to each structured resume section.
 */
export function chunkResumeProfile(text, { filename = '', size = 900, overlap = 140 } = {}) {
  const clean = String(text || '').replace(/\r/g, '');
  const matches = [...clean.matchAll(RESUME_SECTION_RE)];
  if (!matches.length) return chunkText(clean, { size, overlap });

  const headerBlock = clean.slice(0, matches[0].index).trim();
  const firstLine =
    headerBlock
      .split('\n')
      .map((l) => l.replace(/^[#*\s]+/, '').trim())
      .find((l) => l.length >= 2 && l.length <= 60 && !/@|http|\d{5,}/i.test(l)) ||
    String(filename || '')
      .replace(/\.[^.]+$/, '')
      .replace(/[_-]+/g, ' ')
      .trim() ||
    'Candidate';

  const chunks = [];
  if (headerBlock) {
    for (const c of chunkText(headerBlock, { size, overlap })) {
      chunks.push(`[Resume: ${firstLine} › Profile] ${c}`);
    }
  }

  for (let i = 0; i < matches.length; i++) {
    const sectionTitle = matches[i][1].replace(/\s+/g, ' ').trim();
    const start = matches[i].index + matches[i][0].length;
    const end = i + 1 < matches.length ? matches[i + 1].index : clean.length;
    const body = clean.slice(start, end).trim();
    if (!body) continue;
    const prefix = `[Resume: ${firstLine} › ${sectionTitle}]`;
    const subBudget = Math.max(200, size - prefix.length - 2);
    for (const part of chunkText(body, { size: subBudget, overlap })) {
      chunks.push(`${prefix} ${part}`);
    }
  }

  return chunks.length ? chunks : chunkText(clean, { size, overlap });
}

/**
 * `rag/app/paper.py`: Preserves academic paper sections (Abstract, Methodology, Results, etc.).
 */
export function chunkPaperProfile(text, { size = 900, overlap = 140 } = {}) {
  const clean = String(text || '').replace(/\r/g, '');
  const matches = [...clean.matchAll(PAPER_SECTION_RE)];
  if (!matches.length) return chunkText(clean, { size, overlap });

  const chunks = [];
  const frontMatter = clean.slice(0, matches[0].index).trim();
  if (frontMatter) {
    for (const c of chunkText(frontMatter, { size, overlap })) {
      chunks.push(`[Title & Authors] ${c}`);
    }
  }

  for (let i = 0; i < matches.length; i++) {
    const section = matches[i][1].replace(/\s+/g, ' ').trim();
    const start = matches[i].index + matches[i][0].length;
    const end = i + 1 < matches.length ? matches[i + 1].index : clean.length;
    const body = clean.slice(start, end).trim();
    if (!body) continue;
    const prefix = `[Paper › ${section}]`;
    const subBudget = Math.max(200, size - prefix.length - 2);
    for (const part of chunkText(body, { size: subBudget, overlap })) {
      chunks.push(`${prefix} ${part}`);
    }
  }

  return chunks.length ? chunks : chunkText(clean, { size, overlap });
}

/**
 * Synthesizes a RAPTOR-style top-level document overview chunk (`[Document Overview]`)
 * summarizing headings, key-value attributes, table schemas, and lead sentences.
 */
export function buildRaptorOverviewChunk({
  filename = 'document',
  profile = DOCUMENT_PROFILES.GENERAL,
  text = '',
  doclingDoc = null,
  tables = [],
  maxChars = 850,
} = {}) {
  const lines = [`[Document Overview: ${filename} (profile: ${profile})]`];
  const doc = doclingDoc || (text ? toDoclingDocument({ name: filename, text, tables }) : null);

  if (doc) {
    const headings = (doc.texts || [])
      .filter((t) => t.label === 'title' || t.label === 'section_header')
      .map((t) => t.text)
      .slice(0, 12);
    if (headings.length) {
      lines.push(`Sections: ${headings.join(' | ')}`);
    }
    const kvPairs = (doc.key_value_items || [])
      .slice(0, 8)
      .map((kv) => `${kv.key}: ${kv.value}`);
    if (kvPairs.length) {
      lines.push(`Key Attributes: ${kvPairs.join('; ')}`);
    }
  }

  if (Array.isArray(tables) && tables.length) {
    const tableSummaries = tables
      .slice(0, 5)
      .map(
        (t) =>
          `${t.name || 'Sheet'} (${(t.rows || []).length} rows; columns: ${(t.columns || []).slice(0, 8).join(', ')})`,
      );
    lines.push(`Tables: ${tableSummaries.join(' | ')}`);
  }

  const cleanText = String(text || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleanText) {
    const remaining = maxChars - lines.join('\n').length - 15;
    if (remaining > 80) {
      lines.push(`Summary Excerpt: ${cleanText.slice(0, remaining).trim()}`);
    }
  }

  return lines.join('\n').slice(0, maxChars);
}

/**
 * Chunks a document using RAGFlow's domain profile + Docling's `HybridChunker`
 * while preserving exact compatibility with Chanakya's `[Page N]` and `[Slide N]` labels.
 */
export function chunkWithProfile(
  doc,
  { size = 900, overlap = 140, includeOverview = true } = {},
) {
  const filename = doc.name || doc.originalname || 'document';
  const text = String(doc.text || '');
  const blocks = doc.blocks || [];
  const tables = doc.tables || [];
  const metadata = doc.metadata || {};
  const profile =
    doc.profile || detectDocumentProfile({ filename, text, blocks, tables, metadata });

  let chunks = [];
  if (profile === DOCUMENT_PROFILES.QA) {
    chunks = chunkQaProfile(text, { size, overlap });
  } else if (profile === DOCUMENT_PROFILES.LAWS) {
    chunks = chunkLawsProfile(text, { size, overlap });
  } else if (profile === DOCUMENT_PROFILES.RESUME) {
    chunks = chunkResumeProfile(text, { filename, size, overlap });
  } else if (profile === DOCUMENT_PROFILES.PAPER) {
    chunks = chunkPaperProfile(text, { size, overlap });
  } else if (profile === DOCUMENT_PROFILES.MANUAL) {
    const doclingDoc = toDoclingDocument({ name: filename, text, blocks, tables, metadata });
    const hybrid = new HybridChunker({ maxChars: size, overlap, maxTokens: Math.ceil(size / 3.5) });
    chunks = hybrid.chunk(doclingDoc).map((c) => hybrid.contextualize(c));
    if (!chunks.length) chunks = chunkText(text, { size, overlap });
  } else {
    chunks = chunkText(text, { size, overlap });
  }

  // Prepend/append RAPTOR overview node only for multi-chunk documents so single-chunk
  // documents stay concise and multi-section documents have a global summary chunk.
  if (includeOverview && chunks.length >= 3) {
    const doclingDoc = toDoclingDocument({ name: filename, text, blocks, tables, metadata });
    const overview = buildRaptorOverviewChunk({
      filename,
      profile,
      text,
      doclingDoc,
      tables,
      maxChars: size,
    });
    if (overview && !chunks.includes(overview)) {
      chunks.push(overview);
    }
  }

  return { profile, chunks };
}

/**
 * RAGFlow `FulltextQueryer` (`rag/nlp/query.py`) query expansion & term weighting:
 * - Extracts exact identifiers/codes (e.g. `P110`, `EMP-204`, `2024`) with highest weight (1.5x)
 * - Extracts quoted phrases (`"photovoltaic panels"`)
 * - Expands domain synonyms (`SYNONYM_MAP`) with secondary weight (0.6x)
 */
export function expandQueryTerms(question) {
  const raw = String(question || '').trim();
  const baseTokens = keywordTokens(raw);
  const quotedPhrases = [...raw.matchAll(/"([^"]{2,80})"/g)].map((m) => m[1].trim().toLowerCase());
  const identifiers = baseTokens.filter((t) => /\d/.test(t) || /^[a-z]{1,4}[-_]?\d+$/i.test(t));

  const weightedTerms = [];
  const seen = new Set();

  for (const token of baseTokens) {
    const isId = identifiers.includes(token);
    weightedTerms.push({
      term: token,
      weight: isId ? 1.5 : 1.0,
      source: isId ? 'identifier' : 'query',
    });
    seen.add(token);
  }

  const synonyms = [];
  for (const token of baseTokens) {
    const mapped = SYNONYM_MAP.get(token) || [];
    for (const syn of mapped) {
      if (!seen.has(syn) && synonyms.length < 6) {
        seen.add(syn);
        synonyms.push(syn);
        weightedTerms.push({ term: syn, weight: 0.6, source: 'synonym' });
      }
    }
  }

  const expandedTokens = [...baseTokens, ...synonyms];
  const expandedQuery = synonyms.length ? `${raw} ${synonyms.join(' ')}` : raw;

  return {
    original: raw,
    tokens: baseTokens,
    identifiers,
    quotedPhrases,
    synonyms,
    weightedTerms,
    expandedTokens,
    expandedQuery,
  };
}
