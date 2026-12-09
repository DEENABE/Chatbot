import React, { useMemo, useState } from 'react';
import { Check, ChevronDown, ChevronUp, ChevronsUpDown, Copy, Download } from 'lucide-react';
import {
  compareCells,
  formatCell,
  isNumericCell,
  tableToCsv,
  tableToTsv,
} from './markdownTables.js';
import { copyText } from '../utils/clipboard.js';
import MathRenderer from './renderer/MathRenderer.jsx';
import { splitInlineTokens } from './renderer/responseParser.js';

const INDEX_HEADER = /^(#|row|no\.?|s\.?no\.?)$/i;
const RICH_CELL_RE = /(?:\$[^$\n]+\$|\\\(.+?\\\)|`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*)/;

function renderFormattedCell(text) {
  const str = String(text ?? '');
  if (!str || !RICH_CELL_RE.test(str)) return str;

  const mathParts = splitInlineTokens(str);
  return mathParts.map((part, idx) => {
    if (typeof part === 'object') {
      if (part.type === 'inline-math') {
        return <MathRenderer key={idx} tex={part.tex} />;
      }
      if (part.type === 'citation') {
        return (
          <sup key={idx} className="ch-citation-badge" title={`Source ${part.index}`}>
            {part.index}
          </sup>
        );
      }
      return null;
    }

    // Inline code, bold, and italic inside prose chunks of a table cell
    const subParts = [];
    const inlineRe = /(`([^`\n]+)`|\*\*([^*\n]+)\*\*|\*([^*\n]+)\*)/g;
    let last = 0;
    let m;
    while ((m = inlineRe.exec(part)) !== null) {
      if (m.index > last) subParts.push(part.slice(last, m.index));
      if (m[2] !== undefined) {
        subParts.push(<code key={`${idx}-c-${m.index}`}>{m[2]}</code>);
      } else if (m[3] !== undefined) {
        subParts.push(<strong key={`${idx}-b-${m.index}`}>{m[3]}</strong>);
      } else if (m[4] !== undefined) {
        subParts.push(<em key={`${idx}-i-${m.index}`}>{m[4]}</em>);
      }
      last = m.index + m[0].length;
    }
    if (last < part.length) subParts.push(part.slice(last));
    return <React.Fragment key={idx}>{subParts}</React.Fragment>;
  });
}

