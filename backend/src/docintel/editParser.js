import { normKey } from './values.js';
import { findColumnMentions, parseConditions, wantedFormat } from './router.js';
import { parseReplace } from './edit.js';

/**
 * Deterministic parsers for spreadsheet edits (delete/add/create/rename columns,
 * delete/add rows, formula columns, update cells, total rows, compound multi-step
 * edits), universal document edits (PDF, Word, Markdown, TXT, HTML, PPTX, including
 * cross-document edits), and explicit-column new Excel creation.
 */

const DOC_EDIT_VERB =
  /\b(?:edit|modify|update|revise|rewrite|correct|fix|remove|delete|drop|cut|omit|add|insert|append|include|put|copy|move|replace|change|substitute)\b|திருத்து|நீக்கு|சேர்|மாற்று/i;

const DOC_EDIT_TARGET =
  /\b(?:point|points|bullet|bullets|item|items|line|lines|paragraph|paragraphs|para|section|sections|heading|title|note|notes|sentence|sentences|text|word|phrase|clause|page|slide|footer|header|intro(?:duction)?|conclusion|summary|this pdf|that pdf|the pdf|this word|that word|the word|this doc(?:ument)?|that doc(?:ument)?|the doc(?:ument)?|this file|that file|this md|this markdown|this ppt)\b/i;

const SHEET_EDIT_SIGNAL =
  /\b(?:(?:delete|remove|drop)\s+(?:the\s+)?(?:columns?|cols?|rows?|records?|duplicates?)|(?:add|create|insert|make|new)\s+(?:a\s+|an\s+|new\s+)?(?:columns?|cols?|rows?|records?|total\s+row|sum\s+row)|rename\s+(?:the\s+)?(?:column|col)\b|(?:update|set|change|replace)\b[\s\S]{0,60}\b(?:to|with)\b[\s\S]{0,40}\b(?:where|in\s+(?:the\s+)?column|for\s+row)|(?:edit|modify)\s+(?:this|the|that)?\s*(?:excel|xlsx|sheet|spreadsheet|csv|table))\b/i;

const FORMAT_KIND = {
  pdf: 'pdf',
  docx: 'word',
  word: 'word',
  md: 'text',
  markdown: 'text',
  txt: 'text',
  text: 'text',
  html: 'text',
  pptx: 'text',
  ppt: 'text',
};

