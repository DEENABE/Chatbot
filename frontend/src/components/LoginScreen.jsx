import React, { useEffect, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
  ArrowLeft,
  ArrowRight,
  Building2,
  Check,
  CheckCircle2,
  Cpu,
  Eye,
  EyeOff,
  GraduationCap,
  KeyRound,
  Lock,
  LogIn,
  Menu,
  Moon,
  Plus,
  Shield,
  ShieldCheck,
  Sun,
  User as UserIcon,
  UserPlus,
  Zap,
} from 'lucide-react';
import { useAppStore } from '../stores/useAppStore.js';
import { auth as authApi } from '../services/api.js';
import WindowControls from './WindowControls.jsx';
import ChanakyaLogo from './ChanakyaLogo.jsx';
import chanakyaHero from '../assets/chanakya_cosmic_hero.jpg';
import chanakyaLoginScene from '../assets/chanakya_login_scene.jpg';

const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 128;
const MIN_USERNAME_LENGTH = 2;
const REMEMBERED_USERNAME_KEY = 'chanakya-remembered-username';
const SPLASH_SEEN_KEY = 'chanakya-welcome-splash-seen';

function readStorage(key) {
  try {
    return typeof window !== 'undefined' ? window.localStorage?.getItem(key) || '' : '';
  } catch {
    return '';
  }
}

function writeStorage(key, value) {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    if (value) window.localStorage.setItem(key, value);
    else window.localStorage.removeItem(key);
  } catch {
    /* ignore storage restrictions */
  }
}

const ACCOUNT_TYPES = [
  {
    id: 'personal',
    title: 'Personal',
    subtitle: 'For Individual Use',
    defaultDepartment: 'Personal',
    icon: UserIcon,
  },
  {
    id: 'enterprise',
    title: 'Enterprise',
    subtitle: 'For Organizations',
    defaultDepartment: 'Engineering',
    icon: Building2,
  },
  {
    id: 'educational',
    title: 'Educational',
    subtitle: 'For Students & Faculty',
    defaultDepartment: 'Academic',
    icon: GraduationCap,
  },
];

const DEPARTMENT_SUGGESTIONS = [
  'IT',
  'Engineering',
  'Research',
  'Operations',
  'Finance',
  'HR',
  'Academic',
  'Personal',
];

const REGISTER_HIGHLIGHTS = [
  'Access All Features',
  'Local AI Assistant',
  'Secure & Private',
  '100% Offline',
];

// Deterministic glowing blue stardust particles floating gently across the scene
const BLUE_PARTICLES = [
  { left: '6%', top: '78%', size: 4, dur: '9.5s', delay: '-1.2s' },
  { left: '12%', top: '62%', size: 6, dur: '11.2s', delay: '-4.5s' },
  { left: '18%', top: '86%', size: 5, dur: '10.4s', delay: '-2.8s' },
  { left: '25%', top: '44%', size: 4, dur: '8.8s', delay: '-6.1s' },
  { left: '31%', top: '72%', size: 7, dur: '13.0s', delay: '-3.4s' },
  { left: '38%', top: '28%', size: 5, dur: '9.2s', delay: '-5.0s' },
  { left: '44%', top: '64%', size: 4, dur: '10.8s', delay: '-7.3s' },
  { left: '49%', top: '38%', size: 6, dur: '12.4s', delay: '-2.1s' },
  { left: '54%', top: '82%', size: 5, dur: '9.8s', delay: '-8.2s' },
  { left: '60%', top: '24%', size: 4, dur: '11.6s', delay: '-4.0s' },
  { left: '66%', top: '52%', size: 6, dur: '10.2s', delay: '-6.6s' },
  { left: '72%', top: '88%', size: 5, dur: '12.0s', delay: '-1.8s' },
  { left: '78%', top: '32%', size: 4, dur: '9.4s', delay: '-5.5s' },
  { left: '84%', top: '70%', size: 6, dur: '11.8s', delay: '-3.1s' },
  { left: '90%', top: '46%', size: 5, dur: '10.6s', delay: '-7.8s' },
  { left: '94%', top: '80%', size: 4, dur: '8.9s', delay: '-2.4s' },
];

