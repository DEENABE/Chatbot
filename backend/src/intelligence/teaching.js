/**
 * Teaching engine: turns a TEACHING_QUERY into a lesson plan (subject, level, mode) and prompt guidance.
 *
 * The learning context lives in the conversation itself: the level is re-derived each turn from what the
 * person said earlier in this chat ("I'm a beginner", "too complex", "go deeper"), so no extra storage is needed
 * and nothing leaks across conversations. A delivered answer is never taken as proof of understanding: every
 * lesson ends by checking understanding, and the next explanation adapts to the reply.
 */

export const LEVELS = Object.freeze(['beginner', 'intermediate', 'advanced']);
export const TEACHING_MODES = Object.freeze([
  'lesson',
  'step_by_step',
  'examples',
  'code_explanation',
  'exercises',
  'quiz',
  'recap',
]);

// Each pattern also matches the plural ("fractions", "decorators") through the trailing `s?`.
const SUBJECTS = [
  ['programming', /\b(?:python|java(?:script)?|typescript|c\+\+|c#|golang|rust|kotlin|swift|php|ruby|sql|html|css|react|node|express|function|variable|loop|class|object|decorator|closure|recursion|async|promise|api|git|programming|coding|code)s?\b/i],
  ['mathematics', /\b(?:math|maths|algebra|calculus|geometry|trigonometry|probability|statistics|equation|integral|derivative|matrix|matrices|theorem|fraction|percentage|logarithm)s?\b/i],
  ['networking', /\b(?:network|networking|tcp|udp|ip address|subnet|subnetting|dns|dhcp|router|switch|vlan|osi|http|https|tls|ssl|firewall|ethernet|wi-?fi|latency|bandwidth)s?\b/i],
  ['hardware', /\b(?:cpu|gpu|ram|motherboard|ssd|hdd|bios|uefi|psu|chipset|cache|transistor|circuit|hardware|processor)s?\b/i],
  ['windows administration', /\b(?:windows|powershell|registry|group policy|active directory|cmd|task scheduler|event viewer|ntfs|services\.msc|windows server)s?\b/i],
  ['ai and machine learning', /\b(?:machine learning|deep learning|neural|transformer|llm|embedding|gradient|backprop|overfitting|regression|classification|clustering|rag|fine-?tun\w*|ai)s?\b/i],
  ['computer science', /\b(?:algorithm|data structure|big o|complexity|linked list|tree|graph|hash|sorting|operating system|compiler|database|normalization)s?\b/i],
];

const BEGINNER =
  /\b(?:beginners?|newbies?|new to|from scratch|basics?|basic level|simple (?:terms|words|way)|simply|eli5|like i'?m (?:5|five|a kid|a child)|layman|easy (?:way|words)|no background)\b/i;
const INTERMEDIATE = /\b(?:intermediate|some experience|already know the basics)\b/i;
const ADVANCED =
  /\b(?:advanced|in[- ]depth|deep dive|internals|under the hood|expert|rigorous|formal(?:ly)?|production[- ]grade|in detail)\b/i;
// Reactions to the previous explanation.
const CONFUSED =
  /\b(?:(?:i\s+)?(?:don'?t|do not|didn'?t|did not|still don'?t)\s+(?:understand|get it|follow)|confus(?:ed|ing)|too (?:complex|complicated|hard|difficult|technical)|simpler|lost me|puriyala|samajh nahi)\b/i;
const TOO_EASY =
  /\b(?:too (?:easy|basic|simple)|i already know|go deeper|more (?:depth|detail|advanced)|harder|next level)\b/i;

const MODE_RULES = [
  ['quiz', /\b(?:quiz|test me|mcqs?|multiple[- ]choice|check my (?:knowledge|understanding)|ask me questions)\b/i],
  ['exercises', /\b(?:exercises?|practice (?:problems?|questions?)|homework|assignment|give me (?:a )?problems?|drills?)\b/i],
  ['recap', /\b(?:recap|revise|revision|summari[sz]e what (?:we|you) (?:covered|discussed|learned)|what did we (?:learn|cover))\b/i],
  ['code_explanation', /```|\bexplain (?:this|the following|my) (?:code|snippet|function|program|script)\b/i],
  ['step_by_step', /\b(?:step[- ]by[- ]step|walk me through|steps to|how do i|how to)\b/i],
  ['examples', /\b(?:examples?|real[- ]world|practical|use cases?|analogy)\b/i],
];

export const TEACHING_REQUEST =
  /\b(?:teach(?: me)?|tutor|lesson|learn(?:ing)?|i want to (?:learn|understand)|help me understand|explain|eli5|quiz me|test me|exercises?|practice (?:problems?|questions?)|recap|revise|revision|walk me through|tutorial|course|study)\b/i;

const userTurns = (history) =>
  (Array.isArray(history) ? history : [])
    .filter((item) => item?.role === 'user' && typeof item.content === 'string')
    .map((item) => item.content);

/** Level for this turn: an explicit cue in the message wins, else the latest cue earlier in the chat, adapted. */
export function estimateLevel(message, history = []) {
  const text = String(message || '');
  const explicit = (value) =>
    BEGINNER.test(value)
      ? 'beginner'
      : ADVANCED.test(value)
        ? 'advanced'
        : INTERMEDIATE.test(value)
          ? 'intermediate'
          : null;
  const now = explicit(text);
  if (now) return { level: now, source: 'explicit' };
  let previous = null;
  for (const turn of userTurns(history).reverse()) {
    previous = explicit(turn);
    if (previous) break;
  }
  const base = previous || 'intermediate';
  const index = LEVELS.indexOf(base);
  if (CONFUSED.test(text)) return { level: LEVELS[Math.max(0, index - 1)], source: 'adapted-down' };
  if (TOO_EASY.test(text))
    return { level: LEVELS[Math.min(LEVELS.length - 1, index + 1)], source: 'adapted-up' };
  return { level: base, source: previous ? 'conversation' : 'default' };
}

export function detectSubject(message, history = []) {
  const recent = [String(message || ''), ...userTurns(history).slice(-3).reverse()];
  for (const text of recent)
    for (const [subject, pattern] of SUBJECTS) if (pattern.test(text)) return subject;
  return 'general knowledge';
}

export function detectTeachingMode(message) {
  const text = String(message || '');
  return MODE_RULES.find(([, pattern]) => pattern.test(text))?.[0] || 'lesson';
}

export function teachingPlan({ message, history = [] }) {
  const { level, source } = estimateLevel(message, history);
  const mode = detectTeachingMode(message);
  return {
    subject: detectSubject(message, history),
    level,
    levelSource: source,
    mode,
    // A confused reaction re-explains the same idea differently instead of moving on.
    reExplain: source === 'adapted-down',
  };
}

const LEVEL_GUIDANCE = {
  beginner:
    'Assume no prior knowledge. Use plain words, define every technical term the first time, use one everyday analogy, and keep each step small.',
  intermediate:
    'Assume the basics are known. Be precise, connect the idea to related concepts, and show one realistic example.',
  advanced:
    'Assume solid background. Be rigorous and concise, cover internals, edge cases, trade-offs and performance, and skip introductory material.',
};

const MODE_GUIDANCE = {
  lesson:
    'Structure: 1) the core idea in one or two sentences, 2) the explanation, 3) a concrete example, 4) common mistakes, 5) a one-line summary.',
  step_by_step:
    'Teach as numbered steps. Each step: what to do, why, and what the person should see. Do not skip steps.',
  examples:
    'Lead with practical and real-world examples, from simple to realistic, and explain what each one shows.',
  code_explanation:
    'Explain the code block by block: what each part does, why it is written that way, and one possible improvement. Quote only the lines you discuss.',
  exercises:
    'Give 3 exercises of increasing difficulty with clear expected output. Give a hint for each but do NOT give the solutions yet; offer to check the answers.',
  quiz: 'Write a 5-question quiz (mix multiple choice and short answer) numbered 1-5. Do NOT reveal the answers; ask the person to reply with theirs and say you will grade them.',
  recap:
    'Recap what this conversation has covered so far as a short revision sheet: key points, one example each, and the most common mistakes.',
};

export function teachingGuidance(plan) {
  if (!plan) return '';
  const parts = [
    `TEACHING MODE: You are teaching ${plan.subject} at ${plan.level} level.`,
    LEVEL_GUIDANCE[plan.level],
    MODE_GUIDANCE[plan.mode] || MODE_GUIDANCE.lesson,
  ];
  if (plan.reExplain)
    parts.push(
      'The person did not understand the previous explanation: explain the same idea again in a different, simpler way (new analogy, smaller steps) instead of repeating it.',
    );
  if (!['quiz', 'exercises', 'recap'].includes(plan.mode))
    parts.push(
      'Do not assume the explanation was understood. End with one short question that checks understanding, and offer a small exercise or the next topic.',
    );
  return parts.join(' ');
}
