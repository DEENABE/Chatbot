import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import {
  BarChart3,
  CheckCircle2,
  Code2,
  FileSearch,
  FileSpreadsheet,
  FileText,
  Languages,
  LayoutGrid,
  MonitorCog,
  Wrench,
} from 'lucide-react';
import { useAppStore } from '../stores/useAppStore.js';
import { useNavStore } from '../stores/useNavStore.js';
import robotMascot from '../assets/auth_robot_mascot.png';
import InputArea from './InputArea.jsx';

const GREETING_STORAGE_KEY = 'chanakya-last-greeting-idx';
const GREETING_ROTATE_MS = 7500;

function getTimeOfDayGreeting() {
  const hour = new Date().getHours();
  if (hour < 12) return 'Good Morning';
  if (hour < 17) return 'Good Afternoon';
  return 'Good Evening';
}

function buildSubtitles() {
  return [
    'What would you like to do today?',
    'How can I help you today?',
    'Drop a PDF, spreadsheet, or question to begin.',
    'Everything runs 100% locally and privately on this PC.',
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
    return 0;
  }
}

const FEATURE_CARDS = [
  {
    id: 'analyze-docs',
    title: 'Analyze Docs',
    subtitle: 'PDF • Word • Excel',
    icon: FileSearch,
    iconBg: 'from-rose-500/25 to-pink-500/20 border-rose-400/35 text-rose-300',
    iconBgLight: 'from-rose-100 to-pink-100 border-rose-200 text-rose-600',
    glow: 'rgba(244, 63, 94, 0.24)',
    reaction: 'Let’s explore your Knowledge Base!',
    action: 'library',
  },
  {
    id: 'generate-content',
    title: 'Generate Content',
    subtitle: 'Report • PPT • PDF',
    icon: BarChart3,
    iconBg: 'from-amber-500/25 to-orange-500/20 border-amber-400/35 text-amber-300',
    iconBgLight: 'from-amber-100 to-orange-100 border-amber-200 text-amber-600',
    glow: 'rgba(245, 158, 11, 0.24)',
    reaction: 'Ready to craft executive reports & tables!',
    prompt:
      'Create a structured executive report with clear headings, key metrics table, and summary insights from my local knowledge base.',
  },
  {
    id: 'translate',
    title: 'Translate',
    subtitle: 'Multi-Language',
    icon: Languages,
    iconBg: 'from-cyan-500/25 to-sky-500/20 border-cyan-400/35 text-cyan-300',
    iconBgLight: 'from-cyan-100 to-sky-100 border-cyan-200 text-cyan-600',
    glow: 'rgba(6, 182, 212, 0.24)',
    reaction: 'Translating text & docs 100% offline!',
    action: 'translator',
  },
  {
    id: 'code-assistant',
    title: 'Code Assistant',
    subtitle: 'Write • Review • Fix',
    icon: Code2,
    iconBg: 'from-blue-500/25 to-indigo-500/25 border-blue-400/35 text-blue-300',
    iconBgLight: 'from-blue-100 to-indigo-100 border-blue-200 text-blue-600',
    glow: 'rgba(59, 130, 246, 0.26)',
    reaction: 'Opening local Coding Agent!',
    action: 'coding',
  },
  {
    id: 'windows-assistant',
    title: 'Windows Assistant',
    subtitle: 'Repair • Automate',
    icon: MonitorCog,
    iconBg: 'from-emerald-500/25 to-teal-500/20 border-emerald-400/35 text-emerald-300',
    iconBgLight: 'from-emerald-100 to-teal-100 border-emerald-200 text-emerald-600',
    glow: 'rgba(16, 185, 129, 0.25)',
    reaction: 'Auto-Repair Agent ready to fix Windows tasks!',
    action: 'auto-repair',
  },
  {
    id: 'more-tools',
    title: 'More Tools',
    subtitle: 'Agents • Prompts',
    icon: LayoutGrid,
    iconBg: 'from-violet-500/25 to-purple-500/25 border-violet-400/35 text-violet-300',
    iconBgLight: 'from-violet-100 to-purple-100 border-violet-200 text-violet-600',
    glow: 'rgba(139, 92, 246, 0.28)',
    reaction: 'Explore specialized AI Agents!',
    action: 'agents',
  },
];

