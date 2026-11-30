/**
 * Reference markers that the document pipeline adds for grounding — inline tags such as
 * [p.3], [§ Scope], [para 12], [sheet Sales], [Source 2] and the italic "_Source: …_" footer
 * lines — are kept in the stored answer (follow-up turns read them) but hidden from what the
 * person sees and from any file generated from an answer.
 *
 * Pure string functions with no Node imports: the frontend imports this module too.
 */

const RANGE = String.raw`\d+(?:\s*[-–]\s*\d+)?`;
// One reference inside brackets. § titles may contain commas, so they run to the closing bracket.
const TOKEN = [
  String.raw`[Pp]{1,2}\.\s?${RANGE}`,
  String.raw`[Pp]ages?\s+${RANGE}`,
  String.raw`[Pp]ara(?:graph)?s?\s+${RANGE}`,
  String.raw`[Ss]lides?\s+${RANGE}`,
  String.raw`[Rr]ows?\s+${RANGE}`,
  String.raw`[Ss]ources?\s+${RANGE}`,
  String.raw`[Ss]heet\s+[^\[\]\n;,]{1,60}`,
  String.raw`§\s?[^\[\]\n]{1,80}`,
  'text',
].join('|');
const TAG = new RegExp(
  String.raw`[ \t]*\[\s*(?:${TOKEN})(?:\s*[,;]\s*(?:(?:${TOKEN})|\d+))*\s*\](?!\()`,
  'g',
);
// "_Source: sales.xlsx › sheet "Q1"_" / "*Sources: a.pdf, b.pdf*" on a line of their own.
const SOURCE_LINE = /^[ \t]*([_*])Sources?:[^\n]*\1[ \t]*$/gm;
const FENCE = /(```[\s\S]*?(?:```|$))/;

/** Remove inline reference tags such as [p.3] or [Source 1, 2]; code blocks are left alone. */
export function stripReferenceTags(text) {
  return String(text ?? '')
    .split(FENCE)
    .map((part, i) => (i % 2 ? part : part.replace(TAG, '')))
    .join('');
}

/** Remove reference tags and italic "Source:" footer lines, then tidy the blank lines left behind. */
export function hideReferences(text) {
  return String(text ?? '')
    .split(FENCE)
    .map((part, i) =>
      i % 2 ? part : part.replace(TAG, '').replace(SOURCE_LINE, '').replace(/\n{3,}/g, '\n\n'),
    )
    .join('')
    .trimEnd();
}
