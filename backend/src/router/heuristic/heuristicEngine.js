/**
 * Heuristic token-matching engine: the router's fast path for obvious requests.
 *
 * Rules are configuration (rules.json), not code. A rule names an intent, a score (its confidence when it fires)
 * and conditions over the NORMALISED query (see queryNormalizer.js):
 *   exact    - the whole query equals one of the phrases
 *   start    - the query (after polite prefixes such as "please", "can you") starts with one of the phrases
 *   all      - a list of groups; each group must have at least one phrase present
 *   any      - at least one phrase present
 *   phrases  - at least one phrase present (alias of any, reads better for fixed phrases)
 *   regex    - {pattern, flags, on: 'normalized'|'original'}
 *   maxTokens- the rule only applies to short queries (obvious commands are short)
 *   negative - phrases whose presence stops the rule from firing (contextual exclusions)
 * "@name" expands a shared lexicon. Single words of `fuzzy.minLength`+ letters also match one typo away
 * (Damerau distance 1); start words of 4+ letters too ("opne" -> "open"). Negatives never match fuzzily.
 *
 * Output: the best intent, its confidence, every matched rule, all candidate intents and whether the result is
 * conflicting (two intents score high and close together) or strong enough to route directly. The engine only
 * identifies intent; it never executes anything.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeQuery, editDistance } from '../services/queryNormalizer.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const RULES_FILE = path.join(here, 'rules.json');

const CONDITIONS = new Set(['exact', 'start', 'all', 'any', 'phrases', 'regex']);

function expand(list, lexicons, ruleId) {
  const out = [];
  for (const item of list || []) {
    if (typeof item !== 'string') throw new Error(`rule ${ruleId}: phrase must be a string`);
    if (item.startsWith('@')) {
      const lexicon = lexicons[item.slice(1)];
      if (!Array.isArray(lexicon)) throw new Error(`rule ${ruleId}: unknown lexicon ${item}`);
      out.push(...lexicon);
    } else out.push(item);
  }
  return [...new Set(out.map((phrase) => phrase.toLowerCase().trim()).filter(Boolean))];
}

/** Validate + compile a rules document. Throws on any malformed rule. */
export function compileRules(doc, { knownIntents = null } = {}) {
  if (!doc || !Array.isArray(doc.rules))
    throw new Error('rules document must have a "rules" array');
  const lexicons = doc.lexicons || {};
  const ids = new Set();
  const rules = doc.rules.map((rule) => {
    if (!rule?.id || ids.has(rule.id))
      throw new Error(`rule id missing or duplicated: ${rule?.id}`);
    ids.add(rule.id);
    if (knownIntents && !knownIntents.has(rule.intent))
      throw new Error(`rule ${rule.id}: unknown intent ${rule.intent}`);
    if (!(rule.score > 0 && rule.score <= 1))
      throw new Error(`rule ${rule.id}: score must be in (0, 1]`);
    const match = rule.match || {};
    const keys = Object.keys(match);
    if (!keys.length || keys.some((key) => !CONDITIONS.has(key)))
      throw new Error(`rule ${rule.id}: invalid match conditions`);
    let regex = null;
    if (match.regex) {
      const spec = typeof match.regex === 'string' ? { pattern: match.regex } : match.regex;
      regex = {
        re: new RegExp(spec.pattern, spec.flags || ''),
        on: spec.on === 'original' ? 'original' : 'normalized',
      };
    }
    return {
      id: rule.id,
      intent: rule.intent,
      subIntent: rule.subIntent || null,
      subIntentFrom: rule.subIntentFrom || null,
      score: rule.score,
      maxTokens: rule.maxTokens || Infinity,
      exact: match.exact ? new Set(expand(match.exact, lexicons, rule.id)) : null,
      start: match.start ? expand(match.start, lexicons, rule.id) : null,
      all: match.all ? match.all.map((group) => expand(group, lexicons, rule.id)) : null,
      any:
        match.any || match.phrases
          ? expand([...(match.any || []), ...(match.phrases || [])], lexicons, rule.id)
          : null,
      regex,
      negative: expand(rule.negative, lexicons, rule.id),
    };
  });
  return {
    version: doc.version ?? 1,
    directThreshold: doc.directThreshold ?? 0.9,
    conflictFloor: doc.conflictFloor ?? 0.6,
    conflictMargin: doc.conflictMargin ?? 0.12,
    fuzzyMinLength: doc.fuzzy?.minLength ?? 5,
    fuzzyMaxDistance: doc.fuzzy?.maxDistance ?? 1,
    politePrefixes: expand(doc.politePrefixes, lexicons, 'politePrefixes').sort(
      (a, b) => b.length - a.length,
    ),
    rules,
    subIntentKeywords: doc.subIntentKeywords || {},
    entityLexicons: Object.fromEntries(
      Object.entries(doc.entities || {}).map(([name, ref]) => [
        name,
        expand([ref], lexicons, `entities.${name}`).sort((a, b) => b.length - a.length),
      ]),
    ),
  };
}

