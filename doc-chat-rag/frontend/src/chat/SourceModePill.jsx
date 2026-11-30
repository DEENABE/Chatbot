import React, { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { BookOpen, Check, ChevronDown, Globe, Layers, Sparkles } from 'lucide-react';
import { useAppStore } from '../stores/useAppStore.js';

const MODES = [
  {
    id: 'auto',
    label: 'Auto',
    shortLabel: 'Auto',
    desc: 'Smart routing: General AI for everyday chat, Library for your docs',
    Icon: Sparkles,
    badgeBg: 'bg-indigo-500/12 text-indigo-500',
    activePill: 'app-pill',
  },
  {
    id: 'general',
    label: 'Chat Only',
    shortLabel: 'Chat',
    desc: 'Pure General AI — skips background Library completely',
    Icon: Globe,
    badgeBg: 'bg-sky-500/12 text-sky-500',
    activePill: 'border-sky-500/40 bg-sky-500/12 text-sky-600 dark:text-sky-300',
  },
  {
    id: 'library',
    label: 'Library',
    shortLabel: 'Library',
    desc: 'Search your Library docs first (falls back gracefully if empty)',
    Icon: BookOpen,
    badgeBg: 'bg-indigo-500/12 text-indigo-500',
    activePill: 'border-indigo-500/45 bg-indigo-500/12 text-indigo-600 dark:text-indigo-300',
  },
  {
    id: 'hybrid',
    label: 'Hybrid',
    shortLabel: 'Hybrid',
    desc: 'Combine your Library / attached docs + General AI knowledge',
    Icon: Layers,
    badgeBg: 'bg-violet-500/12 text-violet-500',
    activePill: 'border-violet-500/45 bg-violet-500/12 text-violet-600 dark:text-violet-300',
  },
];

/**
 * Compact input-bar source mode selector (`Auto` / `Chat` / `Library` / `Hybrid`).
 * Defaults to zero-click `Auto`, while giving enterprise users instant control when desired.
 */
export default function SourceModePill() {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  const fetchedOnceRef = useRef(false);

  const mode = useAppStore((state) => state.chatSourceMode || 'auto');
  const setMode = useAppStore((state) => state.setChatSourceMode);
  const documents = useAppStore((state) => state.documents);
  const user = useAppStore((state) => state.user);
  const fetchDocuments = useAppStore((state) => state.fetchDocuments);

  useEffect(() => {
    if (user && !fetchedOnceRef.current && (!documents || documents.length === 0)) {
      fetchedOnceRef.current = true;
      fetchDocuments?.();
    }
  }, [user, documents, fetchDocuments]);

  useEffect(() => {
    if (!open) return undefined;
    const onDown = (event) => {
      if (ref.current && !ref.current.contains(event.target)) setOpen(false);
    };
    const onKey = (event) => event.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const current = MODES.find((m) => m.id === mode) || MODES[0];
  const CurrentIcon = current.Icon;
  const docCount = Array.isArray(documents) ? documents.length : 0;

  return (
    <div ref={ref} className="relative shrink-0">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Answer source mode: ${current.label}`}
        title={`Source mode: ${current.label} — click to switch`}
        className={`flex h-9 items-center gap-1.5 rounded-full border px-2.5 text-[11.5px] font-medium transition-all cursor-pointer ${current.activePill}`}
      >
        <CurrentIcon size={13} className="shrink-0" />
        <span className="hidden sm:inline">{current.shortLabel}</span>
        <ChevronDown
          size={11}
          className={`shrink-0 opacity-70 transition-transform duration-150 ${open ? 'rotate-180' : ''}`}
        />
      </button>

      <AnimatePresence>
        {open && (
          <motion.div
            role="menu"
            aria-label="Answer source mode"
            initial={{ opacity: 0, y: 8, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 8, scale: 0.96 }}
            transition={{ duration: 0.14 }}
            className="app-popover absolute bottom-full left-0 z-50 mb-2.5 w-68 max-w-[85vw] rounded-2xl p-1.5"
          >
            <div className="flex items-center justify-between px-2.5 py-1">
              <span className="text-[10px] font-bold uppercase tracking-wider text-[var(--app-muted)]">
                Answer Source Mode
              </span>
              <span className="text-[10px] text-[var(--app-muted)]">
                {docCount > 0 ? `${docCount} Library ${docCount === 1 ? 'doc' : 'docs'}` : 'Library empty'}
              </span>
            </div>

            {MODES.map((item) => {
              const Icon = item.Icon;
              const active = item.id === current.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={active}
                  onClick={() => {
                    setMode(item.id);
                    setOpen(false);
                  }}
                  className={`flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs transition-colors cursor-pointer ${
                    active ? 'bg-[var(--app-surface-hover)]' : 'hover:bg-[var(--app-surface-hover)]'
                  }`}
                >
                  <span
                    className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg ${item.badgeBg}`}
                  >
                    <Icon size={14} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="font-semibold text-[var(--app-ink)]">{item.label}</span>
                      {item.id === 'auto' && (
                        <span className="rounded-full bg-[var(--app-accent-soft)] px-1.5 py-0.2 text-[9.5px] font-semibold text-[var(--app-accent)]">
                          Default
                        </span>
                      )}
                    </div>
                    <div className="text-[10.5px] leading-snug text-[var(--app-muted)]">
                      {item.desc}
                    </div>
                  </div>
                  {active && <Check size={13} className="shrink-0 text-[var(--app-accent)]" />}
                </button>
              );
            })}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
