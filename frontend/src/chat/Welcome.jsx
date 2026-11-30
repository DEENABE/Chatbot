import React, { useEffect, useMemo, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import {
  CheckCircle2,
  FileSearch,
  FileSpreadsheet,
  GitCompare,
  Languages,
  Sparkles,
  Table2,
} from 'lucide-react';
import { useAppStore } from '../stores/useAppStore.js';
import { useNavStore } from '../stores/useNavStore.js';
import ChanakyaAvatar from '../components/ChanakyaAvatar.jsx';
import InputArea from './InputArea.jsx';

const GREETING_STORAGE_KEY = 'chanakya-last-greeting-idx';
const GREETING_ROTATE_MS = 7000;

function getTimeOfDayGreeting() {
  const hour = new Date().getHours();
  if (hour < 12) return 'Good morning';
  if (hour < 17) return 'Good afternoon';
  return 'Good evening';
}

function buildGreetings(firstName) {
  const tod = getTimeOfDayGreeting();
  if (firstName) {
    return [
      `How can I help you today, ${firstName}?`,
      `${tod}, ${firstName} — what shall we work on?`,
      `Ready to analyze or translate your docs, ${firstName}?`,
      `What can we solve together today, ${firstName}?`,
      `Drop a file, folder, or question, ${firstName}.`,
      `Let's turn your documents into answers, ${firstName}.`,
      `What's on your agenda today, ${firstName}?`,
      `Need a summary, report, or translation, ${firstName}?`,
      `Welcome back, ${firstName} — ask anything.`,
      `How can I make your workday easier, ${firstName}?`,
    ];
  }
  return [
    'How can I help you today?',
    `${tod} — what shall we work on?`,
    'Ready to analyze or translate your docs?',
    'What can we solve together today?',
    'Drop a file, folder, or question to begin.',
    "Let's turn your documents into clear answers.",
    "What's on your agenda today?",
    'Need a summary, report, or translation?',
  ];
}

function pickNextGreetingIndex(total) {
  if (total <= 1) return 0;
  try {
    const prev = Number(window.sessionStorage?.getItem(GREETING_STORAGE_KEY));
    let next = Math.floor(Math.random() * total);
    if (Number.isInteger(prev) && prev >= 0 && prev < total && next === prev) {
      next = (prev + 1 + Math.floor(Math.random() * (total - 1))) % total;
    }
    window.sessionStorage?.setItem(GREETING_STORAGE_KEY, String(next));
    return next;
  } catch {
    return Math.floor(Math.random() * total);
  }
}

const SUGGESTION_CHIPS = [
  {
    icon: Languages,
    color: '#06b6d4',
    label: 'Translate Document',
    action: 'translator',
  },
  {
    icon: FileSearch,
    color: '#10b981',
    label: 'Summarize Docs',
    prompt: 'Summarize the key points from my uploaded documents clearly with headings and bullets.',
  },
  {
    icon: Table2,
    color: '#4f6ef7',
    label: 'Analyze Spreadsheet',
    prompt: 'Analyze the key metrics and trends in my spreadsheet data and present a clean table.',
  },
  {
    icon: GitCompare,
    color: '#8b5cf6',
    label: 'Compare Files',
    prompt: 'Compare the differences between my uploaded files and highlight major changes.',
  },
  {
    icon: FileSpreadsheet,
    color: '#f59e0b',
    label: 'Generate Report',
    prompt: 'Create a structured executive report as a Word document from my knowledge base.',
  },
  {
    icon: Sparkles,
    color: '#ec4899',
    label: 'Ask Knowledge Base',
    prompt: 'What are the most important insights across my local knowledge base?',
  },
];

/**
 * Empty-state main chat view:
 * Centered floating mascot avatar -> auto-changing dynamic greeting ->
 * centered floating pill InputArea (+ File/Folder upload & right-side Mic) -> horizontal pill chips.
 */
export default function Welcome({ onPrompt }) {
  const documents = useAppStore((state) => state.documents);
  const user = useAppStore((state) => state.user);
  const animationsEnabled = useAppStore((state) => state.settings.animationsEnabled);
  const accentColor = useAppStore((state) => state.settings.accentColor);
  const transcriptWidth = useAppStore((state) => state.transcriptWidth);
  const inputText = useAppStore((state) => state.inputText);
  const authWelcomeEvent = useAppStore((state) => state.authWelcomeEvent);
  const clearAuthWelcomeEvent = useAppStore((state) => state.clearAuthWelcomeEvent);
  const setTab = useNavStore((state) => state.setTab);
  const firstName = (user?.displayName || user?.username || '').split(/\s+/)[0];
  const [hoveredChip, setHoveredChip] = useState('');

  const greetings = useMemo(() => buildGreetings(firstName), [firstName]);
  const [greetingIndex, setGreetingIndex] = useState(() => pickNextGreetingIndex(greetings.length));

  // Pick a fresh greeting whenever the logged-in user changes (e.g. fresh login).
  useEffect(() => {
    setGreetingIndex(pickNextGreetingIndex(greetings.length));
  }, [user?.id, greetings.length]);

  // Automatically cycle the greeting smoothly while on the home screen.
  useEffect(() => {
    if (greetings.length <= 1) return undefined;
    const timer = setInterval(() => {
      setGreetingIndex((current) => {
        const next = (current + 1) % greetings.length;
        try {
          window.sessionStorage?.setItem(GREETING_STORAGE_KEY, String(next));
        } catch {
          /* ignore */
        }
        return next;
      });
    }, GREETING_ROTATE_MS);
    return () => clearInterval(timer);
  }, [greetings.length]);

  const currentGreeting = greetings[greetingIndex % greetings.length];
  const welcomeWidthClass =
    transcriptWidth === 'wide'
      ? 'max-w-6xl'
      : transcriptWidth === 'narrow'
        ? 'max-w-xl'
        : 'max-w-3xl';
  const safeAccent = /^#[0-9a-f]{6}$/i.test(accentColor || '') ? accentColor : '#6366f1';

  return (
    <div className="h-full w-full overflow-y-auto select-none">
      <div className={`mx-auto flex min-h-full w-full flex-col items-center justify-center px-4 pt-12 pb-8 text-center transition-[max-width] duration-200 ease-out ${welcomeWidthClass}`}>
        {/* Centered Mascot Avatar */}
        <motion.div
          initial={{ opacity: 0, scale: 0.92, y: 8 }}
          animate={{ opacity: 1, scale: 1, y: 0 }}
          transition={{ duration: 0.35 }}
        >
          <ChanakyaAvatar
            accentColor={safeAccent}
            firstName={firstName}
            authWelcomeEvent={authWelcomeEvent}
            onClearAuthWelcome={clearAuthWelcomeEvent}
            isTyping={Boolean(inputText?.trim())}
            hoveredChipLabel={hoveredChip}
          />
        </motion.div>

        {/* Main Hero Headline (automatically changes every visit & cycles smoothly) */}
        <motion.div
          initial={{ opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.06, duration: 0.3 }}
          className="mb-6 min-h-[76px] flex flex-col items-center justify-center"
        >
          <AnimatePresence mode="wait">
            <motion.h1
              key={currentGreeting}
              initial={animationsEnabled ? { opacity: 0, y: 6 } : false}
              animate={{ opacity: 1, y: 0 }}
              exit={animationsEnabled ? { opacity: 0, y: -6 } : undefined}
              transition={{ duration: 0.32 }}
              className="text-2xl font-bold tracking-tight sm:text-[32px] leading-tight"
            >
              {currentGreeting}
            </motion.h1>
          </AnimatePresence>
          <p className="mx-auto mt-2 max-w-md text-xs leading-5 text-[var(--app-muted)]">
            Chat, analyze, or translate your documents, spreadsheets, and folders — 100% local &amp; self-learning.
          </p>
        </motion.div>

        {/* Centered Pill Composer */}
        <motion.div
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.12, duration: 0.3 }}
          className="w-full"
        >
          <InputArea variant="hero" />
        </motion.div>

        {/* Horizontal Pill Suggestion Chips */}
        <motion.div
          initial={{ opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.18, duration: 0.3 }}
          className="mt-4 flex flex-wrap items-center justify-center gap-2 max-w-2xl"
        >
          {SUGGESTION_CHIPS.map((chip) => {
            const Icon = chip.icon;
            return (
              <button
                key={chip.label}
                type="button"
                onClick={() => (chip.action === 'translator' ? setTab('translator') : onPrompt(chip.prompt))}
                onMouseEnter={() => setHoveredChip(chip.label)}
                onMouseLeave={() => setHoveredChip('')}
                className="app-chip inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-[11.5px] font-medium cursor-pointer"
              >
                <Icon size={13} style={{ color: chip.color }} />
                <span>{chip.label}</span>
              </button>
            );
          })}
        </motion.div>

        {/* Knowledge Base Active Status Pill */}
        {documents.length > 0 && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={{ delay: 0.25 }}
            className="app-pill mt-6 inline-flex max-w-full items-center gap-2 rounded-full px-3.5 py-1.5 text-[11px]"
          >
            <CheckCircle2 size={13} className="shrink-0 text-emerald-500" />
            <span className="truncate text-[var(--app-ink-2)]">
              <strong className="font-semibold">{documents.length}</strong> knowledge{' '}
              {documents.length === 1 ? 'file' : 'files'} indexed &amp; ready
            </span>
            <button
              type="button"
              onClick={() => onPrompt('Summarize the key points from the uploaded documents.')}
              className="shrink-0 font-semibold text-[var(--app-accent)] hover:underline cursor-pointer"
            >
              Summarize →
            </button>
          </motion.div>
        )}
      </div>
    </div>
  );
}
