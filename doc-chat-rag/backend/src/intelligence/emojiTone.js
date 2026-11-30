/**
 * @module intelligence/emojiTone
 * @description ChatGPT-4-style emotion & tone awareness for chat replies.
 *
 * Detects the emotional tone of the user's message (warm greeting, excitement,
 * gratitude, stress/sadness, frustration, playful humor, formal/no-emoji, or
 * everyday helpful Q&A) and produces concise system-prompt guidance so the
 * assistant responds warmly with natural, tasteful emojis.
 */

const NO_EMOJI_RE =
  /\b(?:no emojis?|without emojis?|don'?t use emojis?|avoid emojis?|strictly formal|legal notice|affidavit|resignation letter|formal resignation)\b/i;

const GREETING_RE =
  /^(?:hi+|hello+|hey+|heya|hiya|howdy|yo|good\s*(?:morning|afternoon|evening|night)|gm|gn|vanakkam|namaste|how\s+are\s+you|how'?s\s+it\s+going|what'?s\s+up|sup)\b/i;

const GRATITUDE_RE =
  /\b(?:thank\s*you|thanks|thx|ty|tysm|appreciate\s+it|much\s+appreciated|nandri|dhanyavaad|grateful|you'?re\s+the\s+best)\b/i;

const CELEBRATION_RE =
  /\b(?:awesome|amazing|fantastic|wonderful|brilliant|excellent|superb|yay+|woohoo|hurray|congrats|congratulations|excited|so\s+happy|i'?m\s+happy|feeling\s+(?:great|good|happy|amazing)|got\s+the\s+job|passed\s+(?:the|my)|won\s+the|it\s+worked|working\s+well|works\s+great|love\s+(?:it|this)|nailed\s+it|proud)\b/i;

const SAD_STRESSED_RE =
  /\b(?:sad|depressed|lonely|heartbroken|crying|tears|stressed|stressful|overwhelmed|anxious|anxiety|worried|scared|nervous|exhausted|burned\s*out|burnout|tired\s+of|bad\s+day|rough\s+day|feeling\s+(?:down|low|bad|awful|terrible|sad|upset|lost|hopeless)|struggling|hard\s+time|kashtam|tension|miss\s+(?:him|her|them|my))\b/i;

const FRUSTRATED_RE =
  /\b(?:frustrat(?:ed|ing)|annoy(?:ed|ing)|so\s+stuck|still\s+(?:failing|broken|not\s+working|getting\s+error)|nothing\s+works|gives?\s+me\s+an?\s+error|ugh+|argh+|hate\s+this\s+bug|keeps?\s+crashing|confused|puriyala)\b/i;

const HUMOR_RE =
  /\b(?:haha+|hehe+|lol|lmao|rofl|joke|tell\s+me\s+a\s+joke|funny|meme|roast\s+me|riddle)\b|[😂🤣😆😜]/i;

const HAS_EMOJI_RE = /\p{Extended_Pictographic}/u;

/**
 * Detect the conversational mood of a user message.
 * @returns {'formal'|'greeting'|'gratitude'|'celebration'|'sad'|'frustrated'|'humor'|'neutral'}
 */
export function detectUserMood(message) {
  const text = String(message || '').trim();
  if (!text) return 'neutral';
  if (NO_EMOJI_RE.test(text)) return 'formal';
  if (SAD_STRESSED_RE.test(text)) return 'sad';
  if (FRUSTRATED_RE.test(text)) return 'frustrated';
  if (CELEBRATION_RE.test(text)) return 'celebration';
  if (GRATITUDE_RE.test(text)) return 'gratitude';
  if (HUMOR_RE.test(text)) return 'humor';
  if (GREETING_RE.test(text) && text.length <= 80) return 'greeting';
  return 'neutral';
}

const MOOD_GUIDANCE = {
  formal:
    'TONE: Keep this reply strictly formal and professional with NO emojis.',
  greeting:
    'TONE & EMOJI: The user is greeting you warmly. Reply as Chanakya in a friendly, cheerful, inviting way and include a warm smile or wave emoji (like 😊 or 👋).',
  gratitude:
    'TONE & EMOJI: The user is thanking you. Respond warmly and politely with a friendly smile or appreciation emoji (like 😊 or 🙏).',
  celebration:
    'TONE & EMOJI: The user is sharing happiness, excitement, or positive feedback! Match their upbeat energy warmly with 1–2 joyful emojis (like 😄, 🎉, 🙌, or ✨).',
  sad:
    'TONE & EMOJI: The user sounds stressed, tired, sad, or overwhelmed. Respond with genuine empathy, care, and gentle encouragement, and include 1–2 warm supportive emojis (like 💙, 🤗, 🌱, or 💪).',
  frustrated:
    'TONE & EMOJI: The user is stuck or frustrated. Be calm, reassuring, and immediately helpful, with 1–2 supportive emojis (like 🤝, 💡, or 💪) without sounding overly peppy.',
  humor:
    'TONE & EMOJI: Keep the reply witty, playful, and fun with 1–2 expressive emojis (like 😄, 😂, or 😉).',
  neutral:
    'TONE & EMOJI: Respond in a warm, clear, approachable conversational style. Use 1–3 tasteful, context-matching emojis naturally (such as 😊 for friendly lines, 💡 for insights/tips, ✅ for takeaways, 📌 for highlights, or 🚀 for next steps) so answers feel lively and easy to read. Never put emojis inside code blocks, JSON, formulas, or raw spreadsheet cells, and never overdo them.',
};

const FALLBACK_EMOJI = {
  greeting: '😊',
  gratitude: '😊',
  celebration: '🎉',
  sad: '💙',
  frustrated: '🤝',
  humor: '😄',
};

/**
 * Build concise tone & emoji prompt guidance tailored to the user's mood.
 */
export function buildEmojiToneGuidance(message, { agentProfile = 'default' } = {}) {
  const mood = detectUserMood(message);
  if (mood === 'formal') return { mood, guidance: MOOD_GUIDANCE.formal };
  if (agentProfile === 'coder' && mood === 'neutral') {
    return {
      mood,
      guidance:
        'TONE & EMOJI: Be helpful, clear, and friendly. You may use 1–2 subtle emojis in conversational prose (like 😊, 💡, or ✅), but NEVER place emojis inside code blocks or code comments.',
    };
  }
  return { mood, guidance: MOOD_GUIDANCE[mood] || MOOD_GUIDANCE.neutral };
}

/**
 * Lightweight safety net for small local models: if the user sent an emotional /
 * greeting / celebratory / thankful message and the model produced a clean short-to-medium
 * prose answer with zero emojis, return a single fitting trailing emoji (e.g. " 😊")
 * to append cleanly; otherwise returns "".
 */
export function missingMoodEmojiSuffix(mood, answer) {
  const emoji = FALLBACK_EMOJI[mood];
  if (!emoji) return '';
  const text = String(answer || '').trim();
  if (!text || text.length > 1800) return '';
  if (HAS_EMOJI_RE.test(text)) return '';
  // Never append onto fenced code blocks, tables, or error messages
  if (/```$/.test(text) || /\|$/.test(text) || /^error:/i.test(text)) return '';
  return ` ${emoji}`;
}
