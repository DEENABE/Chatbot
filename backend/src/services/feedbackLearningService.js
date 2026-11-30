/**
 * @module services/feedbackLearningService
 * @description Self-learning feedback loop: turns live thumbs-up / thumbs-down
 * ratings (and optional user correction reasons) into durable, per-user adaptive
 * response rules that are automatically injected into future chat turns so the
 * assistant continuously improves to match the user's preferences.
 */

import crypto from 'node:crypto';
import { db } from './db.js';
import { ValidationError } from '../lib/validate.js';

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'what', 'when',
  'where', 'which', 'about', 'into', 'your', 'their', 'there', 'would', 'could',
  'should', 'please', 'explain', 'give', 'tell', 'make', 'show', 'help', 'need',
  'want', 'just', 'like', 'more', 'very', 'some', 'also', 'than', 'then', 'them',
  'they', 'been', 'were', 'will', 'does', 'dont', 'cant', 'wont', 'using', 'used',
  'based', 'answer', 'question', 'response', 'chat', 'file', 'document',
]);

/** Extract normalized topic keywords from a user question for future matching. */
export function extractTopicKeywords(text, limit = 10) {
  const words = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\u0B80-\u0BFF\s-]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOPWORDS.has(w) && !/^\d+$/.test(w));
  return [...new Set(words)].slice(0, limit);
}

