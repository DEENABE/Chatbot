import React, { useEffect, useRef, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { CheckCircle2, Sparkles, Zap } from 'lucide-react';
import defaultAvatar from '../assets/chanakya_default.png';
import hoverAvatar from '../assets/chanakya_hover.png';

const BOOP_LINES = [
  'Charged up & ready!',
  "High-five! Let's get things done!",
  '100% local AI at your service!',
];

const CHIP_REACTIONS = {
  'Translate Document': "Ooh, let's translate!",
  'Summarize Docs': 'Ready to summarize!',
  'Analyze Spreadsheet': "Let's crunch those numbers!",
  'Compare Files': "I'll spot every difference!",
  'Generate Report': 'Ready to craft your report!',
  'Ask Knowledge Base': 'Searching your knowledge!',
};

const SPARKLE_POINTS = [
  { x: -64, y: -44, delay: 0 },
  { x: 66, y: -38, delay: 0.08 },
  { x: -58, y: 34, delay: 0.14 },
  { x: 60, y: 36, delay: 0.2 },
];

export default function ChanakyaAvatar({
  accentColor = '#6366f1',
  firstName = '',
  authWelcomeEvent = null,
  onClearAuthWelcome,
  isTyping = false,
  hoveredChipLabel = '',
}) {
  const containerRef = useRef(null);
  const [isHovered, setIsHovered] = useState(false);
  const [hoverCount, setHoverCount] = useState(0);
  const [boopTick, setBoopTick] = useState(0);
  const [boopActive, setBoopActive] = useState(false);
  const [celebrateMode, setCelebrateMode] = useState(null); // 'login' | 'register' | null
  const [tilt, setTilt] = useState({ rx: 0, ry: 0 });

  const boopTimerRef = useRef(null);
  const celebrateTimerRef = useRef(null);

  useEffect(
    () => () => {
      clearTimeout(boopTimerRef.current);
      clearTimeout(celebrateTimerRef.current);
    },
    [],
  );

  // Celebrate when entering Welcome right after Login or Registration
  useEffect(() => {
    if (!authWelcomeEvent) return;
    setCelebrateMode(authWelcomeEvent);
    onClearAuthWelcome?.();
    clearTimeout(celebrateTimerRef.current);
    celebrateTimerRef.current = setTimeout(() => {
      setCelebrateMode(null);
    }, 4200);
  }, [authWelcomeEvent, onClearAuthWelcome]);

  const handleMouseEnter = () => {
    setIsHovered(true);
    setHoverCount((c) => c + 1);
  };

  const handleMouseLeave = () => {
    setIsHovered(false);
    setTilt({ rx: 0, ry: 0 });
  };

  const handleMouseMove = (event) => {
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const nx = ((event.clientX - rect.left) / rect.width - 0.5) * 2;
    const ny = ((event.clientY - rect.top) / rect.height - 0.5) * 2;
    setTilt({ rx: -ny * 12, ry: nx * 14 });
  };

  const handleClick = () => {
    setBoopTick((n) => n + 1);
    setBoopActive(true);
    clearTimeout(boopTimerRef.current);
    boopTimerRef.current = setTimeout(() => setBoopActive(false), 1600);
  };

  const activeState = celebrateMode
    ? 'celebrate'
    : boopActive
      ? 'boop'
      : isHovered
        ? 'hover'
        : hoveredChipLabel
          ? 'chip'
          : isTyping
            ? 'typing'
            : 'idle';

  const awake = activeState !== 'idle';

  const hoverLines = [
    firstName ? `Hi ${firstName}! Ask me anything.` : 'Hi there! Ask me anything.',
    'Drop a PDF, Word, or Excel file!',
    'Click me for a power boost!',
    'Everything runs privately on this PC!',
  ];

  const bubble = (() => {
    if (activeState === 'celebrate') {
      return {
        tone: 'success',
        icon: CheckCircle2,
        text:
          celebrateMode === 'register'
            ? firstName
              ? `Account ready! Welcome, ${firstName}!`
              : 'Account created! Welcome aboard!'
            : firstName
              ? `Welcome back, ${firstName}!`
              : 'Welcome back! Ready to help!',
      };
    }
    if (activeState === 'boop') {
      return {
        tone: 'accent',
        icon: Zap,
        text: BOOP_LINES[boopTick % BOOP_LINES.length],
      };
    }
    if (activeState === 'hover') {
      return {
        tone: 'accent',
        icon: Sparkles,
        text: hoverLines[hoverCount % hoverLines.length],
      };
    }
    if (activeState === 'chip') {
      return {
        tone: 'accent',
        icon: Sparkles,
        text: CHIP_REACTIONS[hoveredChipLabel] || `Let's work on ${hoveredChipLabel}!`,
      };
    }
    if (activeState === 'typing') {
      return {
        tone: 'listening',
        icon: Sparkles,
        text: 'Listening closely...',
      };
    }
    return null;
  })();

  const BubbleIcon = bubble?.icon || Sparkles;

  const orbAnimate = (() => {
    if (activeState === 'celebrate') {
      return {
        y: [12, -16, 4, -8, 0],
        scale: [0.9, 1.12, 0.98, 1.05, 1],
        rotate: [0, -8, 8, -3, 0],
      };
    }
    if (activeState === 'boop') {
      return {
        y: [0, -14, 2, -5, 0],
        scale: [1, 1.13, 0.95, 1.05, 1],
        rotate: [0, -10, 10, -4, 0],
      };
    }
    if (activeState === 'hover') {
      return {
        y: [0, -6, 0],
        scale: 1.08,
        rotate: [0, -2.5, 2.5, 0],
      };
    }
    if (activeState === 'chip') {
      return {
        y: -4,
        scale: 1.06,
        rotate: [0, -3, 3, 0],
      };
    }
    if (activeState === 'typing') {
      return {
        y: 2,
        scale: 1.04,
        rotate: 0,
      };
    }
    return {
      y: [0, -5, 0],
      scale: 1,
      rotate: 0,
    };
  })();

  const orbTransition = (() => {
    if (activeState === 'celebrate' || activeState === 'boop') {
      return { duration: 0.72, ease: [0.22, 1, 0.36, 1] };
    }
    if (activeState === 'hover' || activeState === 'chip') {
      return {
        y: { duration: 1.8, repeat: Infinity, ease: 'easeInOut' },
        rotate: { duration: 2.0, repeat: Infinity, ease: 'easeInOut' },
        scale: { duration: 0.25 },
      };
    }
    return {
      y: { duration: 4.2, repeat: Infinity, ease: 'easeInOut' },
      scale: { duration: 0.3 },
      rotate: { duration: 0.3 },
    };
  })();

  const haloColor = activeState === 'celebrate' ? '#10b981' : accentColor;

  return (
    <div
      ref={containerRef}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      onMouseMove={handleMouseMove}
      onClick={handleClick}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          handleClick();
        }
      }}
      aria-label="Interactive Chanakya AI mascot"
      className="relative flex items-center justify-center cursor-pointer mb-4 mx-auto w-36 h-36 select-none"
      style={{ perspective: 700 }}
    >
      {/* Floating Speech Reaction Bubble */}
      <AnimatePresence mode="wait">
        {bubble && (
          <motion.div
            key={`${activeState}-${bubble.text}`}
            initial={{ opacity: 0, y: 8, scale: 0.88 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -4, scale: 0.92 }}
            transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
            className={`pointer-events-none absolute -top-9 left-1/2 z-30 -translate-x-1/2 flex items-center gap-1.5 rounded-full border px-3 py-1 text-[11px] font-semibold shadow-lg backdrop-blur-md whitespace-nowrap ${
              bubble.tone === 'success'
                ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                : 'app-popover text-[var(--app-ink)]'
            }`}
          >
            <BubbleIcon
              size={12}
              className="shrink-0"
              style={{ color: bubble.tone === 'success' ? '#10b981' : accentColor }}
            />
            <span>{bubble.text}</span>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Breathing / Active Energy Aura */}
      <motion.div
        animate={
          awake
            ? { scale: [1, 1.24, 1], opacity: [0.45, 0.82, 0.45] }
            : { scale: [1, 1.07, 1], opacity: [0.2, 0.42, 0.2] }
        }
        transition={{
          duration: awake ? 1.5 : 3.8,
          repeat: Infinity,
          ease: 'easeInOut',
        }}
        className="pointer-events-none absolute inset-1 rounded-full blur-2xl"
        style={{
          background: `radial-gradient(circle, ${haloColor} 0%, transparent 70%)`,
        }}
      />

      {/* Spinning Dashed Accent Ring when Awake */}
      <AnimatePresence>
        {awake && (
          <motion.svg
            key="awake-ring"
            viewBox="0 0 144 144"
            initial={{ opacity: 0, scale: 0.88 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.9 }}
            transition={{ duration: 0.25 }}
            className="pointer-events-none absolute inset-0 h-full w-full auth-orbit-cw"
            style={{ animationDuration: activeState === 'celebrate' ? '10s' : '18s' }}
            aria-hidden="true"
          >
            <circle
              cx="72"
              cy="72"
              r="65"
              fill="none"
              stroke={haloColor}
              strokeOpacity="0.45"
              strokeWidth="1.5"
              strokeDasharray="5 6"
            />
          </motion.svg>
        )}
      </AnimatePresence>

      {/* Celebration / Boop Shockwave Ring */}
      <AnimatePresence>
        {(activeState === 'boop' || activeState === 'celebrate') && (
          <motion.span
            key={`wave-${boopTick}-${activeState}`}
            initial={{ scale: 0.72, opacity: 0.85 }}
            animate={{ scale: 1.55, opacity: 0 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.7, ease: 'easeOut' }}
            className="pointer-events-none absolute h-28 w-28 rounded-full border-2"
            style={{ borderColor: haloColor }}
          />
        )}
      </AnimatePresence>

      {/* Mini Sparkles on Hover / Boop / Celebrate */}
      <AnimatePresence>
        {(activeState === 'hover' || activeState === 'boop' || activeState === 'celebrate') &&
          SPARKLE_POINTS.map((pt, idx) => (
            <motion.span
              key={`wsp-${idx}-${boopTick}`}
              initial={{ opacity: 0, scale: 0.3, x: pt.x * 0.5, y: pt.y * 0.5 }}
              animate={{
                opacity: [0, 1, 0.35, 1, 0],
                scale: [0.4, 1.15, 0.85, 1, 0.4],
                x: pt.x,
                y: [pt.y, pt.y - 7, pt.y],
              }}
              exit={{ opacity: 0, scale: 0 }}
              transition={{
                duration: 1.6,
                delay: pt.delay,
                repeat: Infinity,
                ease: 'easeInOut',
              }}
              className="pointer-events-none absolute z-20"
              style={{ color: haloColor }}
            >
              <Sparkles size={idx % 2 === 0 ? 13 : 10} />
            </motion.span>
          ))}
      </AnimatePresence>

      {/* 3D Tilt + Animated Orb Container */}
      <motion.div
        animate={{ rotateX: tilt.rx, rotateY: tilt.ry }}
        transition={{ type: 'spring', stiffness: 260, damping: 18 }}
        className="relative z-10"
      >
        <motion.div
          key={`orb-${boopTick}-${celebrateMode || 'base'}`}
          animate={orbAnimate}
          transition={orbTransition}
          className="w-28 h-28 rounded-full border-2 flex items-center justify-center overflow-hidden shadow-2xl"
          style={{
            borderColor: `${haloColor}75`,
            boxShadow: awake ? `0 0 38px ${haloColor}55` : `0 0 28px ${haloColor}30`,
            background: '#000',
          }}
        >
          <AnimatePresence mode="wait">
            {!awake ? (
              <motion.img
                key="default"
                src={defaultAvatar}
                alt="Chanakya Meditating"
                draggable={false}
                className="w-full h-full object-cover"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={{ duration: 0.25 }}
              />
            ) : (
              <motion.img
                key="hover"
                src={hoverAvatar}
                alt="Chanakya Awake"
                draggable={false}
                className="w-full h-full object-cover"
                initial={{ opacity: 0, scale: 1.04 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={{ opacity: 0 }}
                transition={{ duration: 0.25 }}
              />
            )}
          </AnimatePresence>
        </motion.div>
      </motion.div>
    </div>
  );
}