function cleanName(raw) {
  return String(raw || '')
    .trim()
    .replace(/^["'“‘`]+|["'”’`]+$/g, '')
    .replace(/^(?:the|a|an|new|column|col|columns|cols)\s+/i, '')
    .replace(/\s+(?:column|col|columns|cols)$/i, '')
    .replace(/[.,;:!?]+$/, '')
    .trim();
}

function splitNameList(segment) {
  return String(segment || '')
    .split(/\s*(?:,|\band\b|&)\s*/i)
    .map(cleanName)
    .filter((s) => s.length >= 1 && s.length <= 60);
}

function matchExistingColumn(name, columns) {
  const want = normKey(cleanName(name));
  if (!want) return null;
  const exact = columns.find((c) => normKey(c) === want);
  if (exact) return exact;
  return findColumnMentions(name, columns)[0]?.column || null;
}

/**
 * Split compound instructions ("delete column Notes, add column Status = Active and add total row")
 * into clause segments without breaking quoted strings or comma-separated column lists.
 */
function splitClauses(text) {
  const s = String(text || '').trim();
  const verbLookahead =
    /(?:\s*(?:;|then|\band\s+then\b)\s*|\s*(?:,|\band\b)\s+(?=(?:delete|remove|drop|add|create|insert|rename|update|set|change|replace|calculate|generate)\b)|\s+(?=(?:delete|remove|drop|add|create|insert|rename)\s+(?:a\s+|an\s+|the\s+|new\s+)?(?:columns?|cols?|rows?|records?|total\s+row|sum\s+row|duplicates?)\b))/gi;
  return s
    .split(verbLookahead)
    .map((part) => part.trim())
    .filter(Boolean);
}

/**
 * Parse a single or compound spreadsheet edit request into structured operations.
 * Returns null if the message does not look like a spreadsheet edit.
 */
export function parseSpreadsheetEditRequest(message, columns = [], types = []) {
  const text = String(message || '').trim();
  if (!text || !columns.length) return null;
  if (!SHEET_EDIT_SIGNAL.test(text)) return null;

  const ops = [];
  const clauses = splitClauses(text);
  const workingCols = [...columns];

  for (const clause of clauses) {
    // 1. Delete / remove / drop column(s)
    const delCol =
      clause.match(
        /\b(?:delete|remove|drop)\s+(?:the\s+)?(?:columns?|cols?)\s+(.+?)(?:\s+(?:from|in)\s+(?:the\s+|this\s+|that\s+)?(?:excel|sheet|spreadsheet|file|table|csv)\b|$)/i,
      ) ||
      clause.match(
        /\b(?:delete|remove|drop)\s+(?:the\s+)?(.+?)\s+(?:columns?|cols?)\b/i,
      );
    if (delCol && !/\brows?\b|\brecords?\b|\bduplicates?\b/i.test(clause)) {
      const names = splitNameList(delCol[1]);
      const resolved = [...new Set(names.map((n) => matchExistingColumn(n, columns)).filter(Boolean))];
      if (resolved.length) {
        ops.push({ kind: 'delete_columns', columns: resolved });
        continue;
      }
      // Fall back to scanning column mentions inside the delete clause
      const mentioned = [...new Set(findColumnMentions(delCol[1], columns).map((m) => m.column))];
      if (mentioned.length) {
        ops.push({ kind: 'delete_columns', columns: mentioned });
        continue;
      }
    }

    // 2. Rename column
    const renCol = clause.match(
      /\b(?:rename|change)\s+(?:the\s+)?(?:column|col)?\s*["'“]?([\p{L}\p{N} _-]{1,50}?)["'”]?\s+(?:to|as|into)\s+["'“]?([\p{L}\p{N} _-]{1,50}?)["'”]?\s*(?:$|[,.;])/iu,
    );
    if (renCol && /\b(?:rename|column|col)\b/i.test(clause)) {
      const from = matchExistingColumn(renCol[1], workingCols);
      const to = cleanName(renCol[2]);
      if (from && to) {
        ops.push({ kind: 'rename_column', from, to });
        const idx = workingCols.indexOf(from);
        if (idx >= 0) workingCols[idx] = to;
        continue;
      }
    }

    // 3. Total / sum row
    if (/\b(?:add|insert|create)\b/i.test(clause) && /\b(?:total|sum)\s+row\b|\btotals?\s+row\b/i.test(clause)) {
      const col = findColumnMentions(clause, columns)
        .filter((m) => types[m.index] === 'number')
        .map((m) => m.column);
      ops.push({ kind: 'total_row', columns: col });
      continue;
    }

    // 4. Formula column: Column A op Column B, OR Column A op Constant (e.g. Amount * 0.18)
    const formulaCol = clause.match(
      /\b(?:add|create|insert|make)\s+(?:a\s+)?(?:new\s+)?(?:column|col)\s+["'“]?([\p{L}\p{N} _-]{1,45}?)["'”]?\s*(?:=|as|equal(?:s)?\s+to|with\s+(?:formula)?)\s*([\p{L}\p{N} _.-]+?)\s*([*x×+\-/÷])\s*([\p{L}\p{N} _.-]+?)\s*(?:$|[,;]|\.(?:\s|$)|\s+(?:in|to|from)\b)/iu,
    );
    if (formulaCol) {
      const name = cleanName(formulaCol[1]);
      const op = { x: '*', '×': '*', '÷': '/' }[formulaCol[3]] || formulaCol[3];
      const leftCol = matchExistingColumn(formulaCol[2], workingCols);
      const rightCol = matchExistingColumn(formulaCol[4], workingCols);
      const leftNum = Number(String(formulaCol[2]).replace(/,/g, '').trim());
      const rightNum = Number(String(formulaCol[4]).replace(/,/g, '').trim());
      if (name && leftCol && rightCol) {
        ops.push({ kind: 'formula_column', name, left: leftCol, op, right: rightCol });
        workingCols.push(name);
        continue;
      }
      if (name && leftCol && Number.isFinite(rightNum) && String(formulaCol[4]).trim() !== '') {
        ops.push({ kind: 'formula_column', name, left: leftCol, op, rightConst: rightNum });
        workingCols.push(name);
        continue;
      }
      if (name && Number.isFinite(leftNum) && String(formulaCol[2]).trim() !== '' && rightCol) {
        ops.push({ kind: 'formula_column', name, leftConst: leftNum, op, right: rightCol });
        workingCols.push(name);
        continue;
      }
    }

    // 5. Add / create column with constant/default value (e.g., "add column Status = Active" or "create column Remarks with value Pending")
    const valCol = clause.match(
      /\b(?:add|create|insert|make)\s+(?:a\s+)?(?:new\s+)?(?:column|col)\s+["'“]?([\p{L}\p{N} _-]{1,45}?)["'”]?\s*(?:=|with\s+(?:default\s+)?value\s+|filled\s+with\s+|set\s+to\s+)\s*["'“]?([^"'”,;\n]{1,100})["'”]?/iu,
    );
    if (valCol) {
      const name = cleanName(valCol[1]);
      const rawVal = valCol[2].trim();
      if (name && !/[*×/÷]/.test(rawVal)) {
        ops.push({ kind: 'add_columns', columns: [{ name, defaultValue: rawVal }] });
        workingCols.push(name);
        continue;
      }
    }

    // 6. Add / create one or more blank columns ("add column Remarks", "create columns Dept, Manager, Notes")
    const blankCol =
      clause.match(
        /\b(?:add|create|insert|make)\s+(?:a\s+|an\s+)?(?:new\s+)?(?:columns?|cols?)\s+(?:named\s+|called\s+)?(.+?)(?:\s+(?:to|in|into|at)\s+(?:the\s+|this\s+|that\s+)?(?:excel|sheet|spreadsheet|file|table|end|start)\b|$)/i,
      ) ||
      clause.match(
        /\b(?:add|create|insert|make)\s+(?:a\s+|an\s+)?(?:new\s+)?["'“]?([\p{L}\p{N} _-]{1,45}?)["'”]?\s+(?:column|col)\b/iu,
      );
    if (blankCol && !/\brows?\b|\brecords?\b|\btotal\s+row\b/i.test(clause)) {
      const names = splitNameList(blankCol[1]).filter(
        (n) => !/^(?:excel|xlsx|sheet|spreadsheet|file|table|new)$/i.test(n),
      );
      if (names.length) {
        ops.push({
          kind: 'add_columns',
          columns: names.map((name) => ({ name, defaultValue: '' })),
        });
        workingCols.push(...names);
        continue;
      }
    }

    // 7. Delete duplicate rows
    if (/\b(?:delete|remove|drop)\s+(?:all\s+)?duplicates?(?:\s+rows?)?\b/i.test(clause)) {
      ops.push({ kind: 'delete_duplicates' });
      continue;
    }

    // 8. Delete rows by row number(s) ("delete row 5", "remove rows 2 to 4", "delete rows 3, 5")
    const delRowNums = clause.match(
      /\b(?:delete|remove|drop)\s+(?:the\s+)?(?:rows?|records?)\s+(\d+(?:\s*(?:to|-|–)\s*\d+|\s*(?:,|and)\s*\d+)*)\b/i,
    );
    if (delRowNums) {
      const rowNumbers = [];
      const range = delRowNums[1].match(/^(\d+)\s*(?:to|-|–)\s*(\d+)$/i);
      if (range) {
        const a = Number(range[1]);
        const b = Number(range[2]);
        for (let n = Math.min(a, b); n <= Math.max(a, b) && rowNumbers.length < 5000; n++) {
          rowNumbers.push(n);
        }
      } else {
        for (const m of delRowNums[1].matchAll(/\d+/g)) rowNumbers.push(Number(m[0]));
      }
      if (rowNumbers.length) {
        ops.push({ kind: 'delete_rows', rowNumbers });
        continue;
      }
    }

    // 9. Delete rows by condition ("delete rows where Status = Cancelled")
    if (/\b(?:delete|remove|drop)\s+(?:all\s+)?(?:the\s+)?(?:rows?|records?)\b/i.test(clause)) {
      const conditions = parseConditions(clause, columns, types);
      if (conditions.length) {
        ops.push({ kind: 'delete_rows', conditions });
        continue;
      }
    }

    // 10. Update cells by condition ("update Status to Paid where ID = 101", "set Qty to 10 where Item = Pen")
    const updCell = clause.match(
      /\b(?:update|set|change)\s+(?:the\s+)?(?:column\s+)?["'“]?([\p{L}\p{N} _-]{1,45}?)["'”]?\s+(?:to|=|as)\s+["'“]?([^"'”\n]{1,100}?)["'”]?\s+(?:where|when|for|if)\s+(.+)$/iu,
    );
    if (updCell) {
      const targetCol = matchExistingColumn(updCell[1], columns);
      const conditions = parseConditions(`where ${updCell[3]}`, columns, types);
      if (targetCol && conditions.length) {
        ops.push({
          kind: 'update_cells',
          column: targetCol,
          value: updCell[2].trim(),
          conditions,
        });
        continue;
      }
    }

    // 11. Add row with key=value pairs ("add row Name=John, Dept=IT, Salary=50000")
    const addRow = clause.match(
      /\b(?:add|insert|append)\s+(?:a\s+)?(?:new\s+)?(?:row|record)\s*(?::|with)?\s+(.+)$/i,
    );
    if (addRow && !/\btotal\b|\bsum\b/i.test(clause)) {
      const body = addRow[1].trim();
      const kvPairs = [...body.matchAll(/([\p{L}\p{N} _-]{1,40}?)\s*(?:=|:)\s*["'“]?([^,"'”;\n]+?)["'”]?(?=\s*(?:,|;|$))/gu)];
      if (kvPairs.length) {
        const record = {};
        for (const [, k, v] of kvPairs) {
          const col = matchExistingColumn(k, workingCols) || cleanName(k);
          if (col) record[col] = v.trim();
        }
        if (Object.keys(record).length) {
          ops.push({ kind: 'add_rows', rows: [record] });
          continue;
        }
      } else if (body.includes(',')) {
        const vals = body.split(',').map((v) => cleanName(v));
        if (vals.length >= 1) {
          const record = {};
          workingCols.forEach((c, i) => {
            if (i < vals.length) record[c] = vals[i];
          });
          ops.push({ kind: 'add_rows', rows: [record] });
          continue;
        }
      }
    }
  }

  if (ops.length === 1) return ops[0];
  if (ops.length > 1) return { kind: 'plan', operations: ops };
  // Clearly an edit request on the spreadsheet, let the LLM spreadsheet planner interpret it.
  return { kind: 'llm_plan', instruction: text };
}

/**
 * Pick which document is being edited (target) vs which attached documents are read-only
 * reference sources (e.g., "add point from this word to that pdf" → target=pdf, refs=[word]).
 */
export function selectEditTarget(message, docs) {
  const usable = (docs || []).filter((d) => !d.failed);
  if (!usable.length) return { target: null, references: [] };
  if (usable.length === 1) return { target: usable[0], references: [] };

  const text = String(message || '');
  const lower = text.toLowerCase();

  // Check explicit destination pattern: "... to/in/into (this/that/the) <doc/format>"
  const destMatches = [
    ...text.matchAll(
      /\b(?:to|into|in|on|inside)\s+(?:this|that|the)?\s*([a-z0-9._ -]{2,60}?\.(?:pdf|docx|doc|md|txt|html|pptx|xlsx|csv)|(?:pdf|word|docx|markdown|md|txt|pptx|excel|xlsx)(?:\s+(?:file|doc|document))?)\b/gi,
    ),
  ];
  for (const m of destMatches.reverse()) {
    const phrase = m[1].trim().toLowerCase();
    const byName = usable.find(
      (d) =>
        phrase.includes(d.name.toLowerCase()) ||
        phrase.includes(d.name.toLowerCase().replace(/\.[^.]+$/, '')),
    );
    if (byName) return { target: byName, references: usable.filter((d) => d.id !== byName.id) };
    const extWord = phrase.match(/\b(pdf|docx|word|md|markdown|txt|html|pptx|xlsx|excel|csv)\b/)?.[1];
    if (extWord) {
      const targetKind = FORMAT_KIND[extWord];
      const byKind =
        usable.find((d) => d.ext === `.${extWord}`) ||
        (targetKind ? usable.find((d) => d.kind === targetKind) : null);
      if (byKind) return { target: byKind, references: usable.filter((d) => d.id !== byKind.id) };
    }
  }

  // Check "edit/remove ... from (this/that/the) <doc/format>" (also tolerates "form" typo)
  const fromMatch = text.match(
    /\b(?:edit|modify|update|revise|remove\b[\s\S]{0,40}\b(?:from|form)|delete\b[\s\S]{0,40}\b(?:from|form))\s+(?:this|that|the)?\s*([a-z0-9._ -]{2,60}?\.(?:pdf|docx|doc|md|txt|html|pptx)|(?:pdf|word|docx|markdown|md|txt|pptx)(?:\s+(?:file|doc|document))?)\b/i,
  );
  if (fromMatch) {
    const phrase = fromMatch[1].trim().toLowerCase();
    const byName = usable.find(
      (d) =>
        phrase.includes(d.name.toLowerCase()) ||
        phrase.includes(d.name.toLowerCase().replace(/\.[^.]+$/, '')),
    );
    if (byName) return { target: byName, references: usable.filter((d) => d.id !== byName.id) };
    const extWord = phrase.match(/\b(pdf|docx|word|md|markdown|txt|html|pptx)\b/)?.[1];
    if (extWord) {
      const targetKind = FORMAT_KIND[extWord];
      const byKind =
        usable.find((d) => d.ext === `.${extWord}`) ||
        (targetKind ? usable.find((d) => d.kind === targetKind) : null);
      if (byKind) return { target: byKind, references: usable.filter((d) => d.id !== byKind.id) };
    }
  }

  // Fallback: match explicit filename anywhere
  const named = usable.find(
    (d) =>
      lower.includes(d.name.toLowerCase()) ||
      lower.includes(d.name.toLowerCase().replace(/\.[^.]+$/, '')),
  );
  if (named) return { target: named, references: usable.filter((d) => d.id !== named.id) };

  // Prefer non-spreadsheet textual docs if editing prose
  const textual = usable.find((d) => ['pdf', 'word', 'text'].includes(d.kind)) || usable[0];
  return { target: textual, references: usable.filter((d) => d.id !== textual.id) };
}

/**
 * Detect whether the user is asking to edit a non-spreadsheet uploaded document
 * (PDF, Word, Markdown, TXT, HTML, PPTX), including cross-document point transfers.
 */
export function parseDocumentEditRequest(message, docs) {
  const text = String(message || '').trim();
  const usable = (docs || []).filter((d) => !d.failed);
  if (!text || !usable.length) return null;

  const nonSheetDocs = usable.filter((d) => ['pdf', 'word', 'text'].includes(d.kind));
  if (!nonSheetDocs.length) return null;

  // Exclude pure questions or pure conversions/comparisons/translations
  if (/^\s*(?:who|what|why|how|when|where|which|can i|is there|are there)\b/i.test(text) && !/\b(?:edit|remove|delete|add|replace|update)\b/i.test(text))
    return null;
  if (/\b(?:compare|comparison|diff|vs\.?|versus|translate|translation)\b/i.test(text))
    return null;

  // 1. Explicit quoted replace "old" with "new" on ANY textual doc (PDF, Word, MD, TXT, HTML, PPTX)
  const rep = parseReplace(text);
  if (rep) {
    const { target, references } = selectEditTarget(text, nonSheetDocs);
    if (!target) return null;
    return {
      action: 'edit',
      edit: { kind: 'replace', ...rep },
      documents: [target.id],
      referenceDocuments: references.map((r) => r.id),
      output: explicitSaveFormat(text) || formatFromExt(target.ext),
    };
  }

  // 2. General edit verb + document/point/section target
  const explicitDocEdit =
    /\b(?:edit|modify|update|revise|rewrite)\s+(?:this|that|the)?\s*(?:pdf|word|docx|doc(?:ument)?|file|markdown|md|txt|text|ppt|pptx|presentation|section|paragraph|point|bullet)/i.test(
      text,
    ) ||
    /\b(?:remove|delete|drop|cut|omit)\s+(?:the\s+|this\s+|that\s+)?(?:point|points|bullet|bullets|item|line|paragraph|section|clause|heading|sentence|part|\d+(?:st|nd|rd|th)?\s+(?:point|bullet|item|line|paragraph|section))/i.test(
      text,
    ) ||
    /\b(?:add|insert|append|include|put|copy|move)\s+(?:a\s+|an\s+|the\s+|this\s+|that\s+|new\s+)?(?:point|points|bullet|bullets|item|line|paragraph|section|note|clause|heading|text|summary)\b[\s\S]{0,120}\b(?:to|into|in|inside|at|under|after|before)\b/i.test(
      text,
    ) ||
    (DOC_EDIT_VERB.test(text) &&
      DOC_EDIT_TARGET.test(text) &&
      !/^\s*(?:explain|summarize|summary|list|show|find|search|convert)\b/i.test(text));

  if (!explicitDocEdit) return null;

  // Avoid stealing pure file conversion ("convert this md file to pdf") when no content edit is asked
  if (
    /\bconvert\b/i.test(text) &&
    !/\b(?:edit|remove|delete|add|insert|replace|update|rewrite|modify|point|bullet|section|paragraph)\b/i.test(
      text,
    )
  ) {
    return null;
  }

  const { target, references } = selectEditTarget(text, usable);
  if (!target || !['pdf', 'word', 'text'].includes(target.kind)) return null;

  return {
    action: 'edit',
    edit: { kind: 'doc_edit', instruction: text },
    documents: [target.id],
    referenceDocuments: references.map((r) => r.id),
    output: explicitSaveFormat(text) || formatFromExt(target.ext),
  };
}

function explicitSaveFormat(text) {
  const m = String(text || '').match(
    /\b(?:save|export|download|output|generate|give(?:\s+me)?)\s+(?:it\s+|this\s+|that\s+)?(?:as|in|to|into)\s+(?:a\s+|an\s+)?(?:ms[ -]?)?(pdf|docx|word|md|markdown|txt|html|pptx|xlsx|csv)\b/i,
  );
  if (!m) return null;
  const f = m[1].toLowerCase();
  if (f === 'word') return 'docx';
  if (f === 'markdown') return 'md';
  return f;
}

function formatFromExt(ext) {
  const clean = String(ext || '').toLowerCase().replace(/^\./, '');
  if (['pdf', 'docx', 'md', 'txt', 'html', 'pptx'].includes(clean)) return clean;
  if (clean === 'doc') return 'docx';
  return 'pdf';
}

/**
 * Parse an explicit column list when creating a brand-new Excel workbook from scratch
 * (e.g. "generate new excel with columns Name, Department, Salary, Status").
 */
export function parseNewSpreadsheetRequest(message) {
  const text = String(message || '').trim();
  if (!/\b(?:excel|xlsx|spreadsheet|workbook|csv)\b/i.test(text)) return null;
  if (!/\b(?:create|generate|make|build|new|prepare|draft)\b/i.test(text)) return null;

  const colMatch =
    text.match(
      /\b(?:with\s+)?(?:columns?|cols?|headers?|fields?)\s*(?::|named|called|as|like)?\s+(.+?)(?:\s*(?:\.\s|;\s|\b(?:and\s+(?:add|save|include|with\s+\d+\s+rows?))\b|$))/i,
    ) ||
    text.match(/\bcreate\s+column(?:s)?\s+(.+?)(?:\s+in\s+(?:a\s+)?new\s+(?:excel|sheet|spreadsheet)\b|$)/i);

  if (!colMatch) return null;
  const columns = [...new Set(splitNameList(colMatch[1]).filter((c) => !/^(?:excel|xlsx|sheet|spreadsheet|file|new|columns?|cols?)$/i.test(c)))].slice(0, 20);
  if (!columns.length) return null;

  const titleMatch = text.match(
    /\b(?:for|named|called|titled|about)\s+["'“]?([\p{L}\p{N} _-]{2,60}?)["'”]?\s+(?:with\s+)?(?:columns?|cols?|headers?|fields?)\b/iu,
  );
  const title = titleMatch ? titleMatch[1].trim() : 'New Spreadsheet';
  const format = wantedFormat(text) === 'csv' ? 'csv' : 'xlsx';
  return { title, format, columns };
}

export const isSpreadsheetEditMessage = (message) => SHEET_EDIT_SIGNAL.test(String(message || ''));