function PasswordChecklist({ password, isDark }) {
  const checks = [
    { label: 'At least 8 characters', ok: password.length >= MIN_PASSWORD_LENGTH, required: true },
    {
      label: 'Include uppercase & lowercase',
      ok: /[a-z]/.test(password) && /[A-Z]/.test(password),
    },
    { label: 'Include a number', ok: /\d/.test(password) },
    { label: 'Include a special character', ok: /[^A-Za-z0-9]/.test(password) },
  ];

  return (
    <ul className="space-y-1.5 pt-1 text-[11px]">
      {checks.map((item) => (
        <li key={item.label} className="flex items-center gap-2">
          <span
            className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-md transition-colors ${
              item.ok
                ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-400/40'
                : isDark
                  ? 'bg-blue-950/60 text-blue-300/40 border border-blue-400/20'
                  : 'bg-slate-100 text-slate-400 border border-slate-200'
            }`}
          >
            <Check size={10} strokeWidth={3} />
          </span>
          <span
            className={
              item.ok
                ? isDark
                  ? 'font-medium text-sky-100'
                  : 'font-medium text-slate-800'
                : isDark
                  ? 'text-blue-200/65'
                  : 'text-slate-500'
            }
          >
            {item.label}
          </span>
        </li>
      ))}
    </ul>
  );
}

export default function LoginScreen() {
  const initialRemembered = readStorage(REMEMBERED_USERNAME_KEY);

  // 'login' | 'splash' | 'register' | 'reset'
  const [view, setView] = useState('login');
  const [registerStep, setRegisterStep] = useState(1);
  const [resetStep, setResetStep] = useState('request');

  const [accountType, setAccountType] = useState('enterprise');
  const [username, setUsername] = useState(initialRemembered);
  const [rememberMe, setRememberMe] = useState(Boolean(initialRemembered));
  const [displayName, setDisplayName] = useState('');
  const [department, setDepartment] = useState('');
  const [resetToken, setResetToken] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [agreedTerms, setAgreedTerms] = useState(true);
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);

  const [error, setError] = useState('');
  const [info, setInfo] = useState('');
  const [loading, setLoading] = useState(false);
  const [parallax, setParallax] = useState({ x: 0, y: 0 });

  const [signInOptions, setSignInOptions] = useState({
    organizationSignIn: false,
    selfRegistration: true,
    loginHint: null,
  });

  useEffect(() => {
    let active = true;
    authApi
      .options()
      .then((response) => {
        if (active && response?.data) {
          setSignInOptions((current) => ({ ...current, ...response.data }));
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  const orgSignIn = signInOptions.organizationSignIn;

  const login = useAppStore((state) => state.login);
  const register = useAppStore((state) => state.register);
  const requestPasswordReset = useAppStore((state) => state.requestPasswordReset);
  const resetPasswordWithToken = useAppStore((state) => state.resetPasswordWithToken);
  const settings = useAppStore((state) => state.settings);
  const toggleTheme = useAppStore((state) => state.toggleTheme);
  const windowMode = useAppStore((state) => state.windowMode);
  const isDark = settings.theme === 'dark';

  const openView = (nextView) => {
    setView(nextView);
    setRegisterStep(1);
    setResetStep('request');
    setError('');
    setInfo('');
    setPassword('');
    setConfirmPassword('');
    setResetToken('');
    if (nextView !== 'splash') {
      writeStorage(SPLASH_SEEN_KEY, '1');
    }
  };

  const handlePointerMove = (e) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const nx = (e.clientX - rect.left) / rect.width - 0.5;
    const ny = (e.clientY - rect.top) / rect.height - 0.5;
    setParallax({ x: Number((-nx * 14).toFixed(1)), y: Number((-ny * 10).toFixed(1)) });
  };

  const startDrag = (event) => {
    if (
      windowMode === 'full' ||
      !window.electronAPI?.dragStart ||
      event.target.closest('button, input, select, a, label')
    )
      return;
    window.electronAPI.dragStart();
    const onMove = () => window.electronAPI.dragMove();
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      window.electronAPI.dragEnd();
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const handleLoginSubmit = async (e) => {
    e.preventDefault();
    setError('');
    setInfo('');
    setLoading(true);
    try {
      await login(username, password);
      writeStorage(REMEMBERED_USERNAME_KEY, rememberMe ? username.trim() : '');
    } catch (err) {
      setError(err.response?.data?.error || err.message || 'Invalid credentials.');
    } finally {
      setLoading(false);
    }
  };

  const handleRegisterNext = () => {
    setError('');
    if (registerStep === 1) {
      if (!department.trim()) {
        const picked = ACCOUNT_TYPES.find((t) => t.id === accountType);
        setDepartment(picked?.defaultDepartment || 'General');
      }
      setRegisterStep(2);
      return;
    }
    if (registerStep === 2) {
      if (username.trim().length < MIN_USERNAME_LENGTH) {
        setError(`Username must be at least ${MIN_USERNAME_LENGTH} characters.`);
        return;
      }
      if (!department.trim()) {
        setError('Department or group is required.');
        return;
      }
      setRegisterStep(3);
    }
  };

  const handleRegisterSubmit = async (e) => {
    e.preventDefault();
    setError('');
    const trimmedUsername = username.trim();
    const trimmedDepartment = department.trim();

    if (trimmedUsername.length < MIN_USERNAME_LENGTH) {
      setError(`Username must be at least ${MIN_USERNAME_LENGTH} characters.`);
      return;
    }
    if (!trimmedDepartment) {
      setError('Department is required.');
      return;
    }
    if (password.length < MIN_PASSWORD_LENGTH) {
      setError(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
      return;
    }
    if (password.length > MAX_PASSWORD_LENGTH) {
      setError(`Password must be ${MAX_PASSWORD_LENGTH} characters or fewer.`);
      return;
    }
    if (password !== confirmPassword) {
      setError('Passwords do not match.');
      return;
    }
    if (!agreedTerms) {
      setError('Please accept the local offline privacy terms to continue.');
      return;
    }

    setLoading(true);
    try {
      await register(
        trimmedUsername,
        displayName.trim() || trimmedUsername,
        password,
        trimmedDepartment,
      );
      writeStorage(REMEMBERED_USERNAME_KEY, rememberMe ? trimmedUsername : '');
    } catch (err) {
      setError(err.response?.data?.error || err.message || 'Could not create account.');
    } finally {
      setLoading(false);
    }
  };

  const handleResetSubmit = async (e) => {
    e.preventDefault();
    setError('');
    setInfo('');

    if (resetStep === 'request') {
      if (!username.trim()) {
        setError('Please enter your username.');
        return;
      }
      setLoading(true);
      try {
        const message = await requestPasswordReset(username.trim());
        setInfo(
          message ||
            'If that account exists, a local reset code has been generated in your app storage folder.',
        );
        setResetStep('verify');
      } catch (err) {
        setError(err.response?.data?.error || err.message || 'Could not generate reset code.');
      } finally {
        setLoading(false);
      }
      return;
    }

    if (resetStep === 'verify') {
      if (!resetToken.trim()) {
        setError('Enter the reset code generated on this device.');
        return;
      }
      setResetStep('password');
      return;
    }

    if (resetStep === 'password') {
      if (password.length < MIN_PASSWORD_LENGTH) {
        setError(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
        return;
      }
      if (password !== confirmPassword) {
        setError('New passwords do not match.');
        return;
      }
      setLoading(true);
      try {
        await resetPasswordWithToken(resetToken.trim(), password);
        setResetStep('done');
        setPassword('');
        setConfirmPassword('');
        setResetToken('');
      } catch (err) {
        setError(err.response?.data?.error || err.message || 'Reset code invalid or expired.');
      } finally {
        setLoading(false);
      }
    }
  };

  const inputCls = 'auth-blue-input w-full rounded-xl py-3 pl-11 pr-4 text-[13.5px]';
  const iconCls = `pointer-events-none absolute left-3.5 top-1/2 h-[17px] w-[17px] -translate-y-1/2 ${
    isDark ? 'text-sky-300/75' : 'text-blue-500/80'
  }`;

  return (
    <div
      onMouseMove={handlePointerMove}
      onMouseLeave={() => setParallax({ x: 0, y: 0 })}
      className={`relative flex h-full w-full flex-col overflow-hidden select-none ${
        isDark ? 'auth-portal-dark' : 'auth-portal-light'
      }`}
    >
      {/* ==================== FULL-BLEED ANIMATED BLUE PANORAMIC BACKDROP ==================== */}
      <div className="pointer-events-none absolute inset-0 z-0 overflow-hidden" aria-hidden="true">
        {/* Parallax wrapper + slow Ken Burns breathing motion */}
        <div
          className="absolute -inset-4 transition-transform duration-700 ease-out"
          style={{
            transform: `translate3d(${parallax.x}px, ${parallax.y}px, 0)`,
          }}
        >
          <img
            src={chanakyaLoginScene}
            alt=""
            draggable={false}
            className="auth-scene-kenburns h-full w-full object-cover object-[24%_center]"
          />
        </div>

        {/* Theme-aware atmospheric depth veil (keeps portrait vivid, card legible) */}
        <div
          className="absolute inset-0"
          style={{
            background: isDark
              ? 'linear-gradient(102deg, rgba(4, 12, 36, 0.34) 0%, rgba(5, 16, 48, 0.24) 40%, rgba(4, 11, 34, 0.66) 72%, rgba(4, 10, 30, 0.78) 100%)'
              : 'linear-gradient(102deg, rgba(10, 26, 68, 0.26) 0%, rgba(219, 234, 254, 0.18) 42%, rgba(239, 246, 255, 0.68) 72%, rgba(239, 246, 255, 0.84) 100%)',
          }}
        />

        {/* Bottom-left legibility vignette for quote & feature bar */}
        <div
          className="absolute inset-x-0 bottom-0 h-[44%]"
          style={{
            background:
              'linear-gradient(180deg, rgba(4, 11, 32, 0) 0%, rgba(4, 11, 32, 0.58) 54%, rgba(3, 9, 28, 0.88) 100%)',
          }}
        />

        {/* Animated Cosmic Blue Aurora Layers */}
        <div className="auth-blue-aurora absolute -inset-12 mix-blend-screen" />
        <div className="auth-blue-aurora-2 absolute -inset-12 mix-blend-screen" />

        {/* Animated Flowing Electric-Blue Horizon Energy Waves */}
        <svg
          viewBox="0 0 1440 360"
          preserveAspectRatio="none"
          className="absolute inset-x-0 bottom-0 h-[38%] w-full opacity-75"
        >
          <defs>
            <linearGradient id="authBlueWaveGrad1" x1="0%" y1="0%" x2="100%" y2="0%">
              <stop offset="0%" stopColor="#1d4ed8" stopOpacity="0.1" />
              <stop offset="35%" stopColor="#38bdf8" stopOpacity="0.85" />
              <stop offset="68%" stopColor="#2563eb" stopOpacity="0.9" />
              <stop offset="100%" stopColor="#38bdf8" stopOpacity="0.15" />
            </linearGradient>
            <linearGradient id="authBlueWaveGrad2" x1="100%" y1="0%" x2="0%" y2="0%">
              <stop offset="0%" stopColor="#0ea5e9" stopOpacity="0.1" />
              <stop offset="50%" stopColor="#60a5fa" stopOpacity="0.65" />
              <stop offset="100%" stopColor="#1d4ed8" stopOpacity="0.1" />
            </linearGradient>
            <filter id="authWaveGlow" x="-10%" y="-40%" width="120%" height="180%">
              <feGaussianBlur stdDeviation="4" result="blur" />
              <feMerge>
                <feMergeNode in="blur" />
                <feMergeNode in="SourceGraphic" />
              </feMerge>
            </filter>
          </defs>
          <path
            d="M-40 270 C 240 180, 480 320, 780 230 C 1040 155, 1260 275, 1480 190"
            fill="none"
            stroke="url(#authBlueWaveGrad1)"
            strokeWidth="2.4"
            filter="url(#authWaveGlow)"
            className="auth-blue-wave-line"
          />
          <path
            d="M-40 315 C 290 245, 560 355, 890 268 C 1120 205, 1290 305, 1480 240"
            fill="none"
            stroke="url(#authBlueWaveGrad2)"
            strokeWidth="1.8"
            filter="url(#authWaveGlow)"
            className="auth-blue-wave-line-slow"
          />
        </svg>

        {/* Floating Luminous Blue Stardust Particles */}
        {BLUE_PARTICLES.map((p, idx) => (
          <span
            key={idx}
            className="auth-blue-particle"
            style={{
              left: p.left,
              top: p.top,
              width: `${p.size}px`,
              height: `${p.size}px`,
              '--dur': p.dur,
              '--delay': p.delay,
            }}
          />
        ))}
      </div>

      {/* ==================== TOP HEADER BAR ==================== */}
      <header
        onMouseDown={startDrag}
        className={`relative z-30 flex h-16 shrink-0 items-center justify-between gap-3 px-4 sm:px-7 ${
          window.electronAPI && windowMode !== 'full' ? 'cursor-move' : ''
        }`}
      >
        <div className="flex items-center gap-2.5">
          <button
            type="button"
            onClick={() => openView(view === 'login' ? 'splash' : 'login')}
            aria-label={view === 'login' ? 'View welcome overview' : 'Back to Login'}
            title={view === 'login' ? 'Welcome overview' : 'Back to Login'}
            className="flex h-10 w-10 items-center justify-center rounded-full border border-sky-300/25 bg-[#081333]/65 text-sky-100 backdrop-blur-md transition-all hover:border-sky-400/55 hover:bg-[#0d1f52]/80 cursor-pointer"
            style={{ color: '#e0f2fe' }}
          >
            {view === 'login' ? <Menu size={16} /> : <ArrowLeft size={16} />}
          </button>

          <button
            type="button"
            onClick={() => openView(view === 'splash' ? 'login' : 'splash')}
            className="flex items-center gap-2.5 rounded-2xl border border-sky-300/25 bg-[#081333]/65 px-3.5 py-1.5 backdrop-blur-md transition-all hover:border-sky-400/50 cursor-pointer"
          >
            <ChanakyaLogo size={30} />
            <div className="flex flex-col text-left leading-tight">
              <span className="text-[13.5px] font-extrabold tracking-wide uppercase">
                <span style={{ color: '#ffffff' }}>CHANAKYA </span>
                <span style={{ color: '#38bdf8' }}>AI</span>
              </span>
              <span
                className="text-[10px] font-medium tracking-wide"
                style={{ color: 'rgba(186, 230, 253, 0.8)' }}
              >
                Local &bull; Intelligent &bull; Personal
              </span>
            </div>
          </button>
        </div>

        <div className="flex items-center gap-2.5">
          <span
            className="hidden sm:inline-flex items-center gap-2 rounded-full border border-emerald-400/35 bg-[#072629]/75 px-3.5 py-1.5 text-xs font-semibold backdrop-blur-md shadow-[0_0_20px_rgba(16,185,129,0.22)]"
            style={{ color: '#6ee7b7' }}
          >
            <span className="h-2 w-2 rounded-full bg-emerald-400 animate-pulse shadow-[0_0_8px_#34d399]" />
            <span>100% Offline</span>
          </span>

          <button
            type="button"
            onClick={toggleTheme}
            role="switch"
            aria-checked={isDark}
            aria-label={isDark ? 'Switch to light mode' : 'Switch to dark mode'}
            title={isDark ? 'Switch to light mode' : 'Switch to dark mode'}
            className="flex h-10 items-center gap-1 rounded-full border border-sky-300/25 bg-[#081333]/65 p-1 backdrop-blur-md cursor-pointer"
          >
            <span
              className={`flex h-7 w-7 items-center justify-center rounded-full transition-all ${
                !isDark ? 'auth-btn-blue' : 'text-sky-200/70 hover:text-white'
              }`}
              style={!isDark ? undefined : { color: 'rgba(186, 230, 253, 0.78)' }}
            >
              <Sun size={13.5} />
            </span>
            <span
              className={`flex h-7 w-7 items-center justify-center rounded-full transition-all ${
                isDark ? 'auth-btn-blue' : 'text-sky-200/70 hover:text-white'
              }`}
              style={isDark ? undefined : { color: 'rgba(186, 230, 253, 0.78)' }}
            >
              <Moon size={13.5} />
            </span>
          </button>

          {window.electronAPI && <WindowControls />}
        </div>
      </header>

      {/* ==================== MAIN SPLIT STAGE ==================== */}
      <main className="relative z-10 flex min-h-0 flex-1 items-center overflow-y-auto px-5 py-4 sm:px-8 lg:px-12">
        <div className="mx-auto grid w-full max-w-[1280px] grid-cols-1 items-end gap-8 lg:grid-cols-12 lg:items-stretch lg:gap-10">
          {/* Left Scenic Column: Unobstructed Portrait + Bottom Quote & 3-Column Feature Bar */}
          <motion.div
            initial={{ opacity: 0, y: 18 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.55, ease: [0.22, 1, 0.36, 1] }}
            className="hidden lg:flex lg:col-span-6 flex-col justify-end pb-5 pr-4"
          >
            <div className="max-w-[465px] space-y-5">
              {/* Chanakya Quote floating over bottom-left scene */}
              <div className="text-center">
                <p
                  className="font-serif text-[25px] font-semibold italic tracking-wide drop-shadow-[0_3px_14px_rgba(0,0,0,0.65)]"
                  style={{ color: '#ffffff' }}
                >
                  <span className="mr-1.5 text-sky-400">“</span>
                  Knowledge is Power
                  <span className="ml-1.5 text-sky-400">”</span>
                </p>
                <p
                  className="mt-1 font-serif text-[15px] italic tracking-wider drop-shadow-[0_2px_10px_rgba(0,0,0,0.65)]"
                  style={{ color: 'rgba(219, 234, 254, 0.92)' }}
                >
                  — Chanakya
                </p>
              </div>

              {/* 3-Column Frosted Cosmic-Blue Feature Bar */}
              <div className="auth-blue-feature-bar grid grid-cols-3 divide-x divide-sky-300/20 rounded-2xl py-3.5 text-center">
                <div className="flex flex-col items-center gap-1.5 px-3">
                  <Zap
                    size={18}
                    className="text-sky-400 drop-shadow-[0_0_10px_rgba(56,189,248,0.8)]"
                  />
                  <span
                    className="text-xs font-semibold tracking-wide"
                    style={{ color: '#f0f9ff' }}
                  >
                    100% Offline
                  </span>
                </div>
                <div className="flex flex-col items-center gap-1.5 px-3">
                  <ShieldCheck
                    size={18}
                    className="text-emerald-400 drop-shadow-[0_0_10px_rgba(52,211,153,0.75)]"
                  />
                  <span
                    className="text-xs font-semibold tracking-wide"
                    style={{ color: '#f0f9ff' }}
                  >
                    Your Control
                  </span>
                </div>
                <div className="flex flex-col items-center gap-1.5 px-3">
                  <Lock
                    size={18}
                    className="text-blue-400 drop-shadow-[0_0_10px_rgba(96,165,250,0.85)]"
                  />
                  <span
                    className="text-xs font-semibold tracking-wide"
                    style={{ color: '#f0f9ff' }}
                  >
                    Local LLMs
                  </span>
                </div>
              </div>
            </div>
          </motion.div>

          {/* Right Floating Frosted Blue-Glass Auth Card */}
          <div className="col-span-1 flex w-full flex-col items-center justify-center lg:col-span-6 lg:items-end lg:pr-4">
            <AnimatePresence mode="wait">
              {/* ==================== 1. SIGN IN (DEFAULT) ==================== */}
              {view === 'login' && (
                <motion.div
                  key="login"
                  initial={{ opacity: 0, y: 18, scale: 0.98 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={{ opacity: 0, y: -12, scale: 0.98 }}
                  transition={{ duration: 0.35, ease: [0.22, 1, 0.36, 1] }}
                  className="auth-blue-glass-card w-full max-w-[460px] rounded-[28px] px-7 py-8 sm:px-9 sm:py-9"
                >
                  {/* Circular Chanakya Medallion + Flanking Glowing Blue Beams */}
                  <div className="mb-6 flex flex-col items-center text-center">
                    <div className="relative mb-4 flex w-full items-center justify-center">
                      <div className="h-[1.5px] flex-1 bg-gradient-to-r from-transparent via-blue-400/50 to-sky-400/95" />
                      <div className="relative mx-4 shrink-0">
                        <span
                          aria-hidden="true"
                          className="auth-blue-avatar-halo pointer-events-none absolute -inset-[3px] rounded-full"
                        />
                        <img
                          src={chanakyaHero}
                          alt="Chanakya AI"
                          className="relative h-[74px] w-[74px] rounded-full border-2 border-[#081333] object-cover object-top"
                        />
                      </div>
                      <div className="h-[1.5px] flex-1 bg-gradient-to-l from-transparent via-blue-400/50 to-sky-400/95" />
                    </div>

                    <h1 className="text-[28px] font-extrabold tracking-tight leading-tight">
                      <span className={isDark ? 'text-white' : 'text-slate-900'}>Welcome </span>
                      <span
                        className={
                          isDark
                            ? 'bg-gradient-to-r from-sky-300 via-blue-400 to-cyan-300 bg-clip-text text-transparent'
                            : 'bg-gradient-to-r from-blue-600 via-sky-500 to-blue-700 bg-clip-text text-transparent'
                        }
                      >
                        Back
                      </span>
                    </h1>
                    <p
                      className={`mt-1.5 text-[13px] ${
                        isDark ? 'text-blue-100/75' : 'text-slate-600'
                      }`}
                    >
                      {orgSignIn && signInOptions.loginHint
                        ? signInOptions.loginHint
                        : 'Continue your journey with your local AI assistant'}
                    </p>
                  </div>

                  <form onSubmit={handleLoginSubmit} className="space-y-4">
                    <div className="relative">
                      <UserIcon className={iconCls} />
                      <input
                        type="text"
                        value={username}
                        onChange={(e) => {
                          setUsername(e.target.value);
                          if (error) setError('');
                        }}
                        placeholder={orgSignIn ? 'Employee ID or username' : 'Username'}
                        aria-label={orgSignIn ? 'Employee ID or username' : 'Username'}
                        autoComplete="username"
                        required
                        autoFocus
                        className={inputCls}
                      />
                    </div>

                    <div className="relative">
                      <Lock className={iconCls} />
                      <input
                        type={showPassword ? 'text' : 'password'}
                        value={password}
                        onChange={(e) => {
                          setPassword(e.target.value);
                          if (error) setError('');
                        }}
                        placeholder="Password"
                        aria-label="Password"
                        autoComplete="current-password"
                        required
                        className={`${inputCls} pr-11`}
                      />
                      <button
                        type="button"
                        onClick={() => setShowPassword((v) => !v)}
                        aria-label={showPassword ? 'Hide password' : 'Show password'}
                        className={`absolute right-3.5 top-1/2 -translate-y-1/2 p-1 cursor-pointer transition-colors ${
                          isDark
                            ? 'text-blue-200/70 hover:text-sky-300'
                            : 'text-slate-400 hover:text-blue-600'
                        }`}
                      >
                        {showPassword ? <EyeOff size={16} /> : <Eye size={16} />}
                      </button>
                    </div>

                    <div className="flex items-center justify-between pt-0.5 text-[12.5px]">
                      <label className="inline-flex items-center gap-2 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={rememberMe}
                          onChange={(e) => setRememberMe(e.target.checked)}
                          className="sr-only"
                        />
                        <span
                          className={`flex h-4 w-4 items-center justify-center rounded border transition-all ${
                            rememberMe
                              ? 'auth-btn-blue border-transparent'
                              : isDark
                                ? 'border-blue-400/40 bg-blue-950/60'
                                : 'border-blue-300 bg-white'
                          }`}
                        >
                          {rememberMe && <Check size={10} strokeWidth={3} />}
                        </span>
                        <span className={isDark ? 'text-blue-100/85' : 'text-slate-700'}>
                          Remember me
                        </span>
                      </label>

                      <button
                        type="button"
                        onClick={() => openView('reset')}
                        className={`font-semibold hover:underline cursor-pointer ${
                          isDark ? 'text-sky-400' : 'text-blue-600'
                        }`}
                      >
                        Forgot password?
                      </button>
                    </div>

                    {error && (
                      <div
                        role="alert"
                        className="rounded-xl border border-red-500/35 bg-red-500/15 px-3.5 py-2.5 text-xs font-medium text-red-300"
                      >
                        {error}
                      </div>
                    )}
                    {info && !error && (
                      <div className="rounded-xl border border-emerald-400/35 bg-emerald-500/15 px-3.5 py-2.5 text-xs font-medium text-emerald-300">
                        {info}
                      </div>
                    )}

                    <button
                      type="submit"
                      disabled={loading}
                      className="auth-btn-blue flex w-full items-center justify-center gap-2 rounded-full py-3.5 text-[14.5px] font-bold tracking-wide cursor-pointer"
                    >
                      {loading ? (
                        <div className="h-4 w-4 animate-spin rounded-full border-2 border-white/30 border-t-white" />
                      ) : (
                        <>
                          <LogIn size={16} />
                          <span>Login</span>
                        </>
                      )}
                    </button>
                  </form>

                  {signInOptions.selfRegistration && (
                    <>
                      <div className="my-4 flex items-center gap-3">
                        <div
                          className={`h-px flex-1 ${
                            isDark
                              ? 'bg-gradient-to-r from-transparent via-sky-400/30 to-sky-400/20'
                              : 'bg-blue-200/80'
                          }`}
                        />
                        <span
                          className={`text-xs font-medium ${
                            isDark ? 'text-blue-200/70' : 'text-slate-400'
                          }`}
                        >
                          or
                        </span>
                        <div
                          className={`h-px flex-1 ${
                            isDark
                              ? 'bg-gradient-to-l from-transparent via-sky-400/30 to-sky-400/20'
                              : 'bg-blue-200/80'
                          }`}
                        />
                      </div>

                      <button
                        type="button"
                        onClick={() => openView('register')}
                        className={`flex w-full items-center justify-center gap-2 rounded-full border py-3 text-[13px] font-semibold transition-all cursor-pointer ${
                          isDark
                            ? 'border-sky-300/25 bg-blue-950/45 text-sky-100 hover:border-sky-400/55 hover:bg-blue-900/50'
                            : 'border-blue-200 bg-white/85 text-blue-700 hover:border-blue-400 hover:bg-blue-50/90'
                        }`}
                      >
                        <Plus size={15} />
                        <span>Create New Account</span>
                      </button>
                    </>
                  )}

                  <div
                    className={`mt-5 flex items-center justify-center gap-2 text-[11.5px] ${
                      isDark ? 'text-blue-100/75' : 'text-slate-500'
                    }`}
                  >
                    <ShieldCheck size={14} className="text-emerald-400 shrink-0" />
                    <span>Works 100% Offline — No Internet Required</span>
                  </div>
                </motion.div>
              )}

              {/* ==================== 2. WELCOME OVERVIEW SPLASH ==================== */}
              {view === 'splash' && (
                <motion.div
                  key="splash"
                  initial={{ opacity: 0, y: 16 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -10 }}
                  transition={{ duration: 0.3 }}
                  className="auth-blue-glass-card w-full max-w-[500px] rounded-[28px] p-7 text-center sm:p-9"
                >
                  <div className="mb-4 flex justify-center">
                    <ChanakyaLogo size={56} />
                  </div>
                  <h1 className="text-3xl font-extrabold tracking-tight sm:text-4xl">
                    <span className={isDark ? 'text-white' : 'text-slate-900'}>CHANAKYA </span>
                    <span className={isDark ? 'text-sky-400' : 'text-blue-600'}>AI</span>
                  </h1>
                  <p
                    className={`mt-1.5 text-xs font-semibold uppercase tracking-[0.22em] ${
                      isDark ? 'text-sky-300' : 'text-blue-600'
                    }`}
                  >
                    Think &bull; Analyze &bull; Automate &bull; Solve
                  </p>
                  <p
                    className={`mx-auto mt-3 max-w-sm text-[13px] leading-relaxed ${
                      isDark ? 'text-blue-100/80' : 'text-slate-600'
                    }`}
                  >
                    Your Private, Offline &amp; Secure Enterprise AI Assistant for documents,
                    coding, multi-language translation, and Windows automation.
                  </p>

                  <div className="mt-6 grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                    <div
                      className={`rounded-2xl border p-3 text-center ${
                        isDark
                          ? 'border-sky-400/20 bg-blue-950/50'
                          : 'border-blue-200/80 bg-white/80'
                      }`}
                    >
                      <Zap size={17} className="mx-auto mb-1.5 text-sky-400" />
                      <div
                        className={`text-xs font-bold ${isDark ? 'text-white' : 'text-slate-900'}`}
                      >
                        100% Offline
                      </div>
                      <div
                        className={`mt-0.5 text-[10.5px] ${
                          isDark ? 'text-blue-200/70' : 'text-slate-500'
                        }`}
                      >
                        No Internet Required
                      </div>
                    </div>
                    <div
                      className={`rounded-2xl border p-3 text-center ${
                        isDark
                          ? 'border-sky-400/20 bg-blue-950/50'
                          : 'border-blue-200/80 bg-white/80'
                      }`}
                    >
                      <Shield size={17} className="mx-auto mb-1.5 text-emerald-400" />
                      <div
                        className={`text-xs font-bold ${isDark ? 'text-white' : 'text-slate-900'}`}
                      >
                        Enterprise Ready
                      </div>
                      <div
                        className={`mt-0.5 text-[10.5px] ${
                          isDark ? 'text-blue-200/70' : 'text-slate-500'
                        }`}
                      >
                        Role &amp; Policy Control
                      </div>
                    </div>
                    <div
                      className={`rounded-2xl border p-3 text-center ${
                        isDark
                          ? 'border-sky-400/20 bg-blue-950/50'
                          : 'border-blue-200/80 bg-white/80'
                      }`}
                    >
                      <Cpu size={17} className="mx-auto mb-1.5 text-blue-400" />
                      <div
                        className={`text-xs font-bold ${isDark ? 'text-white' : 'text-slate-900'}`}
                      >
                        Multi-Model
                      </div>
                      <div
                        className={`mt-0.5 text-[10.5px] ${
                          isDark ? 'text-blue-200/70' : 'text-slate-500'
                        }`}
                      >
                        Ollama Local LLMs
                      </div>
                    </div>
                  </div>

                  <div className="mt-7 flex flex-col items-center gap-2.5 sm:flex-row sm:justify-center">
                    <button
                      type="button"
                      onClick={() => openView('login')}
                      className="auth-btn-blue inline-flex w-full items-center justify-center gap-2 rounded-full px-8 py-3 text-sm font-bold cursor-pointer sm:w-auto"
                    >
                      <span>Get Started</span>
                      <ArrowRight size={16} />
                    </button>
                    {signInOptions.selfRegistration && (
                      <button
                        type="button"
                        onClick={() => openView('register')}
                        className={`inline-flex w-full items-center justify-center gap-2 rounded-full border px-6 py-3 text-xs font-semibold cursor-pointer sm:w-auto ${
                          isDark
                            ? 'border-sky-300/25 bg-blue-950/45 text-sky-100 hover:border-sky-400/55'
                            : 'border-blue-200 bg-white/85 text-blue-700 hover:border-blue-400'
                        }`}
                      >
                        <UserPlus size={14} />
                        <span>Create Account</span>
                      </button>
                    )}
                  </div>
                </motion.div>
              )}

              {/* ==================== 3. MULTI-STEP CREATE ACCOUNT ==================== */}
              {view === 'register' && (
                <motion.div
                  key="register"
                  initial={{ opacity: 0, y: 16 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -10 }}
                  transition={{ duration: 0.3 }}
                  className="auth-blue-glass-card w-full max-w-[490px] rounded-[28px] p-6 sm:p-8"
                >
                  <div className="mb-5">
                    <div
                      className={`flex items-center justify-between text-[11px] font-semibold ${
                        isDark ? 'text-sky-400' : 'text-blue-600'
                      }`}
                    >
                      <span>Create Account — Step {registerStep} of 3</span>
                      <span className="flex gap-1">
                        {[1, 2, 3].map((step) => (
                          <span
                            key={step}
                            className={`h-1.5 rounded-full transition-all ${
                              step === registerStep
                                ? 'w-5 bg-sky-400'
                                : step < registerStep
                                  ? 'w-2.5 bg-emerald-400'
                                  : isDark
                                    ? 'w-2.5 bg-blue-400/25'
                                    : 'w-2.5 bg-blue-200'
                            }`}
                          />
                        ))}
                      </span>
                    </div>
                    <h2
                      className={`mt-1.5 text-xl font-extrabold tracking-tight ${
                        isDark ? 'text-white' : 'text-slate-900'
                      }`}
                    >
                      {registerStep === 1
                        ? 'Choose Workspace Type'
                        : registerStep === 2
                          ? 'User Information'
                          : 'Set Password'}
                    </h2>
                    <p
                      className={`mt-0.5 text-xs ${isDark ? 'text-blue-100/75' : 'text-slate-600'}`}
                    >
                      {registerStep === 1
                        ? 'Join the Chanakya AI local offline workspace'
                        : registerStep === 2
                          ? 'Basic details to personalize your local profile'
                          : 'Create a strong password for your local account'}
                    </p>
                  </div>

                  <form onSubmit={handleRegisterSubmit} className="space-y-3.5">
                    {registerStep === 1 && (
                      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                        {ACCOUNT_TYPES.map((type) => {
                          const Icon = type.icon;
                          const selected = accountType === type.id;
                          return (
                            <button
                              key={type.id}
                              type="button"
                              onClick={() => setAccountType(type.id)}
                              className={`flex flex-col items-center rounded-2xl border p-3.5 text-center transition-all cursor-pointer ${
                                selected
                                  ? isDark
                                    ? 'border-sky-400 bg-blue-500/20 shadow-[0_0_22px_rgba(56,189,248,0.28)]'
                                    : 'border-blue-500 bg-blue-50 shadow-[0_0_16px_rgba(37,99,235,0.18)]'
                                  : isDark
                                    ? 'border-sky-300/20 bg-blue-950/45 hover:border-sky-400/45'
                                    : 'border-blue-200/80 bg-white/80 hover:border-blue-300'
                              }`}
                            >
                              <span
                                className={`mb-2 flex h-10 w-10 items-center justify-center rounded-xl ${
                                  selected
                                    ? 'auth-btn-blue'
                                    : isDark
                                      ? 'bg-blue-900/60 text-sky-300'
                                      : 'bg-blue-50 text-blue-600'
                                }`}
                              >
                                <Icon size={18} />
                              </span>
                              <span
                                className={`text-xs font-bold ${
                                  isDark ? 'text-white' : 'text-slate-900'
                                }`}
                              >
                                {type.title}
                              </span>
                              <span
                                className={`mt-0.5 text-[10px] ${
                                  isDark ? 'text-blue-200/70' : 'text-slate-500'
                                }`}
                              >
                                {type.subtitle}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    )}

                    {registerStep === 2 && (
                      <div className="space-y-3">
                        <div className="relative">
                          <UserIcon className={iconCls} />
                          <input
                            type="text"
                            value={username}
                            onChange={(e) => {
                              setUsername(e.target.value);
                              if (error) setError('');
                            }}
                            placeholder="Username *"
                            aria-label="Username"
                            required
                            autoFocus
                            className={inputCls}
                          />
                        </div>

                        <div className="relative">
                          <UserIcon className={iconCls} />
                          <input
                            type="text"
                            value={displayName}
                            onChange={(e) => setDisplayName(e.target.value)}
                            placeholder="Display Name (e.g. Mariya)"
                            aria-label="Display Name"
                            className={inputCls}
                          />
                        </div>

                        <div className="relative">
                          <Building2 className={iconCls} />
                          <input
                            type="text"
                            list="chanakya-dept-suggestions"
                            value={department}
                            onChange={(e) => {
                              setDepartment(e.target.value);
                              if (error) setError('');
                            }}
                            placeholder="Department / Group (e.g. IT, Engineering)"
                            aria-label="Department"
                            maxLength={120}
                            required
                            className={inputCls}
                          />
                          <datalist id="chanakya-dept-suggestions">
                            {DEPARTMENT_SUGGESTIONS.map((d) => (
                              <option key={d} value={d} />
                            ))}
                          </datalist>
                        </div>
                      </div>
                    )}

                    {registerStep === 3 && (
                      <div className="space-y-3">
                        <div className="relative">
                          <Lock className={iconCls} />
                          <input
                            type={showPassword ? 'text' : 'password'}
                            value={password}
                            onChange={(e) => {
                              setPassword(e.target.value);
                              if (error) setError('');
                            }}
                            placeholder="Password"
                            aria-label="Password"
                            autoComplete="new-password"
                            required
                            autoFocus
                            className={`${inputCls} pr-11`}
                          />
                          <button
                            type="button"
                            onClick={() => setShowPassword((v) => !v)}
                            aria-label={showPassword ? 'Hide password' : 'Show password'}
                            className={`absolute right-3.5 top-1/2 -translate-y-1/2 p-1 cursor-pointer ${
                              isDark ? 'text-blue-200/70 hover:text-sky-300' : 'text-slate-400'
                            }`}
                          >
                            {showPassword ? <EyeOff size={15} /> : <Eye size={15} />}
                          </button>
                        </div>

                        <div className="relative">
                          <Lock className={iconCls} />
                          <input
                            type={showConfirmPassword ? 'text' : 'password'}
                            value={confirmPassword}
                            onChange={(e) => {
                              setConfirmPassword(e.target.value);
                              if (error) setError('');
                            }}
                            placeholder="Confirm Password"
                            aria-label="Confirm Password"
                            autoComplete="new-password"
                            required
                            className={`${inputCls} pr-11`}
                          />
                          <button
                            type="button"
                            onClick={() => setShowConfirmPassword((v) => !v)}
                            aria-label={
                              showConfirmPassword ? 'Hide confirm password' : 'Show confirm password'
                            }
                            className={`absolute right-3.5 top-1/2 -translate-y-1/2 p-1 cursor-pointer ${
                              isDark ? 'text-blue-200/70 hover:text-sky-300' : 'text-slate-400'
                            }`}
                          >
                            {showConfirmPassword ? <EyeOff size={15} /> : <Eye size={15} />}
                          </button>
                        </div>

                        <PasswordChecklist password={password} isDark={isDark} />

                        <label className="flex items-center gap-2 pt-1 text-[11.5px] cursor-pointer">
                          <input
                            type="checkbox"
                            checked={agreedTerms}
                            onChange={(e) => setAgreedTerms(e.target.checked)}
                            className="sr-only"
                          />
                          <span
                            className={`flex h-4 w-4 shrink-0 items-center justify-center rounded border ${
                              agreedTerms
                                ? 'auth-btn-blue border-transparent'
                                : 'border-blue-400/40 bg-blue-950/60'
                            }`}
                          >
                            {agreedTerms && <Check size={10} strokeWidth={3} />}
                          </span>
                          <span className={isDark ? 'text-blue-100/75' : 'text-slate-600'}>
                            I understand my data &amp; credentials stay 100% local on this device.
                          </span>
                        </label>
                      </div>
                    )}

                    {error && (
                      <div
                        role="alert"
                        className="rounded-xl border border-red-500/35 bg-red-500/15 px-3.5 py-2 text-xs font-medium text-red-300"
                      >
                        {error}
                      </div>
                    )}

                    <div className="flex items-center gap-2.5 pt-2">
                      {registerStep > 1 && (
                        <button
                          type="button"
                          onClick={() => {
                            setError('');
                            setRegisterStep((s) => Math.max(1, s - 1));
                          }}
                          className={`inline-flex items-center gap-1.5 rounded-full border px-4 py-2.5 text-xs font-semibold cursor-pointer ${
                            isDark
                              ? 'border-sky-300/25 bg-blue-950/45 text-sky-100 hover:border-sky-400/55'
                              : 'border-blue-200 bg-white/85 text-blue-700'
                          }`}
                        >
                          <ArrowLeft size={14} />
                          <span>Back</span>
                        </button>
                      )}

                      {registerStep < 3 ? (
                        <button
                          type="button"
                          onClick={handleRegisterNext}
                          className="auth-btn-blue flex flex-1 items-center justify-center gap-2 rounded-full py-3 text-xs font-bold cursor-pointer"
                        >
                          <span>Next</span>
                          <ArrowRight size={14} />
                        </button>
                      ) : (
                        <button
                          type="submit"
                          disabled={loading}
                          className="auth-btn-blue flex flex-1 items-center justify-center gap-2 rounded-full py-3 text-xs font-bold cursor-pointer"
                        >
                          {loading ? (
                            <div className="h-4 w-4 animate-spin rounded-full border-2 border-white/30 border-t-white" />
                          ) : (
                            <>
                              <span>Create Account</span>
                              <Check size={15} />
                            </>
                          )}
                        </button>
                      )}
                    </div>
                  </form>

                  {/* Compact Feature Badges */}
                  <div className="mt-4 flex flex-wrap items-center justify-center gap-x-3 gap-y-1 text-[10.5px]">
                    {REGISTER_HIGHLIGHTS.map((item) => (
                      <span
                        key={item}
                        className={`inline-flex items-center gap-1 ${
                          isDark ? 'text-blue-200/75' : 'text-slate-500'
                        }`}
                      >
                        <CheckCircle2 size={11} className="text-emerald-400" />
                        <span>{item}</span>
                      </span>
                    ))}
                  </div>

                  <div
                    className={`mt-4 text-center text-xs ${
                      isDark ? 'text-blue-100/75' : 'text-slate-600'
                    }`}
                  >
                    Already have an account?{' '}
                    <button
                      type="button"
                      onClick={() => openView('login')}
                      className={`font-semibold hover:underline cursor-pointer ${
                        isDark ? 'text-sky-400' : 'text-blue-600'
                      }`}
                    >
                      Login
                    </button>
                  </div>
                </motion.div>
              )}

              {/* ==================== 4. FORGOT / RESET PASSWORD ==================== */}
              {view === 'reset' && (
                <motion.div
                  key="reset"
                  initial={{ opacity: 0, y: 16 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -10 }}
                  transition={{ duration: 0.3 }}
                  className="auth-blue-glass-card w-full max-w-[460px] rounded-[28px] p-6 sm:p-8"
                >
                  {resetStep === 'done' ? (
                    <div className="flex flex-col items-center py-4 text-center">
                      <span className="mb-4 flex h-16 w-16 items-center justify-center rounded-full border-2 border-emerald-400/50 bg-emerald-500/15 text-emerald-400 shadow-[0_0_28px_rgba(16,185,129,0.35)]">
                        <CheckCircle2 size={34} />
                      </span>
                      <h2
                        className={`text-2xl font-extrabold ${
                          isDark ? 'text-white' : 'text-slate-900'
                        }`}
                      >
                        Password Updated!
                      </h2>
                      <p
                        className={`mt-2 text-xs ${
                          isDark ? 'text-blue-100/75' : 'text-slate-600'
                        }`}
                      >
                        Your password has been reset successfully. You can now sign in securely.
                      </p>
                      <button
                        type="button"
                        onClick={() => openView('login')}
                        className="auth-btn-blue mt-6 inline-flex items-center gap-2 rounded-full px-7 py-2.5 text-xs font-bold cursor-pointer"
                      >
                        <LogIn size={14} />
                        <span>Back to Login</span>
                      </button>
                    </div>
                  ) : (
                    <>
                      <div className="mb-5 flex flex-col items-center text-center">
                        <span className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl border border-sky-400/40 bg-blue-500/20 text-sky-300 shadow-[0_0_24px_rgba(56,189,248,0.32)]">
                          <KeyRound size={22} />
                        </span>
                        <h2
                          className={`text-xl font-extrabold ${
                            isDark ? 'text-white' : 'text-slate-900'
                          }`}
                        >
                          {resetStep === 'request'
                            ? 'Reset Your Password'
                            : resetStep === 'verify'
                              ? 'Enter Local Reset Code'
                              : 'Set New Password'}
                        </h2>
                        <p
                          className={`mt-1 text-xs ${
                            isDark ? 'text-blue-100/75' : 'text-slate-600'
                          }`}
                        >
                          {resetStep === 'request'
                            ? 'Enter your username to generate a local device reset code'
                            : resetStep === 'verify'
                              ? 'Paste the reset code written to your local device storage folder'
                              : 'Choose a strong new password for your account'}
                        </p>
                      </div>

                      <form onSubmit={handleResetSubmit} className="space-y-3.5">
                        {resetStep === 'request' && (
                          <div className="relative">
                            <UserIcon className={iconCls} />
                            <input
                              type="text"
                              value={username}
                              onChange={(e) => {
                                setUsername(e.target.value);
                                if (error) setError('');
                              }}
                              placeholder="Username"
                              aria-label="Username"
                              required
                              autoFocus
                              className={inputCls}
                            />
                          </div>
                        )}

                        {resetStep === 'verify' && (
                          <div className="relative">
                            <ShieldCheck className={iconCls} />
                            <input
                              type="text"
                              value={resetToken}
                              onChange={(e) => {
                                setResetToken(e.target.value);
                                if (error) setError('');
                              }}
                              placeholder="Paste reset code from this device"
                              aria-label="Reset code"
                              required
                              autoFocus
                              className={`${inputCls} font-mono tracking-wider`}
                            />
                          </div>
                        )}

                        {resetStep === 'password' && (
                          <div className="space-y-3">
                            <div className="relative">
                              <Lock className={iconCls} />
                              <input
                                type={showPassword ? 'text' : 'password'}
                                value={password}
                                onChange={(e) => {
                                  setPassword(e.target.value);
                                  if (error) setError('');
                                }}
                                placeholder="New Password"
                                aria-label="New Password"
                                autoComplete="new-password"
                                required
                                autoFocus
                                className={`${inputCls} pr-11`}
                              />
                              <button
                                type="button"
                                onClick={() => setShowPassword((v) => !v)}
                                aria-label={showPassword ? 'Hide password' : 'Show password'}
                                className="absolute right-3.5 top-1/2 -translate-y-1/2 p-1 text-blue-200/70 hover:text-sky-300 cursor-pointer"
                              >
                                {showPassword ? <EyeOff size={15} /> : <Eye size={15} />}
                              </button>
                            </div>

                            <div className="relative">
                              <Lock className={iconCls} />
                              <input
                                type={showConfirmPassword ? 'text' : 'password'}
                                value={confirmPassword}
                                onChange={(e) => {
                                  setConfirmPassword(e.target.value);
                                  if (error) setError('');
                                }}
                                placeholder="Confirm New Password"
                                aria-label="Confirm New Password"
                                autoComplete="new-password"
                                required
                                className={`${inputCls} pr-11`}
                              />
                              <button
                                type="button"
                                onClick={() => setShowConfirmPassword((v) => !v)}
                                aria-label={
                                  showConfirmPassword
                                    ? 'Hide confirm password'
                                    : 'Show confirm password'
                                }
                                className="absolute right-3.5 top-1/2 -translate-y-1/2 p-1 text-blue-200/70 hover:text-sky-300 cursor-pointer"
                              >
                                {showConfirmPassword ? <EyeOff size={15} /> : <Eye size={15} />}
                              </button>
                            </div>

                            <PasswordChecklist password={password} isDark={isDark} />
                          </div>
                        )}

                        {error && (
                          <div
                            role="alert"
                            className="rounded-xl border border-red-500/35 bg-red-500/15 px-3.5 py-2 text-xs font-medium text-red-300"
                          >
                            {error}
                          </div>
                        )}
                        {info && !error && (
                          <div className="rounded-xl border border-sky-400/35 bg-sky-500/15 px-3.5 py-2 text-xs font-medium text-sky-200">
                            {info}
                          </div>
                        )}

                        <button
                          type="submit"
                          disabled={loading}
                          className="auth-btn-blue flex w-full items-center justify-center gap-2 rounded-full py-3 text-xs font-bold cursor-pointer"
                        >
                          {loading ? (
                            <div className="h-4 w-4 animate-spin rounded-full border-2 border-white/30 border-t-white" />
                          ) : (
                            <>
                              <span>
                                {resetStep === 'request'
                                  ? 'Generate Reset Code'
                                  : resetStep === 'verify'
                                    ? 'Verify & Continue'
                                    : 'Update Password'}
                              </span>
                              <ArrowRight size={15} />
                            </>
                          )}
                        </button>
                      </form>

                      <div className="mt-4 text-center">
                        <button
                          type="button"
                          onClick={() => openView('login')}
                          className={`text-xs font-semibold hover:underline cursor-pointer ${
                            isDark ? 'text-sky-300' : 'text-blue-600'
                          }`}
                        >
                          &larr; Back to Login
                        </button>
                      </div>
                    </>
                  )}
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        </div>
      </main>
    </div>
  );
}
