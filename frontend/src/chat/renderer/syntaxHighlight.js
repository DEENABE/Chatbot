/**
 * Pure-JS lightweight syntax tokenizer (XSS-safe: returns token arrays, never HTML strings).
 * Supports JS/TS/JSX/TSX, Python, JSON, SQL, Bash/PowerShell, HTML/XML, CSS, Go/Rust/Java/C/C++, YAML, Diff.
 */

const KEYWORDS = new Set([
  'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger',
  'default', 'delete', 'do', 'else', 'enum', 'export', 'extends', 'false', 'finally',
  'for', 'from', 'function', 'if', 'implements', 'import', 'in', 'instanceof', 'interface',
  'let', 'new', 'null', 'of', 'package', 'private', 'protected', 'public', 'return',
  'static', 'super', 'switch', 'this', 'throw', 'true', 'try', 'typeof', 'undefined',
  'var', 'void', 'while', 'with', 'yield',
  // Python / Rust / Go / Java / C#
  'def', 'elif', 'except', 'lambda', 'None', 'True', 'False', 'pass', 'raise', 'global',
  'nonlocal', 'assert', 'and', 'or', 'not', 'is', 'as',
  'fn', 'mut', 'pub', 'struct', 'impl', 'trait', 'match', 'use', 'mod', 'crate', 'where',
  'func', 'go', 'defer', 'chan', 'select', 'range', 'type', 'map',
  'final', 'abstract', 'synchronized', 'volatile', 'throws', 'namespace', 'using', 'override',
  // SQL
  'SELECT', 'FROM', 'WHERE', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'ON', 'GROUP',
  'BY', 'ORDER', 'HAVING', 'LIMIT', 'OFFSET', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET',
  'DELETE', 'CREATE', 'TABLE', 'ALTER', 'DROP', 'INDEX', 'AND', 'OR', 'NOT', 'NULL', 'AS',
  'DISTINCT', 'COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END',
  // Shell
  'echo', 'exit', 'export', 'fi', 'then', 'elif', 'done', 'esac', 'local', 'readonly',
]);

const TYPES = new Set([
  'Array', 'Boolean', 'Date', 'Error', 'Map', 'Number', 'Object', 'Promise', 'RegExp',
  'Set', 'String', 'Symbol', 'Record', 'Partial', 'Readonly', 'unknown', 'never', 'any',
  'string', 'number', 'boolean', 'int', 'float', 'str', 'bool', 'list', 'dict', 'tuple',
  'Option', 'Result', 'Vec', 'String', 'usize', 'i32', 'i64', 'u32', 'u64', 'f64',
  'VARCHAR', 'INT', 'INTEGER', 'TEXT', 'BOOLEAN', 'TIMESTAMP', 'JSONB',
]);

function normalizeLang(lang = '') {
  const l = String(lang || '').trim().toLowerCase();
  if (['js', 'jsx', 'mjs', 'cjs', 'javascript'].includes(l)) return 'js';
  if (['ts', 'tsx', 'typescript'].includes(l)) return 'js';
  if (['py', 'python'].includes(l)) return 'python';
  if (['json', 'jsonc', 'json5'].includes(l)) return 'json';
  if (['sql', 'postgres', 'sqlite', 'mysql'].includes(l)) return 'sql';
  if (['sh', 'bash', 'zsh', 'shell', 'ps1', 'powershell', 'cmd', 'bat'].includes(l)) return 'shell';
  if (['html', 'xml', 'svg'].includes(l)) return 'html';
  if (['css', 'scss', 'less'].includes(l)) return 'css';
  if (['yaml', 'yml'].includes(l)) return 'yaml';
  if (['diff', 'patch'].includes(l)) return 'diff';
  return l || 'plain';
}

function tokenizeLineDiff(code) {
  const tokens = [];
  const lines = code.split('\n');
  lines.forEach((line, idx) => {
    const suffix = idx < lines.length - 1 ? '\n' : '';
    if (line.startsWith('+') && !line.startsWith('+++')) {
      tokens.push({ type: 'added', value: line + suffix });
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      tokens.push({ type: 'removed', value: line + suffix });
    } else if (line.startsWith('@@') || line.startsWith('diff ') || line.startsWith('index ')) {
      tokens.push({ type: 'keyword', value: line + suffix });
    } else {
      tokens.push({ type: 'plain', value: line + suffix });
    }
  });
  return tokens;
}