const QUICK_CHIPS = [
  {
    icon: FileText,
    color: '#60a5fa',
    label: 'Summarize PDF',
    prompt:
      'Summarize the key points from my uploaded PDF documents clearly with headings and bullet points.',
  },
  {
    icon: FileSpreadsheet,
    color: '#a78bfa',
    label: 'Create Report',
    prompt: 'Create a structured executive report as a Word document from my knowledge base.',
  },
  {
    icon: BarChart3,
    color: '#34d399',
    label: 'Analyze Data',
    prompt:
      'Analyze the key metrics, trends, and anomalies in my spreadsheet data and present a clean table.',
  },
  {
    icon: Languages,
    color: '#38bdf8',
    label: 'Translate',
    action: 'translator',
  },
  {
    icon: Wrench,
    color: '#fbbf24',
    label: 'Fix Windows',
    action: 'auto-repair',
  },
];

/**
 * Cosmic Indigo Empty-State Enterprise Home:
 * - Luminous cosmic nebula wave backdrop
 * - Interactive 3D Robot Mascot + time-of-day frosted greeting speech bubble
 * - Centered hero floating pill composer
 * - 6 Enterprise Quick-Launch Cards (Analyze Docs, Generate Content, Translate, Code Assistant, Windows Assistant, More Tools)
 * - Bottom quick-action suggestion pills & live knowledge badge
 */
