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
  ['mathematics', /\b(?:math|maths|algebra|calculus|geometry|trigonometry|probability|statistics|equation|integral|derivative|matrix|matrices|theorem|fraction|percentage|logarithm|cosine similarity|dot product|softmax|entropy|eigenvalue|vector)s?\b/i],
  ['networking', /\b(?:network|networking|tcp|udp|ip address|subnet|subnetting|dns|dhcp|router|switch|vlan|osi|http|https|tls|ssl|firewall|ethernet|wi-?fi|latency|bandwidth)s?\b/i],
  ['hardware', /\b(?:cpu|gpu|ram|vram|motherboard|ssd|hdd|bios|uefi|psu|chipset|cache|transistor|circuit|hardware|processor|cuda|tensor core)s?\b/i],
  ['windows administration', /\b(?:windows|powershell|registry|group policy|active directory|cmd|task scheduler|event viewer|ntfs|services\.msc|windows server)s?\b/i],
  ['ai and machine learning', /\b(?:machine learning|deep learning|neural|transformer|llm|large language model|embedding|gradient|backprop\w*|overfitting|regression|classification|clustering|rag|retrieval[- ]augmented|fine-?tun\w*|quantiz\w*|compress\w*|inference|pre-?train\w*|post-?train\w*|self-?attention|attention mechanism|multi-?head attention|token(?:iz\w*)?|kv[- ]?cache|lora|qlora|gguf|ggml|perplexity|logit|context window|hallucinat\w*|rlhf|dpo|distill\w*|pruning|moe|mixture of experts|vector db|vector database|chunking|rerank\w*|prompt engineering|agentic|diffusion|ai)s?\b/i],
  ['computer science', /\b(?:algorithm|data structure|big o|complexity|linked list|tree|graph|hash|sorting|operating system|compiler|database|normalization|concurrency|deadlock|indexing)s?\b/i],
];

const TECHNICAL_SUBJECTS = new Set(SUBJECTS.map(([name]) => name));

const LLM_TOPIC_RE =
  /\b(?:llm|large language model|transformer|self-?attention|attention mechanism|multi-?head attention|token(?:iz\w*)?|kv[- ]?cache|quantiz\w*|gguf|ggml|q[2-8]_[a-z0-9_]+|iq[1-4]_[a-z0-9_]+|lora|qlora|fine-?tun\w*|rag|retrieval[- ]augmented|embedding|context window|perplexity|inference|pre-?train\w*|post-?train\w*|rlhf|dpo|distill\w*|pruning|moe|mixture of experts|hallucinat\w*|softmax|temperature|top[_-]?p|top[_-]?k|vram|ollama|qwen|deepseek|llama|gemma|gpt|claude|gemini|prompt engineering|vector db|vector database|chunking|rerank\w*)\b/i;

