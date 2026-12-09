import React, { useMemo } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import { CheckCircle2 } from 'lucide-react';
import FileAgentLink from '../FileAgentLink.jsx';
import CodeBlockRenderer from './CodeBlockRenderer.jsx';
import { MarkdownTableWrapper } from './TableRenderer.jsx';
import { KATEX_OPTIONS } from './katexConfig.js';
import { normalizeMarkdownMath } from './latexNormalizer.js';
import { splitCitationTokens } from './responseParser.js';

const REMARK_PLUGINS = [
  remarkGfm,
  [remarkMath, { singleDollarTextMath: true }],
];

const REHYPE_PLUGINS = [
  [rehypeKatex, KATEX_OPTIONS],
];

function renderCitationChildren(children) {
  return React.Children.map(children, (child) => {
    if (typeof child !== 'string') return child;
    const parts = splitCitationTokens(child);
    if (parts.length === 1 && typeof parts[0] === 'string') return child;
    return parts.map((part, idx) => {
      if (typeof part === 'string') return part;
      if (part.type === 'citation') {
        return (
          <sup key={idx} className="ch-citation-badge" title={`Source ${part.index}`}>
            {part.index}
          </sup>
        );
      }
      return null;
    });
  });
}

function SafeMarkdownImage({ src, alt }) {
  if (!src) return null;
  const safe = /^(?:https?:\/\/|data:image\/|blob:|\/)/i.test(String(src).trim());
  if (!safe) return null;
  return (
    <figure className="my-3 overflow-hidden rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-surface-subtle)]">
      <img
        src={src}
        alt={alt || 'Generated visual'}
        loading="lazy"
        className="max-h-96 w-full object-contain bg-black/5"
      />
      {alt && (
        <figcaption className="border-t border-[var(--border-subtle)] px-3 py-1.5 text-[11px] text-[var(--text-muted)]">
          {alt}
        </figcaption>
      )}
    </figure>
  );
}

function TaskListCheckbox({ type, checked, node: _node, ...props }) {
  if (type !== 'checkbox') return <input type={type} {...props} />;
  return (
    <span
      aria-checked={Boolean(checked)}
      role="checkbox"
      className={`mr-1.5 inline-flex h-3.5 w-3.5 items-center justify-center rounded border align-middle ${
        checked
          ? 'border-[var(--accent-indigo)] bg-[var(--accent-indigo)] text-white keep-white'
          : 'border-[var(--border-strong)] bg-[var(--bg-surface)]'
      }`}
    >
      {checked && <CheckCircle2 size={10} />}
    </span>
  );
}

function FencedPre({ children, node: _node, ...props }) {
  const arr = React.Children.toArray(children);
  if (arr.length === 1 && React.isValidElement(arr[0])) {
    return React.cloneElement(arr[0], { isFencedBlock: true });
  }
  return <pre {...props}>{children}</pre>;
}

const MARKDOWN_COMPONENTS = {
  a: FileAgentLink,
  pre: FencedPre,
  code: CodeBlockRenderer,
  img: SafeMarkdownImage,
  input: TaskListCheckbox,
  table: MarkdownTableWrapper,
  p: ({ children }) => <p>{renderCitationChildren(children)}</p>,
  li: ({ children }) => <li>{renderCitationChildren(children)}</li>,
  h1: ({ children }) => <h1>{renderCitationChildren(children)}</h1>,
  h2: ({ children }) => <h2>{renderCitationChildren(children)}</h2>,
  h3: ({ children }) => <h3>{renderCitationChildren(children)}</h3>,
  h4: ({ children }) => <h4>{renderCitationChildren(children)}</h4>,
  h5: ({ children }) => <h5>{renderCitationChildren(children)}</h5>,
  h6: ({ children }) => <h6>{renderCitationChildren(children)}</h6>,
  blockquote: ({ children }) => <blockquote>{children}</blockquote>,
  del: ({ children }) => <del>{children}</del>,
};

/**
 * Unified Markdown + GFM + KaTeX + Shiki + Mermaid renderer.
 * - Raw HTML from models is never parsed (no rehype-raw) to prevent XSS.
 * - `remark-math` parses `$...$` and `$$...$$` before emphasis so subscripts (`Q_i K_j^T`)
 *   never break into italics.
 * - `rehype-katex` runs with `trust: false`, `throwOnError: false`, `strict: false`.
 */
function MarkdownRendererInner({ content = '', inline = false }) {
  const normalized = useMemo(() => normalizeMarkdownMath(content || ''), [content]);
  if (!normalized.trim()) return null;

  if (inline) {
    return (
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        rehypePlugins={REHYPE_PLUGINS}
        components={{
          ...MARKDOWN_COMPONENTS,
          p: ({ children }) => <>{renderCitationChildren(children)}</>,
        }}
      >
        {normalized}
      </ReactMarkdown>
    );
  }

  return (
    <ReactMarkdown
      remarkPlugins={REMARK_PLUGINS}
      rehypePlugins={REHYPE_PLUGINS}
      components={MARKDOWN_COMPONENTS}
    >
      {normalized}
    </ReactMarkdown>
  );
}

const MarkdownRenderer = React.memo(MarkdownRendererInner);
export default MarkdownRenderer;
