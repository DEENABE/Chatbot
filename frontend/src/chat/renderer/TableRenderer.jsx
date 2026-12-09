import React from 'react';
import DataTable from '../DataTable.jsx';

/**
 * TableRenderer: wraps Chanakya's sortable, CSV/TSV-exportable DataTable
 * (which supports inline KaTeX math and Markdown formatting inside cells)
 * and provides a responsive wrapper for standard GFM HTML tables inside nested blocks.
 */
export default function TableRenderer({ header, rows, aligns, accent }) {
  return <DataTable header={header} rows={rows} aligns={aligns} accent={accent} />;
}

export function MarkdownTableWrapper({ children }) {
  return (
    <div className="ch-gfm-table-wrap my-3 overflow-x-auto rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-surface)]">
      <table className="ch-gfm-table w-full border-collapse text-[12.5px] leading-5">
        {children}
      </table>
    </div>
  );
}