const BEGINNER =
  /\b(?:beginners?|newbies?|new to|from scratch|basics?|basic level|simple (?:terms|words|way)|simple ah|basic ah|simply|eli5|like i'?m (?:5|five|a kid|a child)|layman|easy (?:way|words)|no background|puriyura maari)\b/i;
const INTERMEDIATE = /\b(?:intermediate|some experience|already know the basics)\b/i;
const ADVANCED =
  /\b(?:advanced|in[- ]depth|deep dive|internals|under the hood|expert|rigorous|formal(?:ly)?|production[- ]grade|in detail|math behind|derivation|matrix formulation|cuda kernel|memory layout|asymptotic)\b/i;
// Reactions to the previous explanation.
const CONFUSED =
  /\b(?:(?:i\s+)?(?:don'?t|do not|didn'?t|did not|still don'?t)\s+(?:understand|get it|follow)|confus(?:ed|ing)|too (?:complex|complicated|hard|difficult|technical)|simpler|lost me|puriyala|puriya?la|samajh nahi|konjam simple)\b/i;
const TOO_EASY =
  /\b(?:too (?:easy|basic|simple)|i already know|go deeper|more (?:depth|detail|advanced)|harder|next level)\b/i;
export const TEACHING_REACTION = new RegExp(`(?:${CONFUSED.source})|(?:${TOO_EASY.source})`, 'i');

const MODE_RULES = [
  ['quiz', /\b(?:quiz|test me|mcqs?|multiple[- ]choice|check my (?:knowledge|understanding)|ask me questions)\b/i],
  ['exercises', /\b(?:exercises?|practice (?:problems?|questions?)|homework|assignment|give me (?:a )?problems?|drills?)\b/i],
  ['recap', /\b(?:recap|revise|revision|summari[sz]e what (?:we|you) (?:covered|discussed|learned)|what did we (?:learn|cover))\b/i],
  ['code_explanation', /```|\bexplain (?:this|the following|my) (?:code|snippet|function|program|script)\b/i],
  ['step_by_step', /\b(?:step[- ]by[- ]step|walk me through|steps to|how do i|how to)\b/i],
  ['examples', /\b(?:examples?|real[- ]world|practical|use cases?|analogy)\b/i],
];

const ASK_TYPE_RULES = [
  ['troubleshooting', /\b(?:troubleshoot\w*|diagnos\w*|why (?:is|does|did|am i getting)|not working|failing|error|bug|slow|oom|out of memory|degrad\w*|hallucinat\w*)\b/i],
  ['formula', /\b(?:formula|equation|deriv(?:e|ation)|math(?:ematics|ematical)?|calculat\w*|numerical example|quantitativ\w*)\b/i],
  ['comparison', /\b(?:compare|comparison|contrast|versus|vs\.?|differences? between|distinguish|better than|trade-?offs?|pros and cons)\b/i],
  ['implementation', /\b(?:implement\w*|architecture|how to build|setup|configure|deploy|pipeline|code|workflow)\b/i],
  ['advanced_detail', /\b(?:internals|under the hood|deep dive|in[- ]depth|rigorous|advanced|memory layout|kernel|formal)\b/i],
  ['definition', /^(?:what (?:is|are)|define|meaning of)\b|\b(?:na enna|endraal enna|means? what)\b/i],
];

export const TEACHING_REQUEST =
  /\b(?:teach(?: me)?|tutor|lesson|learn(?:ing)?|i want to (?:learn|understand)|help me understand|explain(?: pannu\w*)?|eli5|quiz me|test me|exercises?|practice (?:problems?|questions?)|recap|revise|revision|walk me through|tutorial|course|study|solli thanga|puriyura maari|teach pannu\w*)\b/i;

const TECHNICAL_TEACHING_PHRASING =
  /\b(?:how does\b[\s\S]{1,80}\bwork|how do\b[\s\S]{1,80}\bwork|how is\b[\s\S]{1,80}\b(?:computed|calculated|trained|quantized|compressed|done)|differences? between|distinguish between|formula for|intuition behind|mechanism of|epdi work|eppadi work|na enna|endraal enna)\b/i;

export function isLlmTopic(message, history = []) {
  const recent = [String(message || ''), ...userTurns(history).slice(-2).reverse()];
  return recent.some((text) => LLM_TOPIC_RE.test(text));
}

export function isTechnicalTeachingQuery(message) {
  const text = String(message || '').trim();
  if (!text || !TECHNICAL_TEACHING_PHRASING.test(text)) return false;
  return SUBJECTS.some(([, pattern]) => pattern.test(text));
}

export function detectTechnicalAsk(message) {
  const text = String(message || '').trim();
  return ASK_TYPE_RULES.find(([, pattern]) => pattern.test(text))?.[0] || 'explanation';
}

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
  const subject = detectSubject(message, history);
  const hasPriorContext =
    Array.isArray(history) &&
    history.some((item) => item?.role === 'assistant' && String(item.content || '').trim());
  return {
    subject,
    level,
    levelSource: source,
    mode,
    askType: detectTechnicalAsk(message),
    isTechnical: TECHNICAL_SUBJECTS.has(subject),
    isLlmTopic: isLlmTopic(message, history),
    hasPriorContext,
    // A confused reaction re-explains the same idea differently instead of moving on,
    // even when the user also names a level cue (e.g. "puriyala, konjam simple ah sollunga").
    reExplain: source === 'adapted-down' || (hasPriorContext && CONFUSED.test(String(message || ''))),
  };
}

const LEVEL_GUIDANCE = {
  beginner:
    'Assume no prior knowledge. Use plain words, define every technical term the first time, use one everyday analogy, keep each step small, and do not overwhelm the beginner with advanced implementation details unless necessary.',
  intermediate:
    'Assume the basics are known. Be precise, connect the idea to related concepts, briefly define any advanced terms you introduce, and show a concrete worked example.',
  advanced:
    'Assume solid background. Be rigorous and concise, cover internals, edge cases, trade-offs, and performance, and skip introductory material unless needed for clarity.',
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

const TECHNICAL_TEACHING_RULES = [
  'You are the primary technical teaching assistant. Prefer correctness and clarity over maximum detail.',
  'Progress smoothly from simple concept -> mechanism -> formula (if applicable) -> concrete numerical example -> practical application.',
  'Never invent mathematical formulas; if a formula is uncertain and not verified in retrieved context, state that clearly instead of guessing.',
  'Distinguish standard concepts from implementation-specific details, and do not mix beginner and advanced terminology without briefly explaining each advanced term.',
  'Use a small concrete numerical example whenever explaining how a mathematical or technical process works.',
  'When multiple methods exist, explain the common principle first and then clearly distinguish each method.',
  'Do not repeat the same explanation using different wording unless the user explicitly asks for repetition.',
].join(' ');

const TECHNICAL_ANSWER_STRUCTURE = [
  'Answer structure for technical questions (keep each section crisp and skip sections that do not apply or would overwhelm a beginner):',
  '- Direct answer',
  '- Simple intuition',
  '- How it works step by step',
  '- Formula (if applicable and verified)',
  '- Small numerical example',
  '- Practical LLM/application example',
  '- Important limitations or trade-offs',
  '- Optional deeper section (only if appropriate for the user level)',
].join('\n');

export const LLM_CONCEPT_DISTINCTION =
  'LLM DISTINCTION: Clearly distinguish model architecture, training, inference, quantization, compression, retrieval, and fine-tuning so they are never presented as the same process.';

export function teachingGuidance(plan) {
  if (!plan) return '';
  const structuredMode = !['quiz', 'exercises', 'recap', 'code_explanation'].includes(plan.mode);
  const parts = [
    `TEACHING MODE: You are teaching ${plan.subject} at ${plan.level} level (requested focus: ${plan.askType || 'explanation'}).`,
    LEVEL_GUIDANCE[plan.level],
  ];
  if (plan.isTechnical && structuredMode) {
    parts.push(TECHNICAL_TEACHING_RULES);
    if (plan.mode === 'step_by_step' || plan.mode === 'examples') {
      parts.push(MODE_GUIDANCE[plan.mode]);
    }
    parts.push(TECHNICAL_ANSWER_STRUCTURE);
  } else {
    parts.push(MODE_GUIDANCE[plan.mode] || MODE_GUIDANCE.lesson);
  }
  if (plan.isLlmTopic) {
    parts.push(LLM_CONCEPT_DISTINCTION);
  }
  if (plan.hasPriorContext) {
    parts.push('Use previous conversation context so you do not repeat explanations already covered.');
  }
  if (plan.reExplain) {
    parts.push(
      'The person did not understand the previous explanation: simplify the explanation using plain words, smaller steps, and a fresh everyday analogy rather than adding more terminology.',
    );
  }
  if (!['quiz', 'exercises', 'recap'].includes(plan.mode)) {
    parts.push(
      'Do not assume the explanation was understood. End with one short question that checks understanding, and offer a small exercise or the next topic.',
    );
  }
  return parts.join('\n');
}
