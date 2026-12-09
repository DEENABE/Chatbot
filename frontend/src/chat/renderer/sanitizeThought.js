const CLOSED_THOUGHT_RE = /<(think|thinking|thought)\b[^>]*>[\s\S]*?<\/\1>/gi;
const OPEN_THOUGHT_RE = /<(think|thinking|thought)\b[^>]*>[\s\S]*$/i;

/**
 * Strips private chain-of-thought tags (<think>, <thinking>, <thought>),
 * including partial unclosed blocks during live streaming, so private reasoning
 * is never exposed in the chat transcript.
 */
export function sanitizeThought(raw = '') {
  const input = String(raw || '');
  if (!input) {
    return { text: '', hadThought: false, isThinkingInProgress: false };
  }

  let hadThought = false;
  let cleaned = input.replace(CLOSED_THOUGHT_RE, () => {
    hadThought = true;
    return '';
  });

  let isThinkingInProgress = false;
  if (OPEN_THOUGHT_RE.test(cleaned)) {
    hadThought = true;
    isThinkingInProgress = true;
    cleaned = cleaned.replace(OPEN_THOUGHT_RE, '');
  }

  // Collapse excess leading/surrounding blank lines left by stripped blocks.
  cleaned = cleaned.replace(/^\s*\n{2,}/, '').replace(/\n{3,}/g, '\n\n');

  return {
    text: cleaned,
    hadThought,
    isThinkingInProgress,
  };
}