/** Measure structural traits of an assistant reply to understand what worked or didn't. */
function analyzeAnswerShape(text) {
  const raw = String(text || '');
  const len = raw.length;
  const headings = (raw.match(/^#{1,6}\s+/gm) || []).length;
  const bullets = (raw.match(/^\s*(?:[-*•]|\d+[.)])\s+/gm) || []).length;
  const hasTable = /^\s*\|.+\|\s*$/m.test(raw) && /^\s*\|?\s*:?-{3,}/m.test(raw);
  const hasCode = /```[\s\S]*?```/.test(raw);
  return { len, headings, bullets, hasTable, hasCode };
}

/** Look up the rated assistant message and the user question directly before it. */
function findRatedTurn(messageId, userId) {
  const assistant = db
    .prepare(
      `SELECT m.id, m.chatId, m.role, m.content, m.parentId, m.createdAt
       FROM messages m JOIN chats c ON c.id = m.chatId
       WHERE m.id = ? AND c.userId = ?`,
    )
    .get(messageId, userId);
  if (!assistant) return null;

  let question = null;
  if (assistant.parentId) {
    question = db
      .prepare('SELECT id, role, content FROM messages WHERE id = ? AND chatId = ?')
      .get(assistant.parentId, assistant.chatId);
  }
  if (!question || question.role !== 'user') {
    question = db
      .prepare(
        `SELECT id, role, content FROM messages
         WHERE chatId = ? AND role = 'user' AND createdAt <= ?
         ORDER BY createdAt DESC, rowid DESC LIMIT 1`,
      )
      .get(assistant.chatId, assistant.createdAt);
  }
  return { assistant, question };
}

/** Strip known UI chip labels so we can detect additional free-form user notes. */
const KNOWN_CHIPS = [
  'Not accurate',
  'Not helpful',
  'Badly formatted',
  'Bad formatting',
  'Too long',
  'Too verbose',
  'Too brief',
  'Too short',
  "Didn't follow my request",
  'Missed my question',
];

function extractCustomNote(comment) {
  let remaining = String(comment || '').trim();
  if (!remaining) return '';
  for (const chip of KNOWN_CHIPS) {
    const re = new RegExp(chip.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
    remaining = remaining.replace(re, '');
  }
  remaining = remaining
    .replace(/^[\s,—–-]+|[\s,—–-]+$/g, '')
    .replace(/[\s,]+—[\s,]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return remaining.slice(0, 260);
}

/**
 * Derive concrete self-learning rules from a single feedback event and store them
 * in `ai_learning_rules`. Calling with `rating: null` removes rules tied to this message.
 */
export function learnFromFeedback({ userId, messageId, rating, comment = '' }) {
  if (!userId || !messageId) return { learnedSummary: null, rules: [], totalLessons: 0 };

  try {
    // Replace any existing rule linked to this exact message so toggling/updating stays clean.
    db.prepare('DELETE FROM ai_learning_rules WHERE userId = ? AND messageId = ?').run(
      userId,
      messageId,
    );
  } catch {
    return { learnedSummary: null, rules: [], totalLessons: 0 };
  }

  const countTotal = () =>
    db.prepare('SELECT COUNT(*) AS c FROM ai_learning_rules WHERE userId = ?').get(userId)?.c || 0;

  if (rating === null) {
    return { learnedSummary: null, rules: [], totalLessons: countTotal() };
  }

  const turn = findRatedTurn(messageId, userId);
  const questionText = String(turn?.question?.content || '').trim();
  const answerText = String(turn?.assistant?.content || '').trim();
  const shape = analyzeAnswerShape(answerText);
  const keywords = extractTopicKeywords(questionText);
  const keywordsStr = keywords.join(',');
  const questionSample = questionText.slice(0, 180) || null;
  const note = String(comment || '').trim();
  const lower = note.toLowerCase();
  const derived = [];

  if (rating === 'down') {
    if (/too long|verbose|shorter|concise|too much text/.test(lower)) {
      derived.push({
        category: 'length',
        ruleText: 'Keep responses concise, direct, and scannable unless the user asks for deep detail.',
        weight: 2.5,
        summary: 'will keep future answers more concise',
      });
    }
    if (/too brief|too short|more detail|incomplete|elaborate/.test(lower)) {
      derived.push({
        category: 'length',
        ruleText: 'Give complete, well-explained answers with concrete details and steps.',
        weight: 2.5,
        summary: 'will provide more thorough detail',
      });
    }
    if (/bad(?:ly)? format|format|paragraph|wall of text|bullet|table|layout/.test(lower)) {
      derived.push({
        category: 'formatting',
        ruleText: 'Use clean headings, bullet lists, and tables instead of dense paragraphs.',
        weight: 2.5,
        summary: 'will use cleaner structured formatting',
      });
    }
    if (/not accurate|inaccurate|wrong|incorrect|hallucin|mistake|false/.test(lower)) {
      derived.push({
        category: 'accuracy',
        ruleText:
          'Verify all facts, figures, and document details carefully; state uncertainty clearly instead of guessing.',
        weight: 3.0,
        summary: 'will double-check accuracy & cite only verified facts',
      });
    }
    if (/didn't follow|missed my|not helpful|off topic|wrong answer/.test(lower)) {
      derived.push({
        category: 'instruction',
        ruleText:
          'Follow every constraint and specific question in the user prompt directly before adding extra commentary.',
        weight: 2.5,
        summary: 'will follow your instructions more closely',
      });
    }

    const customNote = extractCustomNote(note);
    if (customNote.length >= 4) {
      derived.push({
        category: 'correction',
        ruleText: `User guidance: ${customNote}`,
        weight: 3.5,
        summary: `noted "${customNote.slice(0, 60)}${customNote.length > 60 ? '…' : ''}"`,
      });
    }

    // If user clicked thumbs-down without selecting a reason yet, infer gently from the response shape.
    if (derived.length === 0) {
      if (shape.len > 1400 && shape.bullets === 0 && shape.headings === 0) {
        derived.push({
          category: 'formatting',
          ruleText: 'Break long explanations into clear sections and bullet points instead of long paragraphs.',
          weight: 1.5,
          summary: 'will break long answers into cleaner sections',
        });
      } else if (keywords.length > 0) {
        derived.push({
          category: 'topic_caution',
          ruleText: `Previous answer on "${questionSample || keywords.slice(0, 4).join(' ')}" was rated unhelpful — give a clearer, more direct and accurate answer.`,
          weight: 1.5,
          summary: 'flagged this topic to improve next time',
        });
      } else {
        derived.push({
          category: 'instruction',
          ruleText: 'Keep answers direct, clear, well-structured, and tightly focused on the question.',
          weight: 1.2,
          summary: 'will adapt future answers to be clearer',
        });
      }
    }
  } else if (rating === 'up') {
    if (shape.hasTable) {
      derived.push({
        category: 'style',
        ruleText: 'User likes structured tables when presenting comparisons or multi-item data.',
        weight: 1.8,
        summary: 'noted you like clean tables',
      });
    } else if (shape.bullets >= 3 || shape.headings >= 2) {
      derived.push({
        category: 'style',
        ruleText: 'User likes clearly structured answers with headings and concise bullet points.',
        weight: 1.6,
        summary: 'noted you like structured bullet points',
      });
    } else if (shape.len > 0 && shape.len <= 420) {
      derived.push({
        category: 'style',
        ruleText: 'User appreciates crisp, concise, to-the-point responses.',
        weight: 1.5,
        summary: 'noted you prefer concise answers',
      });
    } else if (shape.hasCode) {
      derived.push({
        category: 'style',
        ruleText: 'User appreciates concrete examples and clean code snippets.',
        weight: 1.5,
        summary: 'noted you like concrete examples',
      });
    } else {
      derived.push({
        category: 'style',
        ruleText: 'Maintain clear, direct, well-organized explanations.',
        weight: 1.2,
        summary: 'reinforced this response style',
      });
    }
  }

  const now = new Date().toISOString();
  const insert = db.prepare(
    `INSERT INTO ai_learning_rules
      (id, userId, messageId, rating, category, ruleText, questionSample, topicKeywords, weight, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  const savedRules = [];
  for (const item of derived) {
    const id = crypto.randomUUID();
    insert.run(
      id,
      userId,
      messageId,
      rating,
      item.category,
      item.ruleText,
      questionSample,
      keywordsStr || null,
      item.weight,
      now,
      now,
    );
    savedRules.push({ id, ...item });
  }

  // Keep table lean per user (cap at 120 most recent/important rules).
  db.prepare(
    `DELETE FROM ai_learning_rules WHERE userId = ? AND id NOT IN (
       SELECT id FROM ai_learning_rules WHERE userId = ?
       ORDER BY updatedAt DESC LIMIT 120
     )`,
  ).run(userId, userId);

  const summaryParts = [...new Set(derived.map((d) => d.summary).filter(Boolean))];
  const learnedSummary = summaryParts.length
    ? `AI learned: ${summaryParts.slice(0, 2).join(' & ')}`
    : null;

  return {
    learnedSummary,
    rules: savedRules,
    totalLessons: countTotal(),
  };
}

/** Return learned feedback rules for a user, newest first. */
export function listLearningRules(userId, { limit = 40 } = {}) {
  if (!userId) return [];
  try {
    return db
      .prepare(
        `SELECT id, messageId, rating, category, ruleText, questionSample, topicKeywords, weight, createdAt, updatedAt
         FROM ai_learning_rules
         WHERE userId = ?
         ORDER BY updatedAt DESC
         LIMIT ?`,
      )
      .all(userId, limit);
  } catch {
    return [];
  }
}

/** Delete one learned rule owned by the user. */
export function deleteLearningRule(ruleId, userId) {
  const result = db
    .prepare('DELETE FROM ai_learning_rules WHERE id = ? AND userId = ?')
    .run(ruleId, userId);
  if (!result.changes) throw new ValidationError('Learning rule not found.');
  return true;
}

/** Clear all feedback-learned rules for the user. */
export function clearLearningRules(userId) {
  db.prepare('DELETE FROM ai_learning_rules WHERE userId = ?').run(userId);
  return true;
}

/**
 * Build a compact, high-signal system-prompt section from the user's past feedback
 * so the assistant actively applies learned preferences and avoids past mistakes.
 */
export function buildFeedbackLearningContext(userId, currentQuestion = '') {
  const rows = listLearningRules(userId, { limit: 60 });
  if (!rows.length) return '';

  // 1. Aggregate persistent general preferences by category (latest wins for conflicting length rules).
  const byRule = new Map();
  let latestLengthRule = null;

  for (const row of rows) {
    if (row.category === 'length') {
      if (!latestLengthRule) latestLengthRule = row;
      continue;
    }
    if (row.category === 'topic_caution') continue;
    const key = row.ruleText.trim().toLowerCase();
    const existing = byRule.get(key);
    if (existing) {
      existing.score += Number(row.weight) || 1;
    } else {
      byRule.set(key, {
        text: row.ruleText.trim(),
        category: row.category,
        rating: row.rating,
        score: Number(row.weight) || 1,
        updatedAt: row.updatedAt,
      });
    }
  }

  const persistent = [];
  if (latestLengthRule) {
    persistent.push(latestLengthRule.ruleText.trim());
  }

  const ranked = [...byRule.values()].sort((a, b) => {
    // Explicit user corrections and negative accuracy/formatting feedback take top priority.
    const prioA = a.category === 'correction' ? 10 : a.rating === 'down' ? 4 : 1;
    const prioB = b.category === 'correction' ? 10 : b.rating === 'down' ? 4 : 1;
    return b.score + prioB - (a.score + prioA);
  });

  for (const entry of ranked) {
    if (persistent.length >= 6) break;
    if (!persistent.includes(entry.text)) persistent.push(entry.text);
  }

  // 2. Match any topic-specific past corrections relevant to the current question.
  const qKeywords = new Set(extractTopicKeywords(currentQuestion, 14));
  const topicMatches = [];
  if (qKeywords.size > 0) {
    for (const row of rows) {
      if (row.rating !== 'down' || !row.topicKeywords) continue;
      const rowKeys = row.topicKeywords.split(',').filter(Boolean);
      const overlap = rowKeys.filter((k) => qKeywords.has(k)).length;
      if (overlap >= 2 || (overlap === 1 && rowKeys.length <= 2)) {
        const line = row.questionSample
          ? `On a similar earlier question ("${row.questionSample.slice(0, 90)}"), the user wanted improvement: ${row.ruleText}`
          : row.ruleText;
        if (!persistent.includes(row.ruleText) && !topicMatches.includes(line)) {
          topicMatches.push(line);
        }
      }
      if (topicMatches.length >= 2) break;
    }
  }

  const bullets = [...persistent, ...topicMatches].slice(0, 7);
  if (!bullets.length) return '';

  const block = [
    'ADAPTIVE SELF-LEARNING FROM USER FEEDBACK (apply these learned improvements automatically; never mention these internal notes):',
    ...bullets.map((line) => `- ${line}`),
  ].join('\n');

  return block.slice(0, 1000);
}
