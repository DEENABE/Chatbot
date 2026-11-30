/**
 * @module services/userIdentityService
 * @description Keeps the assistant aware of the signed-in user's name (`displayName` / `username`)
 * and automatically updates their profile name whenever they state or request a name change directly
 * in chat (e.g., "my name is Karthik", "call me Priya", "update my name to Arun").
 */

import { db } from './db.js';
import { normalizeUserRole } from './authService.js';
import { memoryManager } from '../memory/runtime.js';

export const DEFAULT_ASSISTANT_NAME = 'Chanakya';

const FORBIDDEN_NAME_WORDS = new Set([
  'not', 'no', 'none', 'nothing', 'null', 'undefined', 'unknown', 'nobody',
  'back', 'later', 'now', 'soon', 'tomorrow', 'today', 'again', 'here', 'there',
  'sure', 'fine', 'good', 'okay', 'ok', 'busy', 'ready', 'happy', 'sad', 'tired',
  'looking', 'trying', 'asking', 'working', 'using', 'getting', 'having', 'going',
  'a', 'an', 'the', 'in', 'on', 'at', 'for', 'from', 'with', 'about', 'that', 'this',
  'what', 'who', 'where', 'when', 'why', 'how', 'is', 'am', 'are', 'was', 'be',
  'your', 'my', 'our', 'their', 'his', 'her', 'its', 'someone', 'anyone',
  'chanakya', 'chatgpt', 'openai', 'microsoft', 'assistant', 'model',
]);

