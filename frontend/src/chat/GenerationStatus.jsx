import React, { useEffect, useState } from 'react';
import { useAppStore } from '../stores/useAppStore.js';
import { stageLabel } from './generationStage.js';

/**
 * "Receiving… / Thinking… / Generating… / Almost done…" under the answer being written. Re-renders once a second
 * so a long stage moves on to "Still thinking" / "Almost done". Falls back to the repair flow's own status text.
 */
export default function GenerationStatus({ hasContent = false }) {
  const stage = useAppStore((state) => state.generationStage);
  const since = useAppStore((state) => state.generationStageAt);
  const fallback = useAppStore((state) => state.generationStatus);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const label = stage ? stageLabel(stage, now - (since || now)) : hasContent ? null : fallback;
  if (!label) return null;
  return (
    <span
      className={`text-stone-400 ${hasContent ? 'mt-1 block text-[11px] text-stone-500' : ''}`}
      role="status"
      aria-live="polite"
    >
      {label}…
    </span>
  );
}