const keywordHit = (padded, keyword) =>
  keyword.length <= 3 ? padded.includes(` ${keyword.trim()} `) : padded.includes(keyword);

/** Best-effort sub-intent for an intent chosen by any stage (first matching keyword in rules.json order). */
export function inferSubIntent(compiled, intent, analyzed) {
  const keywords = compiled.subIntentKeywords[intent];
  if (!keywords) return null;
  const padded = ` ${analyzed.text} `;
  for (const [keyword, sub] of Object.entries(keywords))
    if (keywordHit(padded, keyword)) return sub;
  return null;
}

/** Entities the router can name without a model: application, website, language, drive, file name. */
export function extractEntities(compiled, analyzed) {
  const padded = ` ${analyzed.text} `;
  const entities = {};
  for (const [name, phrases] of Object.entries(compiled.entityLexicons)) {
    const hit = phrases.find((phrase) => padded.includes(` ${phrase} `));
    if (hit) entities[name] = hit;
  }
  const drive = analyzed.text.match(/\b([a-z]) drive\b/);
  if (drive) entities.drive = `${drive[1].toUpperCase()}:`;
  const file = analyzed.original.match(
    /\b[\w-]+\.(?:txt|docx?|xlsx?|pdf|jpe?g|png|zip|rar|7z|exe|csv|mp3|mp4|pptx?)\b/i,
  );
  if (file) entities.fileName = file[0];
  const url = analyzed.original.match(
    /\b(?:https?:\/\/)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|org|net|in|io|dev|edu|gov|co|ai)\b(?:\/\S*)?/i,
  );
  if (url) entities.url = url[0];
  return entities;
}

function stripPolite(text, prefixes) {
  let out = text;
  for (let changed = true; changed;) {
    changed = false;
    for (const prefix of prefixes)
      if (out === prefix || out.startsWith(`${prefix} `)) {
        const rest = out.slice(prefix.length).trim();
        if (!rest) break;
        out = rest;
        changed = true;
        break;
      }
  }
  return out;
}

/**
 * Evaluate one query.
 * @param {object} compiled from compileRules
 * @param {string} message original text
 */
