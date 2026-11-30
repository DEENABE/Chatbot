/**
 * Is a command being CITED rather than GIVEN?
 *
 *   "\"open notepad\" போன்ற நேரடிக் கட்டளைகளுக்கு source: 'heuristic' வருகிறதா எனப் பார்க்கவும்"
 *   "commands like open notepad should be routed by the heuristic"
 *   "check if open notepad returns svmMs 0"
 *
 * all talk ABOUT "open notepad" (a test, an example, a question about the router). Executing them would act on the
 * person's PC without an instruction to do so. Admission (ComputerTaskPolicy.computerTask, AppLaunchTask) and the
 * hybrid router call this first and treat a cited command as a question.
 *
 * Deliberately narrow, so real commands keep working: "open notepad", "\"open notepad\"" (quote only),
 * "open chrome and check if youtube loads", "type \"open the door\" in notepad" are NOT references.
 */

const VERB =
  '(?:open|launch|start|run|close|quit|kill|exit|install|uninstall|delete|remove|restart|shut\\s*down|turn\\s+(?:on|off)|enable|disable|click|type|create|move|copy|rename|play|search|fix|repair)';
const QUOTE_OPEN = '["“”\'‘’`]';
const QUOTE_CLOSE = '["“”\'‘’`]';
/** A quoted span that is itself a command: "open notepad", 'close chrome'. */
const QUOTED_COMMAND = new RegExp(
  `${QUOTE_OPEN}\\s*(?:please\\s+)?${VERB}\\b[^"“”'‘’\`\\n]{0,80}${QUOTE_CLOSE}`,
  'iu',
);
/** The command is given as an example of a kind of input. */
const EXAMPLE_MARKER =
  /போன்ற|மாதிரி|எடுத்துக்காட்டு|உதாரண|\b(?:such as|for example|for instance|e\.g\.|examples?|test ?cases?|sample (?:quer(?:y|ies)|commands?|inputs?)|madhiri|mathiri|maadhiri|maathiri|pola|polana)\b/iu;
/** Words for "input / command / query" (what the example is an example of). */
const INPUT_NOUN =
  /கட்டளை|வினவல்|\b(?:commands?|quer(?:y|ies)|requests?|inputs?|prompts?|messages?|phrases?|sentences?|utterances?)\b/iu;
/** Asking about a result instead of asking for an action (Tamil interrogatives, router/classifier vocabulary). */
const EVALUATION_MARKER =
  /வருகிறதா|வருகின்றதா|வருதா|வருமா|வருவதா|வருகிறதென|ஆகுதா|ஆகிறதா|ஆகுமா|பார்க்கவும்|சரிபார்|சோதி|\b(?:svm(?:ms)?|heuristics?|classif(?:y|ied|ier|ication)|intent(?:s| router| detection)?|routing|routed|confidence|source\s*:|test ?cases?)\b/iu;
/** "check if/whether", "test if", "see if", "verify that" — evaluation words that come BEFORE the command. */
const CHECK_PHRASE = /\b(?:check|test|see|verify|confirm|find out)\s+(?:if|whether|that)\b/i;
const LEADING_VERB = new RegExp(
  `^\\s*(?:(?:can|could|would|will) you\\s+)?(?:please\\s+)?${VERB}\\b`,
  'i',
);

const words = (text) => (String(text).match(/[\p{L}\p{N}]+/gu) || []).length;

/**
 * @param {string} message
 * @returns {false | {reason: string}} why the message cites a command instead of giving one
 */
export function commandReference(message) {
  const text = String(message || '').trim();
  if (!text) return false;
  const quoted = text.match(QUOTED_COMMAND);
  if (quoted) {
    const outside = text.replace(quoted[0], ' ');
    // The whole message is the quoted command: it is still a command.
    if (words(outside) === 0) return false;
    // A command whose argument happens to be quoted text ("type 'open the door' in notepad") stays a command.
    if (
      LEADING_VERB.test(outside) &&
      !EVALUATION_MARKER.test(outside) &&
      !EXAMPLE_MARKER.test(outside)
    )
      return false;
    return { reason: 'quoted-command' };
  }
  const command = text.search(new RegExp(`\\b${VERB}\\b`, 'i'));
  if (command < 0) return false;
  if (EXAMPLE_MARKER.test(text) && INPUT_NOUN.test(text)) return { reason: 'command-as-example' };
  if (EVALUATION_MARKER.test(text)) return { reason: 'evaluation-question' };
  const check = text.search(CHECK_PHRASE);
  if (check >= 0 && check < command) return { reason: 'check-before-command' };
  return false;
}

export const isCommandReference = (message) => !!commandReference(message);