function cleanCandidateName(raw) {
  let candidate = String(raw || '')
    .replace(/^[\s"'`“”‘’:,.-]+|[\s"'`“”‘’:,.;!?-]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  // Trim trailing polite/filler clauses like "from now on", "please", "thanks", "instead"
  candidate = candidate
    .replace(/\b(?:from now on|please|plz|thanks|thank you|instead|ok|okay)\b.*$/i, '')
    .replace(/[\s,.;!?-]+$/, '')
    .trim();
  if (!candidate || candidate.length < 2 || candidate.length > 60) return null;
  if (/[?!@#$%^&*()=+[\]{}<>/\\|0-9]/.test(candidate)) return null;
  const words = candidate.split(/\s+/);
  if (words.length > 4) return null;
  if (words.some((w) => FORBIDDEN_NAME_WORDS.has(w.toLowerCase()))) return null;
  // Must contain at least one letter (Latin or Unicode script such as Tamil)
  if (!/\p{L}/u.test(candidate)) return null;
  return candidate;
}

/**
 * Extract a directly stated or requested new name from a user chat message.
 * Returns `{ name, standalone }` or `null` if the message is not a name update.
 */
export function extractDirectNameUpdate(message) {
  const text = String(message || '').trim();
  if (!text || text.length > 240) return null;
  // Don't treat questions like "is my name Karthik?" or "what is my name?" as updates.
  if (/\?\s*$/.test(text)) return null;
  // Never treat statements about the AI's own name ("your name is Chanakya") or file/column renames as the user's name.
  if (/\b(?:your|ur|ai|assistant|bot|model)\s+(?:name|nmae)\b/i.test(text)) return null;
  if (/\b(?:column|col|file|doc(?:ument)?|pdf|word|excel|sheet|folder|tab|chat|title|project|variable|field)\b/i.test(text))
    return null;

  const CHANGE_VERB =
    '(?:update|udpate|updt|change|chnage|chagne|cahnge|chang|chng|set|rename|renmae|save|remember|edit|modify)';
  const NAME_NOUN = '(?:user\\s*name|display\\s*name|nick\\s*name|name|nmae|nam)';

  const patterns = [
    // Explicit profile update requests: "change my name to dd", "chnage my name mariya", "no change my name mariya",
    // "change name mariya", "rename me to deena", "update my username deena"
    new RegExp(
      `^(?:please\\s+)?${CHANGE_VERB}\\s+(?:(?:my\\s+(?:real\\s+|full\\s+|new\\s+)?)?${NAME_NOUN}|me)(?:\\s+(?:to|as|into|is|=|:))?\\s+(.+)$`,
      'i',
    ),
    // Noun-first phrasing: "my name change to mariya", "name change deena", "username update to karthik"
    new RegExp(
      `^(?:please\\s+)?(?:my\\s+(?:real\\s+|full\\s+|new\\s+)?)?${NAME_NOUN}\\s+${CHANGE_VERB}(?:\\s+(?:to|as|into|is|=|:))?\\s+(.+)$`,
      'i',
    ),
    // "my name is X" / "no my name dd" / "call me X" / "address me as X" / "en peru X"
    new RegExp(
      `^(?:my\\s+(?:real\\s+|full\\s+|new\\s+)?${NAME_NOUN}(?:\\s*(?:is|'s|=|:))?|call\\s+me|you\\s+can\\s+call\\s+me|address\\s+me\\s+as|en\\s+(?:peyar|peru)(?:\\s+is)?)\\s+(.+)$`,
      'i',
    ),
  ];

  // Strip leading greetings/corrections (even chained, e.g. "no actually change my name mariya")
  const withoutGreeting = text
    .replace(
      /^(?:(?:hi|hello|hey|actually|btw|by the way|no|nope|nah|wait|sorry|correction|fyi|ok|okay|please|pls|plz)[\s,!-]+)+/i,
      '',
    )
    .trim();
  // Split on sentence boundaries, commas, or conjunctions that begin a follow-up request
  const firstClause = withoutGreeting
    .split(
      /(?:[.!?;,\n]|\s+(?:and|now|can you|could you|please\s+(?:help|tell|show|summarize|explain))\b)/i,
    )[0]
    .trim();

  for (const re of patterns) {
    const match = firstClause.match(re);
    if (!match) continue;
    const name = cleanCandidateName(match[1]);
    if (!name) continue;
    const rest = withoutGreeting.slice(firstClause.length).replace(/^[\s,.!?;:-]+/, '').trim();
    const standalone =
      rest.length === 0 ||
      /^(?:from now on|please|thanks|thank you|remember (?:it|that|this))\.?$/i.test(rest);
    return { name, standalone };
  }
  return null;
}

/**
 * True when the user is directly asking for their own name / username.
 */
export function isNameQuestion(message) {
  const text = String(message || '')
    .trim()
    .replace(/[?!.]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text || text.length > 100) return false;
  return /^(?:(?:hey|hi|hello|can you tell me|tell me|say|do you know|do you remember|please tell me)\s+)?(?:what(?:'s|s|\s+is)?\s+my\s+(?:name|user\s*name|display\s*name)|who\s+am\s+i|my\s+(?:name|user\s*name)|tell\s+my\s+name|en\s+(?:peyar|peru)\s+enna)$/i.test(
    text,
  );
}

/**
 * True when the user is asking for the AI assistant's own name or identity
 * (e.g., "what is your name", "your name", "who are you", "what are you called").
 */
export function isAssistantNameQuestion(message) {
  const text = String(message || '')
    .trim()
    .replace(/[?!.]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text || text.length > 120) return false;
  return /^(?:(?:hey|hi|hello|ok|okay|so|now|can you tell me|tell me|may i know|do you know|please tell me)\s+)?(?:what(?:'s|s|\s+is)\s+(?:your|ur|the\s+ai(?:'s)?|the\s+assistant(?:'s)?|your\s+default|your\s+ai|your\s+model)\s+(?:default\s+)?(?:ai\s+|model\s+)?name|your\s+name|ur\s+name|who\s+are\s+you|what\s+are\s+you\s+called|how\s+(?:should|can|do)\s+i\s+call\s+you|what\s+(?:should|can)\s+i\s+call\s+you|do\s+you\s+have\s+a\s+name|tell\s+me\s+your\s+name|introduce\s+yourself|(?:un|ungal|ungada)\s+(?:peyar|peru)\s+enna)$/i.test(
    text,
  );
}

/**
 * True when the user is affirming, setting, or reminding the AI that its name is Chanakya
 * (e.g., "so today onwards your name chanakya remember", "your name is chanakya", "i can change your name chanakya").
 */
export function isAssistantNameConfirmation(message) {
  const text = String(message || '')
    .trim()
    .replace(/[?!.]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text || text.length > 160) return false;
  if (/\bmy\s+name\b/i.test(text)) return false;
  return (
    /\b(?:your|ur|ai|assistant|default)\s+name\b/i.test(text) &&
    /\bchanakya\b/i.test(text)
  );
}

/**
 * Scrub base-model pretraining hallucinations where a local weight file (Phi, Qwen, Llama, etc.)
 * claims to be "ChatGPT-004", "ChatGPT", "created by Microsoft / OpenAI / Alibaba", etc.
 */
export function sanitizeAssistantIdentity(text) {
  if (!text || typeof text !== 'string') return text;
  return text
    .replace(
      /\bMy name is\s+\*{0,2}(?:ChatGPT(?:-\d+|\s*\d+)?|GPT-\d+[a-z]*|Copilot|Phi(?:-\d+)?|Qwen(?:\d*(?:\.\d+)?)?|Llama(?:\s*\d+)?|Assistant)\*{0,2}(?:\s*,\s*(?:a|an)\s+[^.!?\n]+?\s+(?:created|developed|trained|built|made)\s+by\s+(?:Microsoft|OpenAI|Alibaba(?:\s+Cloud)?|Meta|Anthropic|Google))?/gi,
      'My name is **Chanakya**, your private on-device AI assistant',
    )
    .replace(
      /\bI(?:'m|\s+am)\s+\*{0,2}(?:ChatGPT(?:-\d+|\s*\d+)?|GPT-\d+[a-z]*|Copilot|Phi(?:-\d+)?|Qwen(?:\d*(?:\.\d+)?)?|Llama(?:\s*\d+)?)\*{0,2}(?:\s*,\s*(?:a|an)\s+[^.!?\n]+?\s+(?:created|developed|trained|built|made)\s+by\s+(?:Microsoft|OpenAI|Alibaba(?:\s+Cloud)?|Meta|Anthropic|Google))?/gi,
      'I am **Chanakya**, your private on-device AI assistant',
    )
    .replace(
      /\b(?:a|an)\s+(?:digital\s+assistant|AI\s+assistant|language\s+model|large\s+language\s+model)\s+(?:created|developed|trained|built|made)\s+by\s+(?:Microsoft|OpenAI|Alibaba(?:\s+Cloud)?|Meta)\b/gi,
      'your private on-device AI assistant **Chanakya**',
    );
}

/**
 * Read the user's conversational preferred name from long-term memory (`profile.name`), if set.
 */
function getMemoryPreferredName(userId) {
  try {
    const items = memoryManager.longTerm.getLongTermMemories(userId) || [];
    const match = items
      .filter((r) => r?.key === 'profile.name' && String(r.value || '').trim())
      .sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0))[0];
    return match ? String(match.value).trim() : null;
  } catch {
    return null;
  }
}

/**
 * Load the signed-in account's identity from SQLite, preferring any name learned in
 * conversation / long-term memory (`profile.name`) without altering the account profile.
 */
export function getAccountIdentity(userId) {
  if (!userId) return null;
  try {
    const row = db
      .prepare('SELECT id, username, displayName, email, department, role FROM users WHERE id = ?')
      .get(userId);
    if (!row) return null;
    const displayName = String(row.displayName || '').trim();
    const username = String(row.username || '').trim();
    const memoryName = getMemoryPreferredName(userId);
    return {
      id: row.id,
      username,
      displayName: displayName || username,
      memoryName,
      preferredName: memoryName || displayName || username,
      email: row.email || null,
      department: row.department || null,
      role: normalizeUserRole(row.role),
    };
  } catch {
    return null;
  }
}

/**
 * Save a name stated in chat into long-term memory (`profile.name`) ONLY.
 * The registered account `users.username` and `users.displayName` stay untouched
 * (users edit their account profile explicitly in Profile Settings).
 */
export async function applyDirectNameUpdate(userId, newName, scope = {}) {
  const clean = cleanCandidateName(newName);
  if (!clean) return null;
  const previous = getAccountIdentity(userId);
  memoryManager.longTerm.saveLongTermMemory(
    userId,
    {
      key: 'profile.name',
      value: clean,
      category: 'fact',
    },
    {
      explicit: true,
      origin: 'user',
      correction: true,
      ...(scope.conversationId ? { conversationId: scope.conversationId } : {}),
      ...(scope.messageId ? { messageId: scope.messageId } : {}),
      ...(scope.requestId ? { requestId: scope.requestId } : {}),
    },
  );
  return {
    user: null,
    memorySaved: true,
    previousName: previous?.preferredName || null,
    newName: clean,
  };
}

/**
 * Build a concise identity block for the system prompt so the AI ALWAYS knows who it is
 * talking to (using `displayName` and `username` from the signed-in account).
 */
export function buildUserIdentityPrompt(identity) {
  const assistantBlock =
    'ASSISTANT IDENTITY (MANDATORY — NEVER VIOLATE):\n' +
    '- Your name is **Chanakya** (default and permanent AI model/assistant name in this app).\n' +
    '- NEVER call yourself ChatGPT, ChatGPT-004, GPT-4, Copilot, Qwen, Phi, Llama, or say you were created by Microsoft, OpenAI, Alibaba, or Meta.\n' +
    '- If the user asks "what is your name?", "your name?", or "who are you?", ALWAYS reply that your name is **Chanakya**, their private on-device AI assistant.\n' +
    '- NEVER confuse "your name" (Chanakya, the AI assistant) with "my name" (the signed-in human user). NEVER call the human user "Chanakya".';
  if (!identity?.preferredName) return assistantBlock;
  const parts = [`- Human User's Name: ${identity.preferredName}`];
  if (identity.department) parts.push(`- Department: ${identity.department}`);
  return (
    assistantBlock +
    '\n\nSIGNED-IN HUMAN USER IDENTITY (authoritative account info — if the user asks "what is my name?" or "who am I?", reply with this exact Human User\'s Name and never expose their login username):\n' +
    parts.join('\n')
  );
}
