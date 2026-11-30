import React, { useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { Sparkles } from 'lucide-react';
import { useAppStore } from '../stores/useAppStore.js';
import { stageLabel } from './generationStage.js';

/**
 * Animated AI Thinking / Streaming status indicator.
 * - Before first token: smooth morphing stage label with shimmer text + 3-line organic wave skeleton.
 * - While streaming: sleek live-beacon pill with wave dots and subtle elapsed time.
 */
export default function GenerationStatus({ hasContent = false }) {
  const stage = useAppStore((state) => state.generationStage);
  const since = useAppStore((state) => state.generationStageAt);
  const fallback = useAppStore((state) => state.generationStatus);
  // Safe phase of a multi-step answer ("Planning tasks", "Verifying answer"), shown instead of "Thinking".
  const phaseLabel = useAppStore((state) => state.generationPhaseLabel);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const elapsedMs = Math.max(0, now - (since || now));
  const elapsedSec = Math.floor(elapsedMs / 1000);
  const label =
    stage === 'thinking' && phaseLabel
      ? phaseLabel
      : stage
        ? stageLabel(stage, elapsedMs)
        : hasContent
          ? null
          : fallback || 'Thinking';
  if (!label) return null;

  if (hasContent) {
    return (
      <motion.div
        initial={{ opacity: 0, y: 4 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
        className="mt-2.5 flex items-center"
        role="status"
        aria-live="polite"
      >
        <span className="inline-flex items-center gap-2 rounded-full border border-[var(--app-border)] bg-[var(--app-accent-soft)] px-3 py-1 text-[11px] font-medium text-[var(--app-accent)]">
          <span className="relative flex h-2 w-2">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-[var(--app-accent)] opacity-60" />
            <span className="relative inline-flex h-2 w-2 rounded-full bg-[var(--app-accent)]" />
          </span>
          <span>{label}</span>
          <span className="typing-dot-wave flex items-center gap-0.5">
            <span />
            <span />
            <span />
          </span>
          {elapsedSec >= 3 && (
            <span className="ml-0.5 border-l border-[var(--app-border-strong)] pl-1.5 text-[10px] tabular-nums opacity-75">
              {elapsedSec}s
            </span>
          )}
        </span>
      </motion.div>
    );
  }

  return (
    <motion.div
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.25, ease: [0.16, 1, 0.3, 1] }}
      className="min-w-[240px] space-y-3 py-1"
      role="status"
      aria-live="polite"
    >
      <div className="flex items-center gap-2.5">
        <div className="relative flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-[var(--app-accent-soft)] text-[var(--app-accent)]">
          <Sparkles size={12} className="animate-spin" style={{ animationDuration: '3.2s' }} />
        </div>
        <div className="min-w-0 flex-1 overflow-hidden">
          <AnimatePresence mode="wait">
            <motion.span
              key={label}
              initial={{ opacity: 0, y: 5 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -5 }}
              transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
              className="generation-shimmer-text inline-block text-[13px] font-semibold tracking-[-0.01em]"
            >
              {label}
            </motion.span>
          </AnimatePresence>
        </div>
        <span className="typing-dot-wave flex items-center gap-1">
          <span />
          <span />
          <span />
        </span>
        {elapsedSec >= 2 && (
          <span className="rounded-full bg-[var(--app-surface-soft)] px-2 py-0.5 text-[10px] font-medium tabular-nums text-[var(--app-muted)]">
            {elapsedSec}s
          </span>
        )}
      </div>

      <div className="space-y-2 pl-0.5">
        <div className="h-2 w-[92%] rounded-full shimmer-bg" />
        <div className="h-2 w-[76%] rounded-full shimmer-bg" style={{ animationDelay: '0.18s' }} />
        <div className="h-2 w-[54%] rounded-full shimmer-bg" style={{ animationDelay: '0.36s' }} />
      </div>
    </motion.div>
  );
}
