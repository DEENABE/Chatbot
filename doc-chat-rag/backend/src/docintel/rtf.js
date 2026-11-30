/**
 * Minimal, safe RTF reader: walks the control-word stream, keeps visible text,
 * paragraph breaks and table rows, and drops everything else (fonts, colours,
 * pictures, embedded objects, fields' instructions). Nothing in the file is executed.
 *
 * @returns {{ text: string, rows: string[][][] }} rows: one array per table, of rows of cell texts
 */

// Destinations whose content is never visible text.
const SKIP = new Set([
  'fonttbl', 'colortbl', 'stylesheet', 'info', 'pict', 'object', 'objdata', 'header', 'footer',
  'headerl', 'headerr', 'headerf', 'footerl', 'footerr', 'footerf', 'fldinst', 'themedata',
  'colorschememapping', 'datastore', 'latentstyles', 'listtable', 'listoverridetable', 'rsidtbl',
  'generator', 'xmlnstbl', 'mmathPr', 'filetbl', 'revtbl', 'pgdsctbl', 'bkmkstart', 'bkmkend',
]);

const CP1252 = new TextDecoder('windows-1252');

export function rtfToText(source) {
  const s = String(source);
  if (!/^\s*\{\\rtf/.test(s)) throw new Error('Not an RTF document.');
  let out = '';
  const stack = [];
  let skip = false;
  let uc = 1; // characters to skip after \uN
  let pendingSkip = 0;
  let row = null;
  let cell = '';
  const tables = [];
  let currentTable = null;
  const emit = (t) => {
    if (skip) return;
    if (pendingSkip > 0) {
      const drop = Math.min(pendingSkip, t.length);
      pendingSkip -= drop;
      t = t.slice(drop);
    }
    if (!t) return;
    if (row) cell += t;
    else out += t;
  };
  for (let i = 0; i < s.length && i < 50_000_000; i++) {
    const ch = s[i];
    if (ch === '{') {
      stack.push({ skip, uc });
      continue;
    }
    if (ch === '}') {
      const prev = stack.pop();
      if (prev) ({ skip, uc } = prev);
      continue;
    }
    if (ch === '\\') {
      const next = s[i + 1];
      if (next === '\\' || next === '{' || next === '}') {
        emit(next);
        i++;
        continue;
      }
      if (next === "'") {
        const hex = s.slice(i + 2, i + 4);
        emit(CP1252.decode(Uint8Array.of(parseInt(hex, 16) || 0x3f)));
        i += 3;
        continue;
      }
      if (next === '*') {
        skip = true; // unknown optional destination
        i++;
        continue;
      }
      if (next === '~') {
        emit(' ');
        i++;
        continue;
      }
      if (next === '-' || next === '_') {
        if (next === '_') emit('-');
        i++;
        continue;
      }
      const m = s.slice(i + 1, i + 40).match(/^([a-zA-Z]{1,32})(-?\d{1,10})? ?/);
      if (!m) {
        i++;
        continue;
      }
      i += m[0].length;
      const word = m[1];
      const arg = m[2] === undefined ? null : Number(m[2]);
      if (SKIP.has(word)) skip = true;
      else if (word === 'par' || word === 'line' || word === 'sect' || word === 'page') {
        if (row) cell += ' ';
        else emit('\n');
      } else if (word === 'tab') emit('\t');
      else if (word === 'uc' && arg !== null) uc = arg;
      else if (word === 'u' && arg !== null) {
        emit(String.fromCharCode(arg < 0 ? arg + 65536 : arg));
        pendingSkip = uc;
      } else if (word === 'trowd') {
        if (!row) row = [];
        if (!currentTable) {
          currentTable = [];
          tables.push(currentTable);
        }
      } else if (word === 'cell') {
        if (!row) row = [];
        row.push(cell.trim());
        cell = '';
      } else if (word === 'row') {
        if (row) {
          if (cell.trim()) row.push(cell.trim());
          if (!currentTable) {
            currentTable = [];
            tables.push(currentTable);
          }
          currentTable.push(row);
          out += `${row.join('\t')}\n`;
        }
        row = null;
        cell = '';
      } else if (word === 'pard' && !row) {
        currentTable = null;
      } else if (word === 'emdash') emit('—');
      else if (word === 'endash') emit('–');
      else if (word === 'bullet') emit('•');
      else if (word === 'lquote') emit('‘');
      else if (word === 'rquote') emit('’');
      else if (word === 'ldblquote') emit('“');
      else if (word === 'rdblquote') emit('”');
      continue;
    }
    if (ch === '\r' || ch === '\n') continue;
    emit(ch);
  }
  return {
    text: out
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim(),
    rows: tables.filter((t) => t.length),
  };
}
