import { createHash } from 'node:crypto';

const hash = (value) => createHash('sha256').update(value.toLowerCase()).digest('hex').slice(0, 16);
const tidy = (value) =>
  value
    .replace(/\s+/g, ' ')
    .replace(/[\s,;:.!?-]+$/u, '')
    .trim();
// A clause ends at punctuation or a joining word ("my name is Deena and I work as ...").
const END = String.raw`(?=\s*(?:[.,;!?]|$|\b(?:and|but|so|from|at|in|with|who|here)\b))`;
const ROLE_WORDS =
  'developer|engineer|designer|manager|student|teacher|professor|lecturer|doctor|nurse|analyst|consultant|architect|scientist|researcher|lead|administrator|admin|officer|accountant|lawyer|founder|ceo|cto|cfo|intern|tester|writer|editor|marketer|salesperson|technician|operator|programmer|coder|freelancer|entrepreneur|director|executive|specialist|coordinator|assistant|clerk|trainer|mentor';

/**
 * Personal facts the user states about themselves in ordinary conversation, so a
 * later, unrelated chat still knows them. Kept deliberately narrow: only direct
 * first-person statements of name, role and preference are recognised.
 */
function personalFacts(message) {
  const facts = [];
  const name = message.match(
    new RegExp(
      String.raw`(?:^|[\s,.!])(?:my name is|my name's|call me|i am called|i'm called|en (?:peru|per|pear)|enoda (?:peru|per))\s+([\p{L}][\p{L}'’.-]*(?:\s+[\p{L}][\p{L}'’.-]*){0,2}?)${END}`,
      'iu',
    ),
  );
  if (name) {
    const value = tidy(name[1]);
    // "call me later", "my name is not important": not a name.
    if (
      value &&
      !/^(?:later|back|now|tomorrow|today|tonight|when|if|after|before|please|not|a|an|the|also|still|anytime|whatever|sir|madam|bro)\b/i.test(
        value,
      )
    )
      facts.push({ key: 'profile.name', value, category: 'fact', explicit: true });
  }
  const role =
    message.match(
      new RegExp(
        String.raw`(?:^|[\s,.!])(?:i work as|i'm working as|i am working as|my (?:role|job|job title|profession|designation|position) is)\s+(?:an?\s+|the\s+)?([\p{L}][\p{L}0-9 &/+.-]{1,60}?)${END}`,
        'iu',
      ),
    ) ||
    message.match(
      new RegExp(
        String.raw`(?:^|[\s,.!])(?:i am|i'm)\s+(?:an?\s+)([\p{L}][\p{L}0-9 &/+.-]{0,40}?\b(?:${ROLE_WORDS})s?)${END}`,
        'iu',
      ),
    );
  if (role)
    facts.push({ key: 'profile.role', value: tidy(role[1]), category: 'fact', explicit: true });
  const favourite = message.match(
    new RegExp(
      String.raw`(?:^|[\s,.!])my fav(?:ou?rite)? ([\p{L}][\p{L} ]{1,30}?) is\s+([^.!?\n]{1,80}?)${END}`,
      'iu',
    ),
  );
  if (favourite) {
    const thing = tidy(favourite[1]).toLowerCase().replace(/\s+/g, '_');
    if (/^[a-z][a-z0-9_]*$/.test(thing))
      facts.push({
        key: `preference.favorite_${thing}`,
        value: `Favourite ${tidy(favourite[1])}: ${tidy(favourite[2])}`,
        category: 'preference',
        explicit: true,
      });
  }
  const prefer = message.match(
    /(?:^|[.!?]\s+)i (?:really )?prefer\s+(?!the\b|this\b|that\b|it\b|option\b|first\b|second\b|last\b|one\b)([^.!?\n]{3,120})/iu,
  );
  if (prefer)
    facts.push({
      key: `preference.${hash(tidy(prefer[1]))}`,
      value: `Prefers ${tidy(prefer[1])}`,
      category: 'preference',
      explicit: true,
    });
  return facts;
}

/** Only the current authenticated user's text is eligible. Never scan RAG or model output. */
export function extractMemoryCandidates(message, { origin = 'user' } = {}) {
  if (origin !== 'user' || typeof message !== 'string') return [];
  let m = message.match(
    /^(?:remember (?:that )?I prefer|from now on (?:please )?reply in)\s+([\p{L} -]{2,40})[.!]?$/iu,
  );
  if (
    m &&
    (/^from now on/i.test(message) ||
      /^(tamil|english|hindi|telugu|kannada|malayalam|marathi|bengali|gujarati|punjabi|odia|urdu|assamese|nepali|sanskrit|french|german|spanish|arabic|japanese|korean|chinese|russian)$/i.test(
        m[1].trim(),
      ))
  )
    return [
      {
        key: 'preferred_language',
        value: m[1].replace(/[.!]$/, '').trim(),
        category: 'preference',
        explicit: true,
        correction: true, // a direct instruction: it replaces an earlier preference (MEM-02)
      },
    ];
  m = message.match(/^remember (?:that )?(.{1,2000})$/is);
  if (m) {
    // "Remember that my name is Deena" also updates the profile, so it is shown in every chat.
    // "Remember …" is the user's own correction: it wins over facts inferred from conversation.
    const profile = personalFacts(m[1]).map((fact) => ({ ...fact, correction: true }));
    return [
      ...profile,
      {
        key: 'fact.' + hash(m[1]),
        value: m[1],
        category: 'fact',
        explicit: true,
        correction: true,
      },
    ];
  }
  m = message.match(/^I always use (.{1,100})[.!]?$/i);
  if (m)
    return [
      {
        key: 'preferred_application',
        value: m[1],
        category: 'preference',
        explicit: false,
      },
    ];
  // Ordinary chat. A fact here is inferred, so a different value is kept as uncertain (MEM-02),
  // unless the user is plainly correcting themselves ("Actually, …", "No, …", "I meant …") or
  // gives a direct instruction ("call me Deena"): those are explicit corrections and win.
  const correcting = CORRECTION_CUE.test(message);
  return personalFacts(message.slice(0, 2000)).map((fact) =>
    correcting || (fact.key === 'profile.name' && CALL_ME.test(message))
      ? { ...fact, correction: true }
      : fact,
  );
}

const CORRECTION_CUE =
  /^\s*(?:actually|no|nope|sorry|correction|wait|oops)\b[\s,!.:-]|\bi meant\b|\bto correct (?:that|myself)\b/i;
const CALL_ME = /(?:^|[\s,.!])(?:please\s+)?call me\s/i;
