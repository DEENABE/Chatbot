import React, { useMemo, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import {
  ArrowLeftRight,
  BookOpen,
  ChevronDown,
  Globe,
  Layers,
  Paperclip,
  Sparkles,
} from 'lucide-react';
import { useAppStore } from '../stores/useAppStore.js';
import { parseMetadata } from '../utils/attachments.js';
import { isSaved } from './MessageActions.jsx';

const MODE_STYLE = {
  general: {
    Icon: Globe,
    label: 'General AI',
    pill: 'border-[var(--app-border)] bg-[var(--app-surface-soft)] text-[var(--app-muted)]',
    iconClass: 'text-[var(--app-muted)]',
  },
  library: {
    Icon: BookOpen,
    label: 'Library',
    pill: 'border-indigo-500/25 bg-indigo-500/10 text-indigo-600 dark:text-indigo-300',
    iconClass: 'text-indigo-500 dark:text-indigo-400',
  },
  attachment: {
    Icon: Paperclip,
    label: 'Attached',
    pill: 'border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
    iconClass: 'text-emerald-500 dark:text-emerald-400',
  },
  hybrid: {
    Icon: Layers,
    label: 'Hybrid',
    pill: 'border-violet-500/25 bg-violet-500/10 text-violet-700 dark:text-violet-300',
    iconClass: 'text-violet-500 dark:text-violet-400',
  },
};

const OVERRIDE_LABELS = {
  general: 'General AI',
  library: 'Library',
  hybrid: 'Hybrid',
};

function deriveProvenance(message, parsedSources) {
  if (message?.provenance && typeof message.provenance === 'object') {
    return message.provenance;
  }
  const sourceList = Array.isArray(parsedSources) ? parsedSources : [];
  if (sourceList.length > 0) {
    const files = [...new Set(sourceList.map((s) => s?.filename).filter(Boolean))].slice(0, 8);
    const hasKnowledge = sourceList.some((s) => s?.scope === 'knowledge');
    const mode =
      message?.route === 'hybrid'
        ? 'hybrid'
        : hasKnowledge
          ? 'library'
          : 'attachment';
    return {
      mode,
      scope: hasKnowledge ? 'knowledge' : 'attachment',
      files,
      requestedMode: 'auto',
      multiModel: false,
      selfCorrected: false,
      reason: null,
    };
  }
  if (message?.route === 'general' || message?.content) {
    return {
      mode: 'general',
      scope: 'general',
      files: [],
      requestedMode: 'auto',
      multiModel: false,
      selfCorrected: false,
      reason: null,
    };
  }
  return null;
}

/**
 * Clean top-of-bubble Enterprise Provenance Pill + clickable file details + 1-click source override.
 * - Shows exact answer origin: General AI, Library · file.pdf, Attached · file.xlsx, or Hybrid.
 * - Shows subtle Multi-Model chip when 2-model combine synthesized the reply.
 * - Shows "No Library match" / "No Library files" transparently when Layer 3 self-corrected.
 * - 1-click override regenerates as a new version (< 1 / 2 >) preserving the previous reply.
 */
export default function AnswerProvenance({ message, isStreaming = false }) {
  const [expanded, setExpanded] = useState(false);
  const documents = useAppStore((state) => state.documents);
  const isGenerating = useAppStore((state) => state.isGenerating);
  const regenerateWithMode = useAppStore((state) => state.regenerateWithMode);

  const parsedSources = useMemo(() => parseMetadata(message?.sources) || [], [message?.sources]);
  const provenance = useMemo(
    () => deriveProvenance(message, parsedSources),
    [message, parsedSources],
  );

  const mode = provenance && MODE_STYLE[provenance.mode] ? provenance.mode : 'general';

  const files = useMemo(() => {
    if (!provenance) return [];
    const set = new Set(Array.isArray(provenance.files) ? provenance.files.filter(Boolean) : []);
    for (const src of parsedSources) {
      if (src?.filename) set.add(src.filename);
    }
    return [...set];
  }, [provenance, parsedSources]);

  const hasLibraryDocs = Array.isArray(documents) && documents.length > 0;
  const canOverride =
    Boolean(provenance) &&
    !isStreaming &&
    !isGenerating &&
    !message?.regenerating &&
    !message?.stopped &&
    isSaved(message);

  const overrideTargets = useMemo(() => {
    if (!canOverride) return [];
    if (mode === 'general') {
      return hasLibraryDocs ? ['library', 'hybrid'] : [];
    }
    if (mode === 'library') {
      return ['general', 'hybrid'];
    }
    if (mode === 'attachment') {
      return ['general', 'hybrid'];
    }
    if (mode === 'hybrid') {
      return hasLibraryDocs ? ['library', 'general'] : ['general'];
    }
    return [];
  }, [canOverride, mode, hasLibraryDocs]);

  if (!provenance) return null;

  const meta = MODE_STYLE[mode];
  const Icon = meta.Icon;
  const hasDetails = files.length > 0 || parsedSources.length > 0;

  const primaryLabel = (() => {
    if (mode === 'general') {
      if (provenance.reason === 'no-library-match') return 'General AI · No Library match';
      if (provenance.reason === 'no-library-files') return 'General AI · No Library files';
      return meta.label;
    }
    if (mode === 'hybrid') {
      if (files.length === 1) return `Hybrid · ${files[0]} + AI`;
      if (files.length > 1) return `Hybrid · ${files.length} files + AI`;
      return 'Hybrid · Docs + AI';
    }
    if (files.length === 1) return `${meta.label} · ${files[0]}`;
    if (files.length > 1) return `${meta.label} · ${files.length} files`;
    return meta.label;
  })();

  return (
    <div className="mb-2 pb-1.5 border-b border-[var(--app-border)]/70">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {hasDetails ? (
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              aria-expanded={expanded}
              title={expanded ? 'Hide matched documents' : 'Click to view matched documents'}
              className={`inline-flex max-w-full items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition-all hover:brightness-105 cursor-pointer ${meta.pill}`}
            >
              <Icon size={11} className={`shrink-0 ${meta.iconClass}`} />
              <span className="truncate max-w-[230px]">{primaryLabel}</span>
              <ChevronDown
                size={11}
                className={`shrink-0 opacity-75 transition-transform duration-150 ${expanded ? 'rotate-180' : ''}`}
              />
            </button>
          ) : (
            <span
              className={`inline-flex max-w-full items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${meta.pill}`}
            >
              <Icon size={11} className={`shrink-0 ${meta.iconClass}`} />
              <span className="truncate max-w-[250px]">{primaryLabel}</span>
            </span>
          )}

          {provenance.multiModel && (
            <span
              title="Synthesized using 2 complementary local models"
              className="inline-flex items-center gap-1 rounded-full border border-amber-500/25 bg-amber-500/10 px-2 py-0.5 text-[10.5px] font-medium text-amber-700 dark:text-amber-300"
            >
              <Sparkles size={10} className="shrink-0" />
              <span>Multi-Model</span>
            </span>
          )}
        </div>

        {/* Quiet 1-click source override — creates version (< 1 / 2 >) preserving the current answer */}
        {overrideTargets.length > 0 && (
          <div className="flex items-center gap-1 text-[10.5px] text-[var(--app-muted)] opacity-80 transition-opacity group-hover:opacity-100">
            <ArrowLeftRight size={10} className="shrink-0 opacity-70" />
            {overrideTargets.map((target) => (
              <button
                key={target}
                type="button"
                onClick={() => regenerateWithMode(message.id, target)}
                title={`Re-answer using ${OVERRIDE_LABELS[target]} (keeps this version)`}
                className="rounded-md px-1.5 py-0.5 font-medium text-[var(--app-muted)] hover:bg-[var(--app-surface-hover)] hover:text-[var(--app-ink)] transition-colors cursor-pointer"
              >
                {OVERRIDE_LABELS[target]}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Expandable matched document & chunk chips */}
      <AnimatePresence initial={false}>
        {expanded && hasDetails && (
          <motion.div
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={{ opacity: 0, height: 0 }}
            transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
            className="overflow-hidden"
          >
            <div className="mt-2 flex flex-wrap gap-1.5 pt-0.5">
              {parsedSources.length > 0
                ? parsedSources.slice(0, 10).map((src, idx) => (
                    <span
                      key={idx}
                      title={src.filename}
                      className="inline-flex max-w-full items-center gap-1 rounded-lg border border-[var(--app-border)] bg-[var(--app-surface-soft)] px-2 py-0.5 text-[10.5px] text-[var(--app-ink-2)]"
                    >
                      <span className="truncate max-w-[180px] font-medium">{src.filename}</span>
                      {(src.page || src.chunk) && (
                        <span className="text-[var(--app-muted)] shrink-0">
                          ·{' '}
                          {src.page
                            ? `Page ${src.page}`
                            : typeof src.chunk === 'string'
                              ? src.chunk
                              : `Chunk ${src.chunk}`}
                        </span>
                      )}
                    </span>
                  ))
                : files.map((name, idx) => (
                    <span
                      key={idx}
                      title={name}
                      className="inline-flex max-w-full items-center rounded-lg border border-[var(--app-border)] bg-[var(--app-surface-soft)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--app-ink-2)]"
                    >
                      <span className="truncate max-w-[220px]">{name}</span>
                    </span>
                  ))}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
