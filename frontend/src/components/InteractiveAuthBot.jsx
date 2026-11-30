import React, { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import {
  AlertCircle,
  CheckCircle2,
  Eye,
  Loader2,
  Lock,
  Sparkles,
} from 'lucide-react';
import robotMascot from '../assets/auth_robot_mascot.png';

const HOVER_LINES_LOGIN = [
  'Hi there! Ready to sign in?',
  '100% offline & private on your PC!',
  'Click me for a high-five!',
  'Your local AI workspace awaits!',
];

const HOVER_LINES_REGISTER = [
  "Let's create your local account!",
  'Everything stays right on this machine!',
  'Almost ready to get started!',
];

const BOOP_LINES = [
  'Boop! Systems at 100%!',
  'High-five! Ready when you are!',
  'All circuits green & smiling!',
];

const SPARKLE_OFFSETS = [
  { x: -92, y: -78, delay: 0 },
  { x: 96, y: -64, delay: 0.06 },
  { x: -108, y: 12, delay: 0.12 },
  { x: 108, y: 22, delay: 0.16 },
  { x: -64, y: -112, delay: 0.2 },
  { x: 68, y: -104, delay: 0.24 },
];

/**
 * Interactive 3D Robot Mascot for Login & Register:
 * Reacts to hover (3D cursor tilt + bounce + sparkles + speech bubble),
 * click/boop, typing username/fields, password privacy shield,
 * login failure (shake + warning glow), loading (energetic spin/bob), and success.
 */
export default function InteractiveAuthBot({
  mood = 'idle', // 'idle' | 'typing' | 'password' | 'peeking' | 'loading' | 'error' | 'success'
  errorText = '',
  username = '',
  isRegister = false,
  isDark = false,
  orbitBadges = [],
}) {
  const stageRef = useRef(null);
  const [hovered, setHovered] = useState(false);
  const [boopTick, setBoopTick] = useState(0);
  const [boopActive, setBoopActive] = useState(false);
  const [hoverIdx, setHoverIdx] = useState(0);
  const [tilt, setTilt] = useState({ rx: 0, ry: 0, tx: 0, ty: 0 });
  const [errorShakeKey, setErrorShakeKey] = useState(0);

  const boopTimerRef = useRef(null);
  const prevErrorRef = useRef('');

  useEffect(() => () => clearTimeout(boopTimerRef.current), []);

  // Trigger a fresh shake animation whenever a new login/register error appears
  useEffect(() => {
    if (mood === 'error' && errorText && errorText !== prevErrorRef.current) {
      setErrorShakeKey((k) => k + 1);
    }
    prevErrorRef.current = errorText;
  }, [mood, errorText]);

  const handleMouseEnter = () => {
    setHovered(true);
    setHoverIdx((i) => i + 1);
  };

  const handleMouseLeave = () => {
    setHovered(false);
    setTilt({ rx: 0, ry: 0, tx: 0, ty: 0 });
  };

  const handleMouseMove = (event) => {
    const rect = stageRef.current?.getBoundingClientRect();
    if (!rect) return;
    const nx = ((event.clientX - rect.left) / rect.width - 0.5) * 2; // -1 .. 1
    const ny = ((event.clientY - rect.top) / rect.height - 0.5) * 2;
    setTilt({
      rx: -ny * 10,
      ry: nx * 12,
      tx: nx * 8,
      ty: ny * 6,
    });
  };

  const handleClick = () => {
    setBoopTick((n) => n + 1);
    setBoopActive(true);
    clearTimeout(boopTimerRef.current);
    boopTimerRef.current = setTimeout(() => setBoopActive(false), 1600);
  };

  // Resolve active visual state (error/loading/success take priority over idle/hover)
  const effectiveState =
    mood === 'error'
      ? 'error'
      : mood === 'loading'
        ? 'loading'
        : mood === 'success'
          ? 'success'
          : boopActive
            ? 'boop'
            : hovered
              ? 'hover'
              : mood;

  // Speech bubble copy + icon based on live reaction state
  const bubble = (() => {
    if (effectiveState === 'error') {
      return {
        tone: 'error',
        icon: AlertCircle,
        text: /password/i.test(errorText)
          ? 'Oops! Check your password and try again.'
          : /department/i.test(errorText)
            ? 'Please enter your department first!'
            : /user|account|credential|invalid/i.test(errorText)
              ? 'Hmm, credentials did not match — try again!'
              : 'Login failed — please check your details!',
      };
    }
    if (effectiveState === 'loading') {
      return {
        tone: 'loading',
        icon: Loader2,
        text: isRegister ? 'Creating your account...' : 'Signing you in...',
      };
    }
    if (effectiveState === 'success') {
      return {
        tone: 'success',
        icon: CheckCircle2,
        text: 'All set! Welcome aboard!',
      };
    }
    if (effectiveState === 'boop') {
      return {
        tone: 'accent',
        icon: Sparkles,
        text: BOOP_LINES[boopTick % BOOP_LINES.length],
      };
    }
    if (effectiveState === 'hover') {
      const lines = isRegister ? HOVER_LINES_REGISTER : HOVER_LINES_LOGIN;
      return {
        tone: 'accent',
        icon: Sparkles,
        text: lines[hoverIdx % lines.length],
      };
    }
    if (effectiveState === 'password') {
      return {
        tone: 'privacy',
        icon: Lock,
        text: "Don't worry — I'm not peeking!",
      };
    }
    if (effectiveState === 'peeking') {
      return {
        tone: 'accent',
        icon: Eye,
        text: 'Checking your password carefully!',
      };
    }
    if (effectiveState === 'typing') {
      const cleanName = username.trim().split(/\s+/)[0];
      return {
        tone: 'accent',
        icon: Sparkles,
        text: cleanName
          ? isRegister
            ? `Nice to meet you, ${cleanName}!`
            : `Welcome back, ${cleanName}!`
          : isRegister
            ? 'Fill in your details to join!'
            : 'Enter your username to continue!',
      };
    }
    return null;
  })();

  // Backlight color responds to reaction mood
  const backlight = (() => {
    if (effectiveState === 'error') {
      return isDark
        ? 'radial-gradient(circle, rgba(239,68,68,0.34) 0%, rgba(245,158,11,0.12) 48%, transparent 74%)'
        : 'radial-gradient(circle, rgba(239,68,68,0.22) 0%, rgba(254,202,202,0.45) 48%, transparent 74%)';
    }
    if (effectiveState === 'success' || effectiveState === 'password') {
      return isDark
        ? 'radial-gradient(circle, rgba(16,185,129,0.3) 0%, rgba(56,189,248,0.1) 48%, transparent 74%)'
        : 'radial-gradient(circle, rgba(16,185,129,0.22) 0%, rgba(209,250,229,0.5) 48%, transparent 74%)';
    }
    if (effectiveState === 'hover' || effectiveState === 'boop' || effectiveState === 'loading') {
      return isDark
        ? 'radial-gradient(circle, rgba(99,102,241,0.38) 0%, rgba(56,189,248,0.16) 46%, transparent 74%)'
        : 'radial-gradient(circle, rgba(99,102,241,0.24) 0%, rgba(224,231,255,0.75) 50%, transparent 75%)';
    }
    return isDark
      ? 'radial-gradient(circle, rgba(79,110,247,0.22) 0%, rgba(56,189,248,0.08) 45%, transparent 72%)'
      : 'radial-gradient(circle, rgba(255,255,255,0.92) 0%, rgba(226,232,240,0.35) 55%, transparent 75%)';
  })();

  const ringStrokeOuter =
    effectiveState === 'error'
      ? isDark
        ? 'rgba(248,113,113,0.48)'
        : 'rgba(220,38,38,0.34)'
      : effectiveState === 'success' || effectiveState === 'password'
        ? isDark
          ? 'rgba(52,211,153,0.45)'
          : 'rgba(5,150,105,0.32)'
        : effectiveState === 'hover' || effectiveState === 'boop' || effectiveState === 'loading'
          ? isDark
            ? 'rgba(129,140,248,0.52)'
            : 'rgba(79,70,229,0.34)'
          : isDark
            ? 'rgba(148,163,184,0.22)'
            : 'rgba(15,23,42,0.16)';

  // Mascot body motion keyframes per state
  const mascotAnimate = (() => {
    if (effectiveState === 'error') {
      return {
        x: [0, -14, 14, -10, 10, -4, 0],
        y: [0, 3, -2, 2, 0],
        rotate: [0, -7, 7, -4, 4, 0],
        scale: [1, 0.97, 1.02, 1],
      };
    }
    if (effectiveState === 'boop') {
      return {
        y: [0, -22, 4, -8, 0],
        rotate: [0, -10, 10, -4, 0],
        scale: [1, 1.12, 0.96, 1.05, 1],
      };
    }
    if (effectiveState === 'success') {
      return {
        y: [0, -20, 0, -10, 0],
        scale: [1, 1.1, 1, 1.05, 1],
        rotate: [0, -6, 6, 0],
      };
    }
    if (effectiveState === 'loading') {
      return {
        y: [0, -14, 0],
        scale: [1, 1.05, 1],
        rotate: [-3, 3, -3],
      };
    }
    if (effectiveState === 'hover') {
      return {
        y: [0, -12, 0],
        scale: 1.06,
        rotate: [0, -3.5, 3.5, 0],
      };
    }
    if (effectiveState === 'password') {
      return {
        x: -8,
        y: [0, -5, 0],
        rotate: -8,
        scale: 0.98,
      };
    }
    if (effectiveState === 'peeking') {
      return {
        x: 10,
        y: [0, -6, 0],
        rotate: 6,
        scale: 1.04,
      };
    }
    if (effectiveState === 'typing') {
      return {
        x: 8,
        y: [0, -6, 0],
        rotate: 4,
        scale: 1.03,
      };
    }
    return {
      x: 0,
      y: [0, -10, 0],
      rotate: 0,
      scale: 1,
    };
  })();

  const mascotTransition = (() => {
    if (effectiveState === 'error') {
      return { duration: 0.55, ease: 'easeInOut' };
    }
    if (effectiveState === 'boop' || effectiveState === 'success') {
      return { duration: 0.65, ease: [0.22, 1, 0.36, 1] };
    }
    if (effectiveState === 'loading') {
      return { duration: 1.4, repeat: Infinity, ease: 'easeInOut' };
    }
    if (effectiveState === 'hover') {
      return {
        y: { duration: 2.2, repeat: Infinity, ease: 'easeInOut' },
        rotate: { duration: 2.4, repeat: Infinity, ease: 'easeInOut' },
        scale: { duration: 0.25 },
      };
    }
    return {
      y: { duration: 4.4, repeat: Infinity, ease: 'easeInOut' },
      x: { duration: 0.35, ease: 'easeOut' },
      rotate: { duration: 0.35, ease: 'easeOut' },
      scale: { duration: 0.3, ease: 'easeOut' },
    };
  })();

  const showSparkles =
    effectiveState === 'hover' ||
    effectiveState === 'boop' ||
    effectiveState === 'success' ||
    effectiveState === 'loading';

  const bubbleClasses = (() => {
    if (!bubble) return '';
    if (bubble.tone === 'error') {
      return isDark
        ? 'bg-red-950/90 border-red-400/40 text-red-200 shadow-[0_12px_28px_rgba(239,68,68,0.28)]'
        : 'bg-red-50/95 border-red-300 text-red-700 shadow-[0_10px_26px_rgba(239,68,68,0.16)]';
    }
    if (bubble.tone === 'success' || bubble.tone === 'privacy') {
      return isDark
        ? 'bg-emerald-950/90 border-emerald-400/40 text-emerald-200 shadow-[0_12px_28px_rgba(16,185,129,0.25)]'
        : 'bg-emerald-50/95 border-emerald-300 text-emerald-800 shadow-[0_10px_26px_rgba(16,185,129,0.16)]';
    }
    return isDark
      ? 'bg-[#141b2d]/95 border-indigo-400/35 text-slate-100 shadow-[0_12px_28px_rgba(79,110,247,0.3)]'
      : 'bg-white/95 border-indigo-200 text-slate-800 shadow-[0_12px_28px_rgba(15,23,42,0.12)]';
  })();

  const BubbleIcon = bubble?.icon || Sparkles;

  return (
    <div
      ref={stageRef}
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
      aria-label="Interactive Chanakya AI assistant mascot"
      className="relative flex h-[430px] w-[430px] xl:h-[490px] xl:w-[490px] items-center justify-center cursor-pointer"
      style={{ perspective: 900 }}
    >
      {/* Dynamic Mood Radial Backlight */}
      <motion.div
        animate={{
          scale:
            effectiveState === 'hover' || effectiveState === 'boop' || effectiveState === 'loading'
              ? [1, 1.16, 1]
              : effectiveState === 'error'
                ? [1, 1.12, 1]
                : [1, 1.05, 1],
          opacity: effectiveState === 'idle' ? 0.85 : 1,
        }}
        transition={{
          duration: effectiveState === 'loading' ? 1.4 : 3.2,
          repeat: Infinity,
          ease: 'easeInOut',
        }}
        className="pointer-events-none absolute inset-10 rounded-full blur-3xl transition-colors duration-300"
        style={{ background: backlight }}
      />

      {/* Boop / Success Expanding Shockwave Ring */}
      <AnimatePresence>
        {(effectiveState === 'boop' || effectiveState === 'success') && (
          <motion.span
            key={`pulse-${boopTick}-${effectiveState}`}
            initial={{ scale: 0.55, opacity: 0.85 }}
            animate={{ scale: 1.38, opacity: 0 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.75, ease: 'easeOut' }}
            className={`pointer-events-none absolute h-64 w-64 rounded-full border-2 ${
              effectiveState === 'success' ? 'border-emerald-400/70' : 'border-indigo-400/70'
            }`}
          />
        )}
      </AnimatePresence>

      {/* Concentric Crisp SVG Dashed Orbital Rings */}
      <svg
        viewBox="0 0 480 480"
        className="pointer-events-none absolute inset-0 h-full w-full auth-orbit-cw"
        style={{
          animationDuration:
            effectiveState === 'loading'
              ? '14s'
              : effectiveState === 'hover' || effectiveState === 'boop'
                ? '26s'
                : '72s',
        }}
        aria-hidden="true"
      >
        <circle
          cx="240"
          cy="240"
          r="212"
          fill="none"
          stroke={ringStrokeOuter}
          strokeWidth={effectiveState === 'idle' ? '1.25' : '1.75'}
          strokeDasharray="5 7"
        />
      </svg>
      <svg
        viewBox="0 0 480 480"
        className="pointer-events-none absolute inset-0 h-full w-full auth-orbit-ccw"
        style={{
          animationDuration:
            effectiveState === 'loading'
              ? '10s'
              : effectiveState === 'hover' || effectiveState === 'boop'
                ? '20s'
                : '56s',
        }}
        aria-hidden="true"
      >
        <circle
          cx="240"
          cy="240"
          r="148"
          fill="none"
          stroke={ringStrokeOuter}
          strokeWidth="1.2"
          strokeDasharray="4 6"
          opacity="0.72"
        />
      </svg>

      {/* Live Speech Bubble Reacting to Hover / Typing / Password / Error / Loading */}
      <AnimatePresence mode="wait">
        {bubble && (
          <motion.div
            key={`${effectiveState}-${bubble.text}`}
            initial={{ opacity: 0, y: 10, scale: 0.9 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -6, scale: 0.92 }}
            transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
            className={`pointer-events-none absolute top-[5%] left-1/2 z-30 -translate-x-1/2 flex items-center gap-2 rounded-full border px-3.5 py-1.5 backdrop-blur-md ${bubbleClasses}`}
          >
            <BubbleIcon
              size={13}
              className={`shrink-0 ${effectiveState === 'loading' ? 'animate-spin' : ''}`}
            />
            <span className="whitespace-nowrap text-[11.5px] font-semibold tracking-tight">
              {bubble.text}
            </span>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Interactive Sparkle Particles on Hover / Click / Loading / Success */}
      <AnimatePresence>
        {showSparkles &&
          SPARKLE_OFFSETS.map((sp, idx) => (
            <motion.span
              key={`sp-${idx}-${boopTick}`}
              initial={{ opacity: 0, scale: 0.3, x: sp.x * 0.55, y: sp.y * 0.55 }}
              animate={{
                opacity: [0, 1, 0.4, 1, 0],
                scale: [0.4, 1.15, 0.85, 1, 0.4],
                x: sp.x,
                y: [sp.y, sp.y - 10, sp.y],
              }}
              exit={{ opacity: 0, scale: 0 }}
              transition={{
                duration: 1.8,
                delay: sp.delay,
                repeat: Infinity,
                ease: 'easeInOut',
              }}
              className="pointer-events-none absolute z-20 text-indigo-400"
            >
              <Sparkles size={idx % 2 === 0 ? 15 : 11} />
            </motion.span>
          ))}
      </AnimatePresence>

      {/* Soft Ground Shadow Beneath Floating Mascot */}
      <motion.div
        animate={{
          scaleX: effectiveState === 'boop' || effectiveState === 'loading' ? [0.9, 0.72, 0.9] : [1, 0.88, 1],
          opacity: [0.26, 0.16, 0.26],
        }}
        transition={{
          duration: effectiveState === 'loading' ? 1.4 : 4.6,
          repeat: Infinity,
          ease: 'easeInOut',
        }}
        className="pointer-events-none absolute bottom-[12%] h-7 w-40 rounded-full blur-xl"
        style={{
          background:
            effectiveState === 'error'
              ? 'rgba(239, 68, 68, 0.35)'
              : isDark
                ? 'rgba(0, 0, 0, 0.75)'
                : 'rgba(15, 23, 42, 0.24)',
        }}
      />

      {/* 3D Cursor-Tilt Wrapper around Floating Mascot */}
      <motion.div
        animate={{
          rotateX: tilt.rx,
          rotateY: tilt.ry,
          x: tilt.tx,
          y: tilt.ty,
        }}
        transition={{ type: 'spring', stiffness: 220, damping: 18, mass: 0.5 }}
        className="relative z-10 flex items-center justify-center"
      >
        <motion.img
          key={`bot-${errorShakeKey}-${boopTick}`}
          src={robotMascot}
          alt="Chanakya AI 3D Assistant Mascot"
          draggable={false}
          animate={mascotAnimate}
          transition={mascotTransition}
          className="h-[275px] w-[275px] xl:h-[315px] xl:w-[315px] object-contain"
          style={{
            filter:
              effectiveState === 'error'
                ? 'drop-shadow(0 20px 30px rgba(239,68,68,0.34))'
                : effectiveState === 'hover' || effectiveState === 'boop'
                  ? isDark
                    ? 'drop-shadow(0 26px 42px rgba(99,102,241,0.5))'
                    : 'drop-shadow(0 24px 32px rgba(79,70,229,0.24))'
                  : isDark
                    ? 'drop-shadow(0 24px 36px rgba(0,0,0,0.58))'
                    : 'drop-shadow(0 22px 26px rgba(15,23,42,0.16))',
          }}
        />
      </motion.div>

      {/* Three Floating Orbital Status Pills */}
      {orbitBadges.map((badge) => {
        const Icon = badge.icon;
        return (
          <motion.div
            key={badge.id}
            initial={{ opacity: 0, scale: 0.9, y: 10 }}
            animate={{
              opacity: 1,
              scale: hovered ? 1.05 : 1,
              y: [0, hovered ? -7 : -4, 0],
            }}
            transition={{
              opacity: { duration: 0.45, delay: badge.delay },
              scale: { duration: 0.25 },
              y: {
                duration: hovered ? badge.floatDuration * 0.65 : badge.floatDuration,
                repeat: Infinity,
                ease: 'easeInOut',
                delay: badge.delay,
              },
            }}
            className={`pointer-events-none absolute z-20 ${badge.position} flex items-center gap-2.5 rounded-full border pl-2 pr-4 py-1.5 backdrop-blur-md ${
              isDark
                ? 'bg-[#141b2d]/95 border-white/15 text-slate-100 shadow-[0_12px_28px_rgba(0,0,0,0.48)]'
                : 'bg-white/95 border-slate-200/90 text-slate-800 shadow-[0_10px_28px_rgba(15,23,42,0.10)]'
            }`}
          >
            <span
              className={`flex h-6 w-6 items-center justify-center rounded-full ${
                isDark ? badge.accentDark : badge.accentLight
              }`}
            >
              <Icon size={12} />
            </span>
            <span className="whitespace-nowrap text-[12px] font-semibold tracking-tight">
              {badge.label}
            </span>
          </motion.div>
        );
      })}
    </div>
  );
}