export function tokenizeCode(code = '', language = '') {
  const text = String(code ?? '');
  if (!text) return [];
  const lang = normalizeLang(language);
  if (lang === 'diff') return tokenizeLineDiff(text);

  const tokens = [];
  let i = 0;
  const len = text.length;

  const push = (type, value) => {
    if (!value) return;
    const last = tokens[tokens.length - 1];
    if (last && last.type === type) {
      last.value += value;
    } else {
      tokens.push({ type, value });
    }
  };

  while (i < len) {
    const ch = text[i];
    const next = text[i + 1];

    // Comments
    if ((lang !== 'python' && lang !== 'shell' && lang !== 'yaml') && ch === '/' && next === '/') {
      const end = text.indexOf('\n', i);
      const slice = end === -1 ? text.slice(i) : text.slice(i, end);
      push('comment', slice);
      i += slice.length;
      continue;
    }
    if ((lang !== 'python' && lang !== 'shell' && lang !== 'yaml') && ch === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      const slice = end === -1 ? text.slice(i) : text.slice(i, end + 2);
      push('comment', slice);
      i += slice.length;
      continue;
    }
    if ((lang === 'python' || lang === 'shell' || lang === 'yaml') && ch === '#') {
      const end = text.indexOf('\n', i);
      const slice = end === -1 ? text.slice(i) : text.slice(i, end);
      push('comment', slice);
      i += slice.length;
      continue;
    }
    if (lang === 'sql' && ch === '-' && next === '-') {
      const end = text.indexOf('\n', i);
      const slice = end === -1 ? text.slice(i) : text.slice(i, end);
      push('comment', slice);
      i += slice.length;
      continue;
    }
    if (lang === 'html' && text.startsWith('<!--', i)) {
      const end = text.indexOf('-->', i + 4);
      const slice = end === -1 ? text.slice(i) : text.slice(i, end + 3);
      push('comment', slice);
      i += slice.length;
      continue;
    }

    // Strings
    if (ch === '"' || ch === "'" || ch === '`') {
      let j = i + 1;
      const isTriple =
        lang === 'python' && text[j] === ch && text[j + 1] === ch;
      if (isTriple) {
        const end = text.indexOf(ch + ch + ch, i + 3);
        const slice = end === -1 ? text.slice(i) : text.slice(i, end + 3);
        push('string', slice);
        i += slice.length;
        continue;
      }
      while (j < len) {
        if (text[j] === '\\') {
          j += 2;
          continue;
        }
        if (text[j] === ch || (ch !== '`' && text[j] === '\n')) {
          if (text[j] === ch) j += 1;
          break;
        }
        j += 1;
      }
      const slice = text.slice(i, j);
      // JSON property detection: "key":
      if (lang === 'json' && ch === '"') {
        let k = j;
        while (k < len && (text[k] === ' ' || text[k] === '\t')) k += 1;
        if (text[k] === ':') {
          push('property', slice);
          i = j;
          continue;
        }
      }
      push('string', slice);
      i = j;
      continue;
    }

    // HTML/JSX tag names
    if (lang === 'html' && ch === '<') {
      const tagMatch = /^<\/?[A-Za-z][\w:-]*/.exec(text.slice(i));
      if (tagMatch) {
        push('punctuation', tagMatch[0].startsWith('</') ? '</' : '<');
        push('keyword', tagMatch[0].replace(/^<\/?/, ''));
        i += tagMatch[0].length;
        continue;
      }
    }

    // Numbers
    if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z_$]/.test(text[i - 1]))) {
      const numMatch = /^(?:0x[0-9a-fA-F_]+|0b[01_]+|\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?\d+)?)/.exec(
        text.slice(i),
      );
      if (numMatch) {
        push('number', numMatch[0]);
        i += numMatch[0].length;
        continue;
      }
    }

    // Identifiers & keywords
    if (/[A-Za-z_$]/.test(ch)) {
      const idMatch = /^[A-Za-z_$][\w$]*/.exec(text.slice(i));
      if (idMatch) {
        const word = idMatch[0];
        const after = text[i + word.length];
        if (lang === 'yaml' && after === ':') {
          push('property', word);
        } else if (KEYWORDS.has(word) || (lang === 'sql' && KEYWORDS.has(word.toUpperCase()))) {
          push('keyword', word);
        } else if (TYPES.has(word) || (/^[A-Z][A-Za-z0-9]+$/.test(word) && after !== '(')) {
          push('type', word);
        } else if (after === '(') {
          push('function', word);
        } else {
          push('plain', word);
        }
        i += word.length;
        continue;
      }
    }

    // Operators & punctuation
    if (/[=+\-*/%<>!&|^~?:]/.test(ch)) {
      push('operator', ch);
      i += 1;
      continue;
    }
    if (/[()[\]{}.,;]/.test(ch)) {
      push('punctuation', ch);
      i += 1;
      continue;
    }

    push('plain', ch);
    i += 1;
  }

  return tokens;
}
