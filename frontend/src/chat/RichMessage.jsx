import React, { useMemo } from 'react';
import ReactMarkdown from 'react-markdown';
import DataTable from './DataTable.jsx';
import { splitMarkdownTables } from './markdownTables.js';
import { splitChartBlocks } from './chatCharts.js';
import ChatChart, { ChartPending } from './ChatChart.jsx';
import FileAgentLink from './FileAgentLink.jsx';

// File-agent downloads and folder-plan buttons arrive as #chanakya-… links.
const MARKDOWN_COMPONENTS = { a: FileAgentLink };

/**
 * Assistant message body: normal markdown for text, a real data table for any
 * markdown table (react-markdown alone renders those as run-on text), and an
 * inline chart for any ```chart block.
 */
export default function RichMessage({ content, accent }) {
  const segments = useMemo(
    () =>
      splitChartBlocks(content || '').flatMap((part) =>
        part.type === 'text' ? splitMarkdownTables(part.text) : [part],
      ),
    [content],
  );
  return (
    <>
      {segments.map((segment, index) => {
        if (segment.type === 'chart') return <ChatChart key={index} chart={segment.chart} />;
        if (segment.type === 'chart-pending') return <ChartPending key={index} />;
        if (segment.type === 'table') {
          return (
            <DataTable key={index} header={segment.header} rows={segment.rows} accent={accent} />
          );
        }
        return segment.text.trim() ? (
          <ReactMarkdown key={index} components={MARKDOWN_COMPONENTS}>
            {segment.text}
          </ReactMarkdown>
        ) : null;
      })}
    </>
  );
}
