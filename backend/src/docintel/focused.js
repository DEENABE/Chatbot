/**
 * Focused copy: "create a PDF with all the skills from resume.pdf", "add the projects point by
 * point to a Word doc", "insert the education section into a document". The user wants one part of
 * a document, as written — not a summary of the whole file.
 *
 * The local model picks the requested part and lays it out as points; every point is then checked
 * against the source text and dropped unless all of its words occur in the document, so nothing
 * invented reaches the file. (PDF text often comes out in column order, so the check is on words,
 * not on exact line order.)
 */

const FILE_NAME = /[^\s"'<>|]+\.(?:pdf|docx?|pptx?|xlsx?|xlsm|csv|tsv|txt|md|rtf|odt|json|html?)\b/gi;
// Words that ask for a specific part, copied rather than described.
const FOCUS =
  /\b(?:add|include|insert|put|list|copy|extract|pull|take|only|point[- ]?(?:by|wise|to)[- ]?point|pointwise|bullet(?:s|ed| points?)?|exact(?:ly)?|as it is|all (?:the|my)|the whole \w+ section|section)\b/i;
const DESCRIBE =
  /\b(?:summar\w*|explain\w*|explanation|overview|gist|tl;?dr|analy[sz]\w*|review|evaluate|improve|rewrite|translate)\b/i;

/** True when the request asks for a specific part of the document copied out, not a summary. */
export function wantsFocusedCopy(message) {
  const text = String(message || '').replace(FILE_NAME, ' ');
  return FOCUS.test(text) && !DESCRIBE.test(text);
}

const words = (text) =>
  (
    String(text || '')
      .toLowerCase()
      .normalize('NFKD')
      .match(/[\p{L}\p{N}]+/gu) || []
  ).filter((w) => w.length > 1 || /\d/.test(w));

const MINOR = new Set(['and', 'or', 'the', 'of', 'in', 'on', 'for', 'to', 'with', 'a', 'an', 'at', 'by', 'as', 'is', 'are']);

/**
 * Keeps only points whose words all occur in the source (joining words such as "and" and "of" may
 * differ). Returns the kept sections and how many points were dropped.
 */
export function verifySections(sections, sourceText) {
  const vocabulary = new Set(words(sourceText));
  let dropped = 0;
  const kept = [];
  for (const section of sections) {
    const items = [];
    for (const item of section.items) {
      const content = words(item).filter((w) => !MINOR.has(w));
      if (content.length && content.every((w) => vocabulary.has(w))) items.push(item);
      else dropped++;
    }
    if (items.length) {
      const heading = words(section.heading).every((w) => MINOR.has(w) || vocabulary.has(w))
        ? section.heading
        : '';
      kept.push({ heading, items });
    }
  }
  return { sections: kept, dropped };
}

// A heading line: "TECHNICAL SKILLS", "Projects:", "## Education".
const HEADING_LINE = /^(?:#{1,6}\s+)?([A-Z][A-Z0-9 &/,()+-]{2,60}|[A-Z][\w &/,()+-]{2,60}:)\s*$/;
const REQUEST_NOISE = new Set(
  'add all and any create doc docx document each every exact exactly file from give have include insert into list make new only pdf point points put the this that them then those with word word your mine take copy extract pull bullet bullets wise want need please section sections'.split(
    ' ',
  ),
);
const stem = (w) => w.slice(0, 5);

/**
 * The part of the source under the heading(s) the request names ("skills" → TECHNICAL SKILLS),
 * up to the next heading; the whole source when no heading matches.
 */
export function sectionScope(source, request) {
  const wanted = new Set(
    words(String(request || '').replace(FILE_NAME, ' '))
      .filter((w) => w.length >= 4 && !REQUEST_NOISE.has(w))
      .map(stem),
  );
  if (!wanted.size) return source;
  const lines = String(source || '').split('\n');
  const headings = [];
  lines.forEach((line, i) => {
    const m = line.trim().match(HEADING_LINE);
    if (m && !/^---\s*page/i.test(line.trim())) headings.push({ i, words: words(m[1]) });
  });
  const parts = [];
  headings.forEach((h, k) => {
    if (!h.words.some((w) => w.length >= 4 && wanted.has(stem(w)))) return;
    const end = headings[k + 1]?.i ?? lines.length;
    parts.push(lines.slice(h.i, end).join('\n'));
  });
  const scoped = parts.join('\n\n').trim();
  return scoped.length >= 40 ? scoped : source;
}

const str = (v, max) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');

/** Model JSON → {title, sections:[{heading, items[]}]} with sane limits, or null. */
export function cleanSpec(raw) {
  const obj = raw && typeof raw === 'object' ? raw : {};
  const sections = (Array.isArray(obj.sections) ? obj.sections : [])
    .slice(0, 30)
    .map((s) => ({
      heading: str(s?.heading, 120),
      items: (Array.isArray(s?.items) ? s.items : [])
        .map((i) => str(i, 600))
        .filter(Boolean)
        .slice(0, 80),
    }))
    .filter((s) => s.items.length);
  if (!sections.length) return null;
  return { title: str(obj.title, 120) || 'Extract', sections };
}

const SYSTEM = `You copy one requested part of a document into a new document. Reply with JSON only:
{"title": string, "sections": [{"heading": string, "items": string[]}]}
Rules:
- Include ONLY what the request asks for (for example only the skills, only the projects). Leave everything else out.
- Copy the wording from the document exactly: same words, names, numbers and spelling. Do not summarise, rephrase, explain, merge or add anything.
- One point per item. When the document groups items under labels (for example "Frontend", "Databases"), use each label as a section heading and list its entries as items, or write "Label: entry, entry" items under one heading.
- The text may come from a PDF whose columns were read out of order; put each entry with the label it belongs to.
- Include EVERY entry of the requested part; do not stop early.
- title: a short name for the new document, such as "Skills - <person or document name>".`;

/**
 * Builds the focused copy of one document. Returns null when nothing verifiable was found (the
 * caller then falls back to its normal summary path).
 * @param {{doc:{name:string,text?:string,pages?:{text:string}[]}, request:string, completeJSON:Function, signal?:AbortSignal}} o
 */
export async function focusedCopy({ doc, request, completeJSON, signal }) {
  const whole = doc.text || (doc.pages || []).map((p) => p.text).join('\n') || '';
  if (!whole.trim() || typeof completeJSON !== 'function') return null;
  // Only the matching section(s) when the document has headings: less for the model to wander into.
  const source = sectionScope(whole, request);
  const raw = await completeJSON({
    system: SYSTEM,
    prompt: `Request: ${request}\n\n${source === whole ? `Document "${doc.name}"` : `The "${doc.name}" section(s) the request names`}:\n${source.slice(0, 24000)}`,
    signal,
    think: false,
    temperature: 0,
    numCtx: 16384,
  });
  const first = checked(raw, source);
  if (first && coverage(first.sections, source) >= MIN_COVERAGE) return first;
  // Too little of the part came back: ask once more, then list the section's own lines.
  const retry = checked(
    await completeJSON({
      system: SYSTEM,
      prompt: `Request: ${request}\n\nThe previous answer left out entries. Include EVERY entry this time.\n\n${source.slice(0, 24000)}`,
      signal,
      think: false,
      temperature: 0,
      numCtx: 16384,
    }),
    source,
  );
  const best = [first, retry]
    .filter(Boolean)
    .sort((a, b) => coverage(b.sections, source) - coverage(a.sections, source))[0];
  if (best && coverage(best.sections, source) >= MIN_COVERAGE) return best;
  if (source !== whole) return { ...literalList(source, doc.name), fallback: true };
  return best || null;
}

const MIN_COVERAGE = 0.8;

function checked(raw, source) {
  const spec = cleanSpec(raw);
  if (!spec) return null;
  const { sections, dropped } = verifySections(spec.sections, source);
  return sections.length ? { title: spec.title, sections, dropped } : null;
}

/** Share of the source's content words (headings excluded) that the points contain. */
export function coverage(sections, source) {
  const body = String(source || '')
    .split('\n')
    .filter((l) => !HEADING_LINE.test(l.trim()))
    .join(' ');
  const need = new Set(words(body).filter((w) => !MINOR.has(w)));
  if (!need.size) return 1;
  const have = new Set(sections.flatMap((s) => [s.heading, ...s.items]).flatMap(words));
  let n = 0;
  for (const w of need) if (have.has(w)) n++;
  return n / need.size;
}

/** The section's own lines as points (no model): exact text, in the order the file gives it. */
export function literalList(source, name) {
  const lines = String(source || '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const title = lines[0]?.match(HEADING_LINE) ? lines.shift() : name;
  const items = lines
    .filter((l) => !HEADING_LINE.test(l))
    .map((l) => l.replace(/^[•\-*–]\s*/, ''))
    .filter(Boolean);
  return { title: title.replace(/:$/, ''), sections: [{ heading: '', items }], dropped: 0 };
}

/** Blocks for renderDocument and the markdown shown in chat. */
export function focusedBlocks({ title, sections }) {
  const blocks = [{ type: 'heading', level: 1, text: title }];
  for (const s of sections) {
    if (s.heading) blocks.push({ type: 'heading', level: 2, text: s.heading });
    blocks.push({ type: 'bullets', items: s.items });
  }
  return blocks;
}

export function focusedMarkdown({ title, sections }) {
  return [
    `**${title}**`,
    ...sections.map(
      (s) => `${s.heading ? `**${s.heading}**\n` : ''}${s.items.map((i) => `- ${i}`).join('\n')}`,
    ),
  ].join('\n\n');
}