export function evaluateHeuristics(compiled, message, analyzed = analyzeQuery(message)) {
  const { text, tokens, original } = analyzed;
  const padded = ` ${text} `;
  const core = stripPolite(text, compiled.politePrefixes);
  const coreTokens = core.split(' ');
  const fuzzyCache = new Map();
  const fuzzyHit = (word, minLength) => {
    const key = `${word}|${minLength}`;
    if (fuzzyCache.has(key)) return fuzzyCache.get(key);
    const hit =
      word.length >= minLength &&
      tokens.some(
        (token) =>
          token.length >= 4 &&
          Math.abs(token.length - word.length) <= 1 &&
          editDistance(token, word, 1) <= compiled.fuzzyMaxDistance,
      );
    fuzzyCache.set(key, hit);
    return hit;
  };
  const has = (phrase, fuzzy = true) =>
    padded.includes(` ${phrase} `) ||
    (fuzzy && !phrase.includes(' ') && fuzzyHit(phrase, compiled.fuzzyMinLength));
  const startsWith = (phrase) => {
    if (core === phrase || core.startsWith(`${phrase} `)) return true;
    if (phrase.includes(' ') || phrase.length < 4) return false;
    const first = coreTokens[0] || '';
    if (first.length < 4 || editDistance(first, phrase, 1) > 1) return false;
    // Short command words only forgive swapped letters ("opne"), never a different word ("take" vs "make").
    return phrase.length >= 5 || [...first].sort().join('') === [...phrase].sort().join('');
  };

  const matched = [];
  for (const rule of compiled.rules) {
    if (tokens.length > rule.maxTokens) continue;
    if (rule.exact && !rule.exact.has(core) && !rule.exact.has(text)) continue;
    if (rule.start && !rule.start.some(startsWith)) continue;
    if (rule.all && !rule.all.every((group) => group.some((phrase) => has(phrase)))) continue;
    if (rule.any && !rule.any.some((phrase) => has(phrase))) continue;
    if (rule.regex && !rule.regex.re.test(rule.regex.on === 'original' ? original : text)) continue;
    if (rule.negative.some((phrase) => has(phrase, false))) continue;
    let subIntent = rule.subIntent;
    if (rule.subIntentFrom)
      for (const [term, sub] of Object.entries(rule.subIntentFrom))
        if (has(term, false)) {
          subIntent = sub;
          break;
        }
    matched.push({ id: rule.id, intent: rule.intent, subIntent, score: rule.score });
  }

  const byIntent = new Map();
  for (const match of matched) {
    const entry = byIntent.get(match.intent) || {
      intent: match.intent,
      score: 0,
      rules: 0,
      subIntent: null,
    };
    if (match.score > entry.score) {
      entry.score = match.score;
      entry.subIntent = match.subIntent;
    }
    entry.rules += 1;
    byIntent.set(match.intent, entry);
  }
  // Several independent rules agreeing raise confidence a little; never to certainty.
  const candidates = [...byIntent.values()]
    .map((entry) => ({
      intent: entry.intent,
      subIntent: entry.subIntent,
      score: Math.min(0.99, entry.score + 0.03 * (entry.rules - 1)),
    }))
    .sort((a, b) => b.score - a.score);
  const top = candidates[0] || null;
  const second = candidates[1] || null;
  const conflict = !!(
    top &&
    second &&
    second.score >= compiled.conflictFloor &&
    top.score - second.score < compiled.conflictMargin
  );
  return {
    source: 'heuristic',
    intent: top?.intent ?? null,
    subIntent: top?.subIntent ?? null,
    confidence: top
      ? conflict
        ? Math.max(0, top.score - (compiled.conflictMargin - (top.score - second.score)))
        : top.score
      : 0,
    direct: !!top && !conflict && top.score >= compiled.directThreshold,
    conflict,
    matchedRules: matched,
    candidates,
  };
}

let cached = null;
export function heuristicEngine({ knownIntents = null } = {}) {
  if (!cached) {
    const compiled = compileRules(JSON.parse(fs.readFileSync(RULES_FILE, 'utf8')), {
      knownIntents,
    });
    cached = {
      compiled,
      evaluate: (message, analyzed) => evaluateHeuristics(compiled, message, analyzed),
      inferSubIntent: (intent, analyzed) => inferSubIntent(compiled, intent, analyzed),
      extractEntities: (analyzed) => extractEntities(compiled, analyzed),
    };
  }
  return cached;
}
export function resetHeuristicEngine() {
  cached = null;
}