function saveCsv(header, rows) {
  const blob = new Blob([tableToCsv(header, rows)], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `chanakya-table-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const toolButton =
  'inline-flex items-center gap-1 rounded-md px-2 py-1 text-[10.5px] font-medium text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)] cursor-pointer';

/**
 * Sortable, exportable data table styled with theme-aware semantic tokens.
 */
export default function DataTable({ header, rows, accent = 'var(--accent-indigo)' }) {
  const [sort, setSort] = useState(null);
  const [copied, setCopied] = useState(false);

  const numericColumns = useMemo(
    () =>
      header.map((_, column) => {
        const values = rows.map((row) => row[column]).filter((value) => value !== '');
        return values.length > 0 && values.filter(isNumericCell).length / values.length >= 0.8;
      }),
    [header, rows],
  );

  const visibleRows = useMemo(() => {
    if (!sort) return rows;
    const factor = sort.direction === 'asc' ? 1 : -1;
    return [...rows].sort((a, b) => {
      const aBlank = String(a[sort.column] ?? '') === '';
      const bBlank = String(b[sort.column] ?? '') === '';
      if (aBlank !== bBlank) return aBlank ? 1 : -1;
      return factor * compareCells(a[sort.column], b[sort.column]);
    });
  }, [rows, sort]);

  const toggleSort = (column) =>
    setSort((current) => {
      if (!current || current.column !== column) return { column, direction: 'asc' };
      if (current.direction === 'asc') return { column, direction: 'desc' };
      return null;
    });

  const copyTable = async () => {
    const ok = await copyText(tableToTsv(header, visibleRows));
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }
  };

  return (
    <div
      className="my-3 overflow-hidden rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-surface)] shadow-xs"
      role="region"
      aria-label={`Table with ${rows.length} rows`}
    >
      <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-3 py-1.5">
        <span className="text-[10.5px] font-medium text-[var(--text-muted)]">
          {rows.length} row{rows.length === 1 ? '' : 's'} · {header.length} column
          {header.length === 1 ? '' : 's'}
        </span>
        <div className="flex items-center gap-0.5">
          <button type="button" onClick={copyTable} className={toolButton} aria-label="Copy table">
            {copied ? (
              <Check size={11} className="text-[var(--status-success)]" />
            ) : (
              <Copy size={11} />
            )}
            {copied ? 'Copied' : 'Copy'}
          </button>
          <button
            type="button"
            onClick={() => saveCsv(header, visibleRows)}
            className={toolButton}
            aria-label="Download table as CSV"
          >
            <Download size={11} />
            CSV
          </button>
        </div>
      </div>

      <div className="max-h-[380px] overflow-auto">
        <table className="w-full border-collapse text-[11.5px] leading-4">
          <thead>
            <tr>
              {header.map((title, column) => {
                const isIndex = column === 0 && INDEX_HEADER.test(title);
                const active = sort?.column === column;
                const Icon = !active
                  ? ChevronsUpDown
                  : sort.direction === 'asc'
                    ? ChevronUp
                    : ChevronDown;
                return (
                  <th
                    key={column}
                    scope="col"
                    aria-sort={
                      active ? (sort.direction === 'asc' ? 'ascending' : 'descending') : 'none'
                    }
                    className={`sticky top-0 z-10 border-b border-[var(--border-default)] bg-[var(--bg-surface-elevated)] p-0 align-bottom text-[10px] font-bold uppercase tracking-wider text-[var(--text-muted)] ${
                      numericColumns[column] ? 'text-right' : 'text-left'
                    }`}
                    style={active ? { borderBottomColor: accent } : undefined}
                  >
                    <button
                      type="button"
                      onClick={() => toggleSort(column)}
                      title={`Sort by ${title}`}
                      className={`flex w-full items-end gap-1 px-2.5 py-2 transition-colors hover:text-[var(--text-primary)] cursor-pointer ${
                        numericColumns[column] ? 'justify-end text-right' : 'justify-start text-left'
                      } ${isIndex ? 'min-w-[2rem]' : 'min-w-[3.5rem]'}`}
                      style={active ? { color: accent } : undefined}
                    >
                      <span className="max-w-[160px] break-words leading-3.5">
                        {renderFormattedCell(title)}
                      </span>
                      <Icon size={10} className={`shrink-0 ${active ? '' : 'opacity-40'}`} />
                    </button>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {visibleRows.map((row, rowIndex) => (
              <tr
                key={rowIndex}
                className="transition-colors even:bg-[var(--bg-surface-subtle)] hover:bg-[var(--bg-surface-hover)]"
              >
                {row.map((cell, column) => {
                  const isIndex = column === 0 && INDEX_HEADER.test(header[0]);
                  const shown = isIndex
                    ? cell
                    : formatCell(header[column], cell, numericColumns[column]);
                  const hasRich = !isIndex && !numericColumns[column] && RICH_CELL_RE.test(String(shown));
                  return (
                    <td
                      key={column}
                      className={`${hasRich ? 'whitespace-normal' : 'whitespace-nowrap'} border-b border-[var(--border-subtle)] px-2.5 py-1.5 ${
                        isIndex
                          ? 'text-[var(--text-faint)] tabular-nums'
                          : numericColumns[column]
                            ? 'text-right tabular-nums text-[var(--text-primary)] font-medium'
                            : 'text-left text-[var(--text-secondary)]'
                      }`}
                    >
                      {isIndex || numericColumns[column] ? (
                        shown
                      ) : hasRich ? (
                        <span className="block max-w-[340px] leading-5">
                          {renderFormattedCell(shown)}
                        </span>
                      ) : (
                        <span className="block max-w-[260px] truncate" title={String(cell)}>
                          {shown === '' ? (
                            <span className="text-[var(--text-faint)]">—</span>
                          ) : (
                            shown
                          )}
                        </span>
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
