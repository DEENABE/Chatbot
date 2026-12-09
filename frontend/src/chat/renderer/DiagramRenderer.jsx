import React, { useEffect, useId, useState } from 'react';
import { AlertCircle, Check, Code2, Copy, GitBranch } from 'lucide-react';
import { copyText } from '../../utils/clipboard.js';

let mermaidModulePromise = null;
let lastInitializedTheme = null;

async function loadMermaid(isDark) {
  if (!mermaidModulePromise) {
    mermaidModulePromise = import('mermaid').then((m) => m.default || m);
  }
  const mermaid = await mermaidModulePromise;
  const targetTheme = isDark ? 'dark' : 'default';
  if (lastInitializedTheme !== targetTheme) {
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      suppressErrorRendering: true,
      theme: targetTheme,
      fontFamily: 'var(--font-sans)',
      flowchart: { htmlLabels: false, useMaxWidth: true },
      sequence: { useMaxWidth: true },
    });
    lastInitializedTheme = targetTheme;
  }
  return mermaid;
}

function detectDarkTheme() {
  if (typeof document === 'undefined') return true;
  if (document.documentElement.dataset.theme === 'light') return false;
  if (document.documentElement.dataset.theme === 'dark') return true;
  if (document.querySelector('.theme-light')) return false;
  if (document.querySelector('.theme-dark')) return true;
  return !document.documentElement.classList.contains('theme-light');
}

/**
 * Streaming placeholder for an unclosed ```mermaid fence so Mermaid does not
 * throw parse errors on incomplete diagrams while tokens are still arriving.
 */
export function DiagramPending() {
  return (
    <div
      className="ch-diagram-card my-3 flex items-center gap-2 px-3.5 py-3 text-xs text-[var(--text-muted)]"
      role="status"
    >
      <GitBranch size={13} className="shrink-0 animate-pulse text-[var(--accent-indigo)]" />
      <span>Rendering diagram…</span>
    </div>
  );
}

/**
 * Offline, XSS-safe Mermaid diagram renderer (`securityLevel: 'strict'`) with
 * automatic dark/light theme updates, Diagram/Source toggle, and 1-click Copy.
 */
function DiagramRendererInner({ source = '' }) {
  const reactId = useId();
  const [isDark, setIsDark] = useState(detectDarkTheme);
  const [svg, setSvg] = useState('');
  const [error, setError] = useState('');
  const [showSource, setShowSource] = useState(false);
  const [copied, setCopied] = useState(false);

  const cleanSource = String(source || '').trim();

  // Keep Mermaid theme synchronized with Chanakya's dark/light theme toggle.
  useEffect(() => {
    if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') {
      return undefined;
    }
    const update = () => setIsDark(detectDarkTheme());
    const observer = new MutationObserver(update);
    observer.observe(document.documentElement, {
      attributes: true,
      subtree: true,
      attributeFilter: ['class', 'data-theme'],
    });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!cleanSource) {
      setSvg('');
      setError('');
      return undefined;
    }

    let cancelled = false;
    const renderId = `ch-mermaid-${reactId.replace(/[^a-zA-Z0-9_-]/g, '')}-${Date.now()}`;

    (async () => {
      try {
        const mermaid = await loadMermaid(isDark);
        const result = await mermaid.render(renderId, cleanSource);
        if (!cancelled) {
          setSvg(result?.svg || '');
          setError('');
        }
      } catch (err) {
        // Clean up any stray temp element Mermaid may have attached to body
        if (typeof document !== 'undefined') {
          document.getElementById(`d${renderId}`)?.remove();
          document.getElementById(renderId)?.remove();
        }
        if (!cancelled) {
          setSvg('');
          setError(String(err?.message || 'Could not parse Mermaid diagram.').split('\n')[0]);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [cleanSource, isDark, reactId]);

  if (!cleanSource) return null;

  const handleCopy = async () => {
    const ok = await copyText(cleanSource);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    }
  };

  return (
    <div className="ch-diagram-card my-3 overflow-hidden rounded-[var(--radius-md)]">
      <div className="code-block-header flex items-center justify-between gap-2 px-3 py-1.5 text-[11px]">
        <span className="inline-flex items-center gap-1.5 font-mono font-semibold uppercase tracking-wider text-[var(--text-muted)]">
          <GitBranch size={11} className="text-[var(--accent-indigo)]" />
          Mermaid
        </span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setShowSource((v) => !v)}
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--text-muted)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)] transition-colors cursor-pointer"
            title={showSource ? 'Show diagram' : 'Show Mermaid source'}
          >
            <Code2 size={11} />
            <span>{showSource ? 'Diagram' : 'Source'}</span>
          </button>
          <button
            type="button"
            onClick={handleCopy}
            className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[10.5px] font-medium text-[var(--text-muted)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)] transition-colors cursor-pointer"
            title="Copy Mermaid source"
          >
            {copied ? (
              <>
                <Check size={12} className="text-[var(--status-success)]" />
                <span className="text-[var(--status-success)]">Copied</span>
              </>
            ) : (
              <>
                <Copy size={12} />
                <span>Copy</span>
              </>
            )}
          </button>
        </div>
      </div>

      {error ? (
        <div className="p-3 space-y-2">
          <div className="flex items-center gap-1.5 text-[11.5px] text-[var(--status-warning)]">
            <AlertCircle size={13} className="shrink-0" />
            <span className="truncate">Diagram syntax issue: {error}</span>
          </div>
          <pre className="!my-0 !border-0 !p-2.5 text-xs">
            <code>{cleanSource}</code>
          </pre>
        </div>
      ) : showSource ? (
        <pre className="!my-0 !rounded-none !border-0 !p-3 text-xs">
          <code>{cleanSource}</code>
        </pre>
      ) : svg ? (
        <div
          className="ch-diagram-canvas overflow-x-auto p-4 flex justify-center"
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      ) : (
        <div className="flex items-center justify-center gap-2 p-5 text-xs text-[var(--text-muted)]">
          <GitBranch size={13} className="animate-pulse text-[var(--accent-indigo)]" />
          <span>Drawing diagram…</span>
        </div>
      )}
    </div>
  );
}

const DiagramRenderer = React.memo(DiagramRendererInner);
export default DiagramRenderer;