export default function Welcome({ onPrompt }) {
  const documents = useAppStore((state) => state.documents);
  const user = useAppStore((state) => state.user);
  const settings = useAppStore((state) => state.settings);
  const transcriptWidth = useAppStore((state) => state.transcriptWidth);
  const inputText = useAppStore((state) => state.inputText);
  const setAutoRepairMode = useAppStore((state) => state.setAutoRepairMode);
  const setTab = useNavStore((state) => state.setTab);
  const openWorkspace = useNavStore((state) => state.openWorkspace);

  const isDark = settings.theme === 'dark';
  const animationsEnabled = settings.animationsEnabled;
  const firstName = (user?.displayName || user?.username || '').split(/\s+/)[0];
  const timeGreeting = getTimeOfDayGreeting();

  const subtitles = useMemo(() => buildSubtitles(), []);
  const [subtitleIdx, setSubtitleIdx] = useState(() => pickNextGreetingIndex(subtitles.length));
  const [hoverReaction, setHoverReaction] = useState('');
  const [boopTick, setBoopTick] = useState(0);
  const composerWrapRef = useRef(null);

  useEffect(() => {
    if (subtitles.length <= 1) return undefined;
    const timer = setInterval(() => {
      setSubtitleIdx((current) => (current + 1) % subtitles.length);
    }, GREETING_ROTATE_MS);
    return () => clearInterval(timer);
  }, [subtitles.length]);

  const welcomeWidthClass =
    transcriptWidth === 'wide'
      ? 'max-w-6xl'
      : transcriptWidth === 'narrow'
        ? 'max-w-2xl'
        : 'max-w-[920px]';

  const activeBubbleSubtitle = hoverReaction
    ? hoverReaction
    : inputText?.trim()
      ? 'Listening closely — press Enter to send!'
      : subtitles[subtitleIdx % subtitles.length];

  const focusComposer = () => {
    const textarea = composerWrapRef.current?.querySelector('textarea');
    textarea?.focus();
  };

  const handleCardClick = (card) => {
    if (card.action === 'library') {
      openWorkspace('knowledge');
      return;
    }
    if (card.action === 'translator') {
      setTab('translator');
      return;
    }
    if (card.action === 'coding') {
      setTab('coding');
      return;
    }
    if (card.action === 'agents') {
      setTab('agents');
      return;
    }
    if (card.action === 'auto-repair') {
      setAutoRepairMode?.(true);
      focusComposer();
      return;
    }
    if (card.prompt) {
      onPrompt(card.prompt);
    }
  };

  const handleChipClick = (chip) => {
    if (chip.action === 'translator') {
      setTab('translator');
      return;
    }
    if (chip.action === 'auto-repair') {
      setAutoRepairMode?.(true);
      focusComposer();
      return;
    }
    if (chip.prompt) {
      onPrompt(chip.prompt);
    }
  };

  return (
    <div className="relative h-full w-full overflow-y-auto select-none">
      {/* Subtle Cosmic Light Wave Backdrop */}
      <div className="pointer-events-none absolute inset-0 overflow-hidden" aria-hidden="true">
        <div className="ch-hero-wave absolute inset-x-0 top-0 h-[360px]" />
        <svg
          viewBox="0 0 1200 320"
          fill="none"
          preserveAspectRatio="none"
          className="absolute inset-x-0 top-10 h-[260px] w-full opacity-55"
        >
          <defs>
            <linearGradient id="ch-wave-a" x1="0%" y1="0%" x2="100%" y2="0%">
              <stop offset="0%" stopColor="#3b82f6" stopOpacity="0" />
              <stop offset="30%" stopColor="#6366f1" stopOpacity={isDark ? '0.42' : '0.18'} />
              <stop offset="68%" stopColor="#38bdf8" stopOpacity={isDark ? '0.35' : '0.15'} />
              <stop offset="100%" stopColor="#8b5cf6" stopOpacity="0" />
            </linearGradient>
            <linearGradient id="ch-wave-b" x1="0%" y1="0%" x2="100%" y2="0%">
              <stop offset="0%" stopColor="#8b5cf6" stopOpacity="0" />
              <stop offset="45%" stopColor="#f59e0b" stopOpacity={isDark ? '0.24' : '0.12'} />
              <stop offset="100%" stopColor="#3b82f6" stopOpacity="0" />
            </linearGradient>
          </defs>
          <path
            d="M0 190C240 120 460 250 740 160C950 92 1080 120 1200 148"
            stroke="url(#ch-wave-a)"
            strokeWidth="2.5"
          />
          <path
            d="M0 225C290 155 520 275 810 175C990 112 1100 135 1200 165"
            stroke="url(#ch-wave-b)"
            strokeWidth="1.5"
          />
        </svg>
      </div>

      <div
        className={`relative z-10 mx-auto flex min-h-full w-full flex-col items-center justify-center px-4 py-6 sm:px-6 transition-[max-width] duration-200 ease-out ${welcomeWidthClass}`}
      >
        {/* Hero Robot Mascot + Time-of-Day Greeting Speech Bubble */}
        <motion.div
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.36 }}
          className="mb-5 flex flex-col items-center justify-center gap-4 sm:flex-row sm:gap-6"
        >
          <motion.button
            type="button"
            onClick={() => setBoopTick((n) => n + 1)}
            whileHover={{ scale: 1.06, rotate: [-1.5, 1.5, 0] }}
            whileTap={{ scale: 0.96 }}
            aria-label="Chanakya AI assistant mascot"
            className="relative flex h-32 w-32 shrink-0 items-center justify-center cursor-pointer sm:h-36 sm:w-36"
          >
            <span
              className="pointer-events-none absolute inset-2 rounded-full blur-2xl"
              style={{
                background: isDark
                  ? 'radial-gradient(circle, rgba(56, 189, 248, 0.38) 0%, rgba(99, 102, 241, 0.30) 48%, transparent 72%)'
                  : 'radial-gradient(circle, rgba(99, 102, 241, 0.22) 0%, rgba(56, 189, 248, 0.14) 55%, transparent 75%)',
              }}
            />
            <span
              className="pointer-events-none absolute bottom-1 h-4 w-24 rounded-full blur-md"
              style={{
                background: isDark
                  ? 'radial-gradient(ellipse, rgba(56, 189, 248, 0.55) 0%, transparent 75%)'
                  : 'radial-gradient(ellipse, rgba(99, 102, 241, 0.28) 0%, transparent 75%)',
              }}
            />
            <motion.img
              key={boopTick}
              src={robotMascot}
              alt="Chanakya AI Mascot"
              draggable={false}
              animate={
                animationsEnabled
                  ? boopTick > 0
                    ? { y: [0, -12, 2, -6, 0], rotate: [0, -6, 6, 0] }
                    : { y: [0, -6, 0] }
                  : undefined
              }
              transition={
                boopTick > 0
                  ? { duration: 0.65, ease: [0.22, 1, 0.36, 1] }
                  : { duration: 3.8, repeat: Infinity, ease: 'easeInOut' }
              }
              className="relative z-10 h-28 w-28 object-contain drop-shadow-[0_14px_24px_rgba(37,99,235,0.42)] sm:h-32 sm:w-32"
            />
          </motion.button>

          <div className="ch-cosmic-card relative max-w-md rounded-2xl px-5 py-4 text-center sm:text-left">
            <span
              className="hidden sm:block absolute -left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 rotate-45 border-b border-l border-[var(--border-default)] bg-[var(--bg-surface)]"
              aria-hidden="true"
            />
            <h1 className="text-xl font-bold tracking-tight text-[var(--text-primary)] sm:text-[24px]">
              {firstName ? `${timeGreeting}, ${firstName} 👋` : `${timeGreeting}! 👋`}
            </h1>
            <AnimatePresence mode="wait">
              <motion.p
                key={activeBubbleSubtitle}
                initial={animationsEnabled ? { opacity: 0, y: 4 } : false}
                animate={{ opacity: 1, y: 0 }}
                exit={animationsEnabled ? { opacity: 0, y: -4 } : undefined}
                transition={{ duration: 0.22 }}
                className="mt-1 text-[13.5px] font-medium leading-snug text-[var(--text-secondary)]"
              >
                {activeBubbleSubtitle}
              </motion.p>
            </AnimatePresence>
          </div>
        </motion.div>

        {/* Hero Floating Glass Composer */}
        <motion.div
          ref={composerWrapRef}
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.06, duration: 0.3 }}
          className="mb-5 w-full"
        >
          <InputArea variant="hero" />
        </motion.div>

        {/* 6 Enterprise Feature Action Glass Cards */}
        <motion.div
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.11, duration: 0.32 }}
          className="grid w-full grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-6"
        >
          {FEATURE_CARDS.map((card) => {
            const Icon = card.icon;
            return (
              <button
                key={card.id}
                type="button"
                onClick={() => handleCardClick(card)}
                onMouseEnter={() => setHoverReaction(card.reaction)}
                onMouseLeave={() => setHoverReaction('')}
                className="ch-cosmic-card ch-cosmic-card-interactive group flex flex-col items-center rounded-2xl px-2.5 py-3.5 text-center cursor-pointer"
              >
                <span
                  className={`mb-2 flex h-10 w-10 items-center justify-center rounded-xl border bg-gradient-to-br transition-transform duration-200 group-hover:scale-105 ${
                    isDark ? card.iconBg : card.iconBgLight
                  }`}
                  style={isDark ? { boxShadow: `0 6px 18px ${card.glow}` } : undefined}
                >
                  <Icon size={18} />
                </span>
                <span className="text-[12px] font-bold leading-tight text-[var(--text-primary)]">
                  {card.title}
                </span>
                <span className="mt-0.5 text-[10px] leading-tight text-[var(--text-muted)]">
                  {card.subtitle}
                </span>
              </button>
            );
          })}
        </motion.div>

        {/* Bottom Quick Action Chips */}
        <motion.div
          initial={{ opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.16, duration: 0.28 }}
          className="mt-4 flex flex-wrap items-center justify-center gap-2"
        >
          {QUICK_CHIPS.map((chip) => {
            const Icon = chip.icon;
            return (
              <button
                key={chip.label}
                type="button"
                onClick={() => handleChipClick(chip)}
                onMouseEnter={() => setHoverReaction(`Let’s work on ${chip.label}!`)}
                onMouseLeave={() => setHoverReaction('')}
                className="app-chip inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-[11.5px] font-medium cursor-pointer"
              >
                <Icon size={13} style={{ color: chip.color }} />
                <span>{chip.label}</span>
              </button>
            );
          })}
        </motion.div>

        {/* Live Knowledge Library Pill */}
        {documents.length > 0 && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={{ delay: 0.22 }}
            className="app-pill mt-4 inline-flex max-w-full items-center gap-2 rounded-full px-3.5 py-1.5 text-[11px]"
          >
            <CheckCircle2 size={13} className="shrink-0 text-[var(--status-success)]" />
            <span className="truncate text-[var(--text-secondary)]">
              <strong className="font-semibold text-[var(--text-primary)]">{documents.length}</strong>{' '}
              knowledge {documents.length === 1 ? 'file' : 'files'} indexed &amp; ready
            </span>
            <button
              type="button"
              onClick={() => onPrompt('Summarize the key points from the uploaded documents.')}
              className="shrink-0 font-semibold text-[var(--accent-indigo-hover)] hover:underline cursor-pointer"
            >
              Summarize →
            </button>
          </motion.div>
        )}
      </div>
    </div>
  );
}
