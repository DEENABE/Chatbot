import { OrgDataError, configError } from './errors.js';

/**
 * One SQL text, written once with named parameters (`:employeeId`, `:fromDate`), runs on all four
 * databases: each driver wants its own placeholder style, so the names are rewritten here instead of
 * asking the administrator to write four versions of every query.
 *
 *   SQL Server  :name -> @name   (values passed by name)
 *   PostgreSQL  :name -> $1, $2  (a repeated name reuses its number)
 *   MySQL       :name -> ?       (one value per occurrence)
 *   Oracle      :name -> :name   (native named binds)
 *
 * Values are always sent as bound parameters, never pasted into the SQL text, so nothing a person
 * types in chat can change the statement.
 */

export const DIALECTS = ['mssql', 'mysql', 'postgres', 'oracle'];

const IDENT_START = /[A-Za-z_]/;
const IDENT_PART = /[A-Za-z0-9_]/;

/** Splits SQL into code, string/quoted-identifier and comment segments, so parameters and keywords are only looked for in code. */
export function sqlSegments(sql) {
  const text = String(sql ?? '');
  const segments = [];
  let code = '';
  let i = 0;
  const flush = () => {
    if (code) segments.push({ type: 'code', text: code });
    code = '';
  };
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === '-' && next === '-') {
      flush();
      const end = text.indexOf('\n', i);
      const stop = end === -1 ? text.length : end;
      segments.push({ type: 'comment', text: text.slice(i, stop) });
      i = stop;
      continue;
    }
    if (ch === '/' && next === '*') {
      flush();
      const end = text.indexOf('*/', i + 2);
      const stop = end === -1 ? text.length : end + 2;
      segments.push({ type: 'comment', text: text.slice(i, stop) });
      i = stop;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`' || ch === '[') {
      flush();
      const close = ch === '[' ? ']' : ch;
      let j = i + 1;
      while (j < text.length) {
        if (ch === "'" && text[j] === '\\') {
          j += 2; // MySQL backslash escape; harmless elsewhere (a literal backslash is never followed by a quote that closes nothing)
          continue;
        }
        if (text[j] === close) {
          if (text[j + 1] === close) {
            j += 2; // doubled quote/bracket is an escape
            continue;
          }
          break;
        }
        j++;
      }
      const stop = Math.min(j + 1, text.length);
      segments.push({ type: ch === "'" ? 'string' : 'identifier', text: text.slice(i, stop) });
      i = stop;
      continue;
    }
    code += ch;
    i++;
  }
  flush();
  return segments;
}

/**
 * Rewrites `:name` parameters for `dialect`. Every parameter the SQL uses must be present in
 * `params` (undefined is refused: it would bind as NULL and silently match nothing); extra entries
 * are ignored, so one parameter object can serve every query.
 * @returns {{ text: string, values: Array|Object, used: string[] }}
 */
export function compileNamedSql(sql, params = {}, dialect) {
  if (!DIALECTS.includes(dialect)) throw configError(`unsupported database type "${dialect}".`);
  const positional = [];
  const named = {};
  const pgIndex = new Map();
  const used = new Set();
  let out = '';
  for (const segment of sqlSegments(sql)) {
    if (segment.type !== 'code') {
      out += segment.text;
      continue;
    }
    const text = segment.text;
    let i = 0;
    while (i < text.length) {
      const ch = text[i];
      if (ch === ':' && text[i + 1] === ':') {
        out += '::'; // PostgreSQL cast, e.g. :fromDate::date keeps the cast after the parameter
        i += 2;
        continue;
      }
      if (ch === ':' && IDENT_START.test(text[i + 1] || '')) {
        let j = i + 1;
        while (j < text.length && IDENT_PART.test(text[j])) j++;
        const name = text.slice(i + 1, j);
        if (!Object.hasOwn(params, name) || params[name] === undefined)
          throw new OrgDataError(`The query uses :${name}, which has no value.`, {
            status: 500,
            code: 'ORG_CONFIG',
          });
        const value = params[name];
        used.add(name);
        if (dialect === 'postgres') {
          if (!pgIndex.has(name)) {
            positional.push(value);
            pgIndex.set(name, positional.length);
          }
          out += `$${pgIndex.get(name)}`;
        } else if (dialect === 'mysql') {
          positional.push(value);
          out += '?';
        } else {
          named[name] = value;
          out += dialect === 'mssql' ? `@${name}` : `:${name}`;
        }
        i = j;
        continue;
      }
      out += ch;
      i++;
    }
  }
  return {
    text: out,
    values: dialect === 'postgres' || dialect === 'mysql' ? positional : named,
    used: [...used],
  };
}

// Statements that start with these are already refused by the first-word check; this catches them
// hidden inside a read (a data-modifying CTE, SELECT ... INTO, SELECT ... FOR UPDATE, file access).
// Word boundaries keep column names such as update_date or created_at allowed.
const WRITE_WORDS =
  /\b(?:insert|update|delete|merge|drop|alter|create|truncate|grant|revoke|into|openrowset|opendatasource|xp_cmdshell|load_file|outfile|dumpfile)\b/i;

/**
 * The chatbot only ever reads. The organization database account should be read-only as well (see
 * docs/ORG_DATA.md); this check is the second wall, applied to every configured query when the
 * config loads, so a mistake in the config fails at startup rather than on someone's data.
 */
export function assertReadOnlySql(sql, { allowProcedure = false, where = 'query' } = {}) {
  const code = sqlSegments(sql)
    .filter((s) => s.type === 'code')
    .map((s) => s.text)
    .join(' ')
    .trim()
    .replace(/;\s*$/, '');
  if (!code) throw configError(`${where} is empty.`);
  if (code.includes(';')) throw configError(`${where} must be a single statement.`);
  const first = code.match(/^\(*\s*([A-Za-z]+)/)?.[1]?.toLowerCase();
  const isProcedure = ['exec', 'execute', 'call'].includes(first);
  if (isProcedure && !allowProcedure)
    throw configError(`${where} calls a procedure; set "allowProcedure": true for it.`);
  if (!isProcedure && first !== 'select' && first !== 'with')
    throw configError(`${where} must start with SELECT or WITH.`);
  if (!isProcedure && WRITE_WORDS.test(code))
    throw configError(`${where} contains a statement that changes data; only reads are allowed.`);
  return true;
}
