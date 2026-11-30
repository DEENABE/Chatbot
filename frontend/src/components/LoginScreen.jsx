import React, { useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
  User as UserIcon,
  Building2,
  Lock,
  ArrowRight,
  UserPlus,
  LogIn,
  Sparkles,
  Shield,
  Eye,
  EyeOff,
  Sun,
  Moon,
  KeyRound,
  CheckCircle2,
  Zap,
  Bot,
  MessageSquare,
  Check,
} from 'lucide-react';
import { useAppStore } from '../stores/useAppStore.js';
import WindowControls from './WindowControls.jsx';
import InteractiveAuthBot from './InteractiveAuthBot.jsx';
import robotMascot from '../assets/auth_robot_mascot.png';
import chanakyaLogo from '../assets/chanakya_default.png';

// Mirrors authService.js's assertValidPassword / username-length rules so a
// bad value is caught here, with an immediate, specific message, instead of
// round-tripping to the server for a generic 400.
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 128;
const MIN_USERNAME_LENGTH = 2;
const REMEMBERED_USERNAME_KEY = 'chanakya-remembered-username';

function readRememberedUsername() {
  try {
    return typeof window !== 'undefined'
      ? window.localStorage?.getItem(REMEMBERED_USERNAME_KEY) || ''
      : '';
  } catch {
    return '';
  }
}

function saveRememberedUsername(value) {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    if (value) window.localStorage.setItem(REMEMBERED_USERNAME_KEY, value);
    else window.localStorage.removeItem(REMEMBERED_USERNAME_KEY);
  } catch {
    /* ignore storage restrictions */
  }
}

const ORBIT_BADGES = [
  {
    id: 'chat',
    label: 'Smart AI Chat',
    icon: MessageSquare,
    position: 'top-[9%] left-[-2%] xl:left-[0%]',
    accentLight: 'bg-[#141923] keep-white',
    accentDark: 'bg-indigo-500/25 text-indigo-300 border border-indigo-400/30',
    delay: 0.12,
    floatDuration: 4.4,
  },
  {
    id: 'fast',
    label: 'Fast & Offline',
    icon: Zap,
    position: 'bottom-[15%] left-[-6%] xl:left-[-4%]',
    accentLight: 'bg-[#141923] keep-white',
    accentDark: 'bg-sky-500/25 text-sky-300 border border-sky-400/30',
    delay: 0.24,
    floatDuration: 5.0,
  },
  {
    id: 'ready',
    label: 'Docs & Code Ready',
    icon: CheckCircle2,
    position: 'top-[43%] right-[-6%] xl:right-[-4%]',
    accentLight: 'bg-emerald-600 keep-white',
    accentDark: 'bg-emerald-500/25 text-emerald-300 border border-emerald-400/30',
    delay: 0.36,
    floatDuration: 4.8,
  },
];

export default function LoginScreen() {
  const initialRemembered = readRememberedUsername();
  const [isRegister, setIsRegister] = useState(false);
  const [isReset, setIsReset] = useState(false);
  // 'request' — enter the username, get a reset code generated.
  // 'confirm' — enter that code plus the new password.
  const [resetStep, setResetStep] = useState('request');
  const [username, setUsername] = useState(initialRemembered);
  const [rememberMe, setRememberMe] = useState(Boolean(initialRemembered));
  const [displayName, setDisplayName] = useState('');
  const [department, setDepartment] = useState('');
  const [resetToken, setResetToken] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState('');
  const [info, setInfo] = useState('');
  const [loading, setLoading] = useState(false);
  const [focusedField, setFocusedField] = useState(null);
  const [authSuccess, setAuthSuccess] = useState(false);

  const login = useAppStore((state) => state.login);
  const register = useAppStore((state) => state.register);
  const requestPasswordReset = useAppStore((state) => state.requestPasswordReset);
  const resetPasswordWithToken = useAppStore((state) => state.resetPasswordWithToken);
  const settings = useAppStore((state) => state.settings);
  const toggleTheme = useAppStore((state) => state.toggleTheme);
  const windowMode = useAppStore((state) => state.windowMode);
  const isDark = settings.theme === 'dark';

  const switchMode = (registerMode) => {
    setIsRegister(registerMode);
    setIsReset(false);
    setResetStep('request');
    setError('');
    setInfo('');
    // Password (and the register-only fields) are cleared on every mode
    // switch — carrying a value over silently, e.g. a short password typed
    // while testing Sign In, produced a confusing generic 400 on Register
    // with no indication the password itself was the reason. Username is
    // kept: the common case is the same person continuing with the same
    // name between Sign In and Register.
    setPassword('');
    setConfirmPassword('');
    setDisplayName('');
    setDepartment('');
    setResetToken('');
  };

  // Electron: the header bar doubles as the window's drag handle in windowed mode.
  const startDrag = (event) => {
    if (
      windowMode === 'full' ||
      !window.electronAPI?.dragStart ||
      event.target.closest('button, input, a, label')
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

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');
    setInfo('');
    setLoading(true);

    try {
      if (isReset) {
        if (resetStep === 'request') {
          const message = await requestPasswordReset(username);
          setInfo(
            message || 'If that account exists, a reset code has been generated on this device.',
          );
          setResetStep('confirm');
        } else {
          if (password !== confirmPassword) {
            throw new Error('New passwords do not match.');
          }
          await resetPasswordWithToken(resetToken, password);
          setInfo('Password updated. Sign in with your new password.');
          setIsReset(false);
          setResetStep('request');
          setResetToken('');
          setPassword('');
          setConfirmPassword('');
        }
      } else if (isRegister) {
        const trimmedUsername = username.trim();
        const trimmedDepartment = department.trim();
        if (trimmedUsername.length < MIN_USERNAME_LENGTH) {
          throw new Error(`Username must be at least ${MIN_USERNAME_LENGTH} characters.`);
        }
        if (!trimmedDepartment) {
          throw new Error('Department is required.');
        }
        if (password.length < MIN_PASSWORD_LENGTH) {
          throw new Error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
        }
        if (password.length > MAX_PASSWORD_LENGTH) {
          throw new Error(`Password must be ${MAX_PASSWORD_LENGTH} characters or fewer.`);
        }
        await register(username, displayName, password, trimmedDepartment);
        setAuthSuccess(true);
        saveRememberedUsername(rememberMe ? trimmedUsername : '');
      } else {
        await login(username, password);
        setAuthSuccess(true);
        saveRememberedUsername(rememberMe ? username.trim() : '');
      }
    } catch (err) {
      setError(err.response?.data?.error || err.message || 'Something went wrong');
    } finally {
      setLoading(false);
    }
  };

  const inputCls = isDark
    ? 'w-full rounded-xl border border-white/10 bg-[#1a2236] py-2.5 pl-10 pr-3.5 text-[13px] text-slate-100 placeholder:text-slate-500 transition-all focus:border-indigo-400/75 focus:bg-[#1f2840] focus:ring-4 focus:ring-indigo-500/15'
    : 'w-full rounded-xl border border-slate-200/95 bg-[#f5f7fb] py-2.5 pl-10 pr-3.5 text-[13px] text-slate-900 placeholder:text-slate-400 transition-all focus:border-slate-900/55 focus:bg-white focus:ring-4 focus:ring-slate-900/[0.06]';

  const iconCls = isDark
    ? 'pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400'
    : 'pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400';

  const heading = isReset ? 'Reset Password' : isRegister ? 'Create Account' : 'Welcome';
  const subtitle = isReset
    ? resetStep === 'request'
      ? 'Enter your username to generate a local reset code'
      : 'Enter your reset code and choose a new password'
    : isRegister
      ? 'Register your local account to get started'
      : 'Login to your account to continue';

  const botMood = error
    ? 'error'
    : loading
      ? 'loading'
      : authSuccess || (info && !isReset)
        ? 'success'
        : focusedField === 'password'
          ? showPassword
            ? 'peeking'
            : 'password'
          : focusedField === 'username' || focusedField === 'register'
            ? 'typing'
            : 'idle';

  return (
    <div
      className={`relative flex h-full w-full flex-col overflow-hidden select-none ${
        isDark ? 'auth-portal-dark' : 'auth-portal-light'
      }`}
    >
      {/* Top Portal Header Bar */}
      <header
        onMouseDown={startDrag}
        className={`relative z-30 flex h-16 shrink-0 items-center justify-between gap-3 px-4 sm:px-6 lg:px-8 border-b backdrop-blur-md ${
          isDark
            ? 'bg-[#0b0f1c]/80 border-white/10 shadow-[0_2px_18px_rgba(0,0,0,0.35)]'
            : 'bg-white/75 border-slate-900/10 shadow-[0_2px_14px_rgba(15,23,42,0.05)]'
        } ${window.electronAPI && windowMode !== 'full' ? 'cursor-move' : ''}`}
      >
        {/* Left: Brand Lockup + Division Pill */}
        <div className="flex items-center gap-2.5 sm:gap-3 min-w-0">
          <div
            className={`flex items-center gap-2 rounded-xl border px-2.5 py-1.5 shadow-sm ${
              isDark
                ? 'bg-[#151c2e] border-white/10'
                : 'bg-white border-slate-200/90'
            }`}
          >
            <img
              src={chanakyaLogo}
              alt="Chanakya AI"
              className="h-7 w-7 rounded-lg object-cover shrink-0"
            />
            <div className="leading-none pr-0.5">
              <div
                className={`text-[12px] font-extrabold tracking-tight ${
                  isDark ? 'text-slate-100' : 'text-slate-900'
                }`}
              >
                CHANAKYA
              </div>
              <div
                className={`text-[8.5px] font-semibold tracking-[0.16em] uppercase mt-0.5 ${
                  isDark ? 'text-indigo-300' : 'text-slate-500'
                }`}
              >
                AI Suite
              </div>
            </div>
          </div>

          <div
            className={`hidden sm:flex items-center gap-2 rounded-full px-3.5 py-1.5 shadow-sm ${
              isDark
                ? 'bg-white/10 border border-white/15 text-slate-100'
                : 'bg-[#141923] keep-white'
            }`}
          >
            <span
              className={`flex h-5 w-5 items-center justify-center rounded-full ${
                isDark ? 'bg-indigo-500/30 text-indigo-200' : 'bg-white/15 keep-white'
              }`}
            >
              <Bot size={11} />
            </span>
            <div className="leading-none">
              <div className="text-[9.5px] font-bold tracking-[0.14em] uppercase">
                AI WORKSPACE
              </div>
              <div className="text-[7.5px] font-medium tracking-[0.18em] uppercase opacity-70 mt-0.5">
                DESKTOP EDITION
              </div>
            </div>
          </div>
        </div>

        {/* Center: Portal Title & Subtitle */}
        <div className="pointer-events-none hidden md:flex flex-col items-center text-center absolute left-1/2 -translate-x-1/2">
          <h1
            className={`text-[14px] lg:text-[16px] font-extrabold tracking-[0.16em] uppercase ${
              isDark ? 'text-slate-100' : 'text-slate-900'
            }`}
          >
            CHANAKYA AI ASSISTANT
          </h1>
          <div
            className={`mt-0.5 flex items-center gap-2 text-[9px] font-semibold tracking-[0.26em] uppercase ${
              isDark ? 'text-slate-400' : 'text-slate-500'
            }`}
          >
            <span className="h-px w-5 bg-current opacity-35" />
            <span>PRIVATE OFFLINE AI PORTAL</span>
            <span className="h-px w-5 bg-current opacity-35" />
          </div>
        </div>

        {/* Right: Theme Switch + Desktop Window Controls */}
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={toggleTheme}
            role="switch"
            aria-checked={isDark}
            aria-label={isDark ? 'Switch to light mode' : 'Switch to dark mode'}
            title={isDark ? 'Switch to light mode' : 'Switch to dark mode'}
            className={`flex h-9 items-center gap-1 rounded-full border p-1 transition-all cursor-pointer ${
              isDark
                ? 'bg-white/[0.06] border-white/10 hover:bg-white/[0.1]'
                : 'bg-slate-100/90 border-slate-200/90 hover:bg-slate-200/70'
            }`}
          >
            <span
              className={`flex h-7 w-7 items-center justify-center rounded-full transition-all ${
                !isDark
                  ? 'bg-[#141923] keep-white shadow-sm'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Sun size={13} />
            </span>
            <span
              className={`flex h-7 w-7 items-center justify-center rounded-full transition-all ${
                isDark
                  ? 'bg-[#6366f1] keep-white shadow-sm'
                  : 'text-slate-500 hover:text-slate-800'
              }`}
            >
              <Moon size={13} />
            </span>
          </button>
          {window.electronAPI && <WindowControls />}
        </div>
      </header>

      {/* Main Split Workspace */}
      <main className="relative z-10 flex flex-1 min-h-0 w-full items-center justify-center overflow-y-auto px-4 py-5 sm:px-6 lg:px-12">
        <div className="mx-auto grid w-full max-w-[1120px] grid-cols-1 min-[880px]:grid-cols-12 items-center gap-6 lg:gap-10">
          {/* Left Column: Interactive 3D Mascot + Concentric Dashed Orbits + Floating Feature Pills */}
          <motion.div
            initial={{ opacity: 0, x: -20 }}
            animate={{ opacity: 1, x: 0 }}
            transition={{ duration: 0.55, ease: [0.22, 1, 0.36, 1] }}
            className="hidden min-[880px]:flex min-[880px]:col-span-6 lg:col-span-7 items-center justify-center"
          >
            <InteractiveAuthBot
              mood={botMood}
              errorText={error}
              username={displayName || username}
              isRegister={isRegister}
              isDark={isDark}
              orbitBadges={ORBIT_BADGES}
            />
          </motion.div>

          {/* Right Column: Elevated Auth Card */}
          <motion.div
            initial={{ opacity: 0, y: 18, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            transition={{ duration: 0.48, ease: [0.22, 1, 0.36, 1] }}
            className="col-span-1 min-[880px]:col-span-6 lg:col-span-5 flex flex-col items-center justify-center w-full"
          >
            {/* Compact Mascot Banner (shown only on narrow/windowed layouts < 880px) */}
            <div className="mb-3 flex min-[880px]:hidden items-center gap-3">
              <div className="relative flex h-14 w-14 items-center justify-center">
                <span
                  className={`absolute inset-0 rounded-full border border-dashed ${
                    isDark ? 'border-slate-400/30' : 'border-slate-500/30'
                  }`}
                />
                <motion.img
                  src={robotMascot}
                  alt="Chanakya AI Mascot"
                  whileHover={{ scale: 1.15, rotate: [-6, 6, 0] }}
                  animate={
                    botMood === 'error'
                      ? { x: [0, -6, 6, -4, 4, 0] }
                      : botMood === 'loading'
                        ? { y: [0, -5, 0] }
                        : { y: [0, -3, 0] }
                  }
                  transition={
                    botMood === 'error'
                      ? { duration: 0.45 }
                      : { duration: botMood === 'loading' ? 1 : 3, repeat: Infinity, ease: 'easeInOut' }
                  }
                  className="h-12 w-12 object-contain cursor-pointer"
                />
              </div>
              <div>
                <div
                  className={`text-xs font-extrabold tracking-[0.14em] uppercase ${
                    isDark ? 'text-slate-100' : 'text-slate-900'
                  }`}
                >
                  CHANAKYA AI ASSISTANT
                </div>
                <div
                  className={`text-[10px] font-medium ${
                    isDark ? 'text-slate-400' : 'text-slate-500'
                  }`}
                >
                  Private Offline AI Workspace
                </div>
              </div>
            </div>

            {/* White / Obsidian Auth Card */}
            <div
              className={`w-full max-w-[420px] rounded-[28px] border px-6 py-6 sm:px-8 sm:py-7 backdrop-blur-xl ${
                isDark
                  ? 'bg-[#121726]/95 border-white/10 shadow-[0_28px_70px_rgba(0,0,0,0.6),inset_0_1px_0_rgba(255,255,255,0.06)]'
                  : 'bg-white border-slate-200/80 shadow-[0_24px_60px_rgba(15,23,42,0.10),0_4px_16px_rgba(15,23,42,0.05)]'
              }`}
            >
              {/* Card Brand Emblem + Welcome Title */}
              <div className="mb-5 text-center">
                <div className="mb-2.5 inline-flex items-center justify-center gap-2">
                  <img
                    src={chanakyaLogo}
                    alt="Chanakya AI"
                    className={`h-9 w-9 rounded-full object-cover ring-2 shadow-sm ${
                      isDark ? 'ring-indigo-400/40' : 'ring-slate-900/10'
                    }`}
                  />
                  <div className="text-left leading-tight">
                    <div
                      className={`text-[13px] font-extrabold tracking-wide uppercase ${
                        isDark ? 'text-slate-100' : 'text-slate-900'
                      }`}
                    >
                      Chanakya AI
                    </div>
                    <div
                      className={`text-[9px] font-semibold tracking-[0.14em] uppercase ${
                        isDark ? 'text-slate-400' : 'text-slate-500'
                      }`}
                    >
                      Enterprise Assistant
                    </div>
                  </div>
                </div>

                <h2
                  className={`text-[24px] sm:text-[26px] font-bold tracking-tight ${
                    isDark ? 'text-slate-100' : 'text-slate-900'
                  }`}
                >
                  {heading}
                </h2>
                <p
                  className={`mt-1 text-[12.5px] ${
                    isDark ? 'text-slate-400' : 'text-slate-500'
                  }`}
                >
                  {subtitle}
                </p>
              </div>

              {/* Auth Form */}
              <form onSubmit={handleSubmit} className="space-y-3">
                {/* Username — not needed on step 2 of password reset */}
                {!(isReset && resetStep === 'confirm') && (
                  <div className="relative">
                    <UserIcon className={iconCls} />
                    <input
                      type="text"
                      value={username}
                      onChange={(e) => {
                        setUsername(e.target.value);
                        if (error) setError('');
                      }}
                      onFocus={() => setFocusedField('username')}
                      onBlur={() => setFocusedField((f) => (f === 'username' ? null : f))}
                      placeholder="Username"
                      aria-label="Username"
                      autoComplete="username"
                      required
                      autoFocus
                      className={inputCls}
                    />
                  </div>
                )}

                {/* Reset code (reset, step 2 only) */}
                <AnimatePresence initial={false}>
                  {isReset && resetStep === 'confirm' && (
                    <motion.div
                      initial={{ opacity: 0, height: 0 }}
                      animate={{ opacity: 1, height: 'auto' }}
                      exit={{ opacity: 0, height: 0 }}
                      transition={{ duration: 0.2 }}
                    >
                      <div className="relative">
                        <Sparkles className={iconCls} />
                        <input
                          type="text"
                          value={resetToken}
                          onChange={(e) => setResetToken(e.target.value)}
                          placeholder="Reset code from this device"
                          aria-label="Reset code"
                          required
                          autoFocus
                          className={inputCls}
                        />
                      </div>
                    </motion.div>
                  )}
                </AnimatePresence>

                {/* Register-only fields: Display Name, Role (User), Department */}
                <AnimatePresence initial={false}>
                  {isRegister && (
                    <motion.div
                      initial={{ opacity: 0, height: 0 }}
                      animate={{ opacity: 1, height: 'auto' }}
                      exit={{ opacity: 0, height: 0 }}
                      transition={{ duration: 0.2 }}
                      className="space-y-3 overflow-hidden"
                    >
                      <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5">
                        <div className="relative sm:col-span-7">
                          <UserIcon className={iconCls} />
                          <input
                            type="text"
                            value={displayName}
                            onChange={(e) => setDisplayName(e.target.value)}
                            onFocus={() => setFocusedField('register')}
                            onBlur={() => setFocusedField((f) => (f === 'register' ? null : f))}
                            placeholder="Display Name"
                            aria-label="Display Name"
                            className={inputCls}
                          />
                        </div>
                        <div className="relative sm:col-span-5">
                          <Shield className="pointer-events-none absolute left-3 top-1/2 z-10 h-3.5 w-3.5 -translate-y-1/2 text-emerald-600" />
                          <input
                            type="text"
                            value="User"
                            readOnly
                            disabled
                            aria-label="Account role (User only)"
                            title="New accounts are created with standard User role"
                            className={`${inputCls} pl-8 cursor-not-allowed`}
                          />
                        </div>
                      </div>

                      <div className="relative">
                        <Building2 className={iconCls} />
                        <input
                          type="text"
                          value={department}
                          onChange={(e) => setDepartment(e.target.value)}
                          onFocus={() => setFocusedField('register')}
                          onBlur={() => setFocusedField((f) => (f === 'register' ? null : f))}
                          placeholder="Department (e.g. Engineering, HR, Finance)"
                          aria-label="Department"
                          maxLength={120}
                          required
                          className={inputCls}
                        />
                      </div>
                    </motion.div>
                  )}
                </AnimatePresence>

                {/* Password — hidden during reset step 1 */}
                {!(isReset && resetStep === 'request') && (
                  <div>
                    <div className="relative">
                      <Lock className={iconCls} />
                      <input
                        type={showPassword ? 'text' : 'password'}
                        value={password}
                        onChange={(e) => {
                          setPassword(e.target.value);
                          if (error) setError('');
                        }}
                        onFocus={() => setFocusedField('password')}
                        onBlur={() => setFocusedField((f) => (f === 'password' ? null : f))}
                        placeholder={isReset ? 'New Password' : 'Password'}
                        aria-label={isReset ? 'New Password' : 'Password'}
                        autoComplete={isRegister || isReset ? 'new-password' : 'current-password'}
                        required
                        className={`${inputCls} pr-10`}
                      />
                      <button
                        type="button"
                        onClick={() => setShowPassword(!showPassword)}
                        aria-label={showPassword ? 'Hide password' : 'Show password'}
                        className={`absolute right-3 top-1/2 -translate-y-1/2 p-0.5 transition-colors cursor-pointer ${
                          isDark
                            ? 'text-slate-400 hover:text-slate-200'
                            : 'text-slate-400 hover:text-slate-700'
                        }`}
                      >
                        {showPassword ? <EyeOff size={15} /> : <Eye size={15} />}
                      </button>
                    </div>
                    {isRegister && (
                      <p
                        className={`mt-1 pl-1 text-[10.5px] ${
                          isDark ? 'text-slate-400' : 'text-slate-500'
                        }`}
                      >
                        Minimum {MIN_PASSWORD_LENGTH} characters.
                      </p>
                    )}
                  </div>
                )}

                {/* Confirm New Password (reset, step 2 only) */}
                <AnimatePresence initial={false}>
                  {isReset && resetStep === 'confirm' && (
                    <motion.div
                      initial={{ opacity: 0, height: 0 }}
                      animate={{ opacity: 1, height: 'auto' }}
                      exit={{ opacity: 0, height: 0 }}
                      transition={{ duration: 0.2 }}
                    >
                      <div className="relative">
                        <Lock className={iconCls} />
                        <input
                          type={showPassword ? 'text' : 'password'}
                          value={confirmPassword}
                          onChange={(e) => setConfirmPassword(e.target.value)}
                          placeholder="Confirm New Password"
                          aria-label="Confirm New Password"
                          autoComplete="new-password"
                          required
                          className={inputCls}
                        />
                      </div>
                    </motion.div>
                  )}
                </AnimatePresence>

                {/* Remember me + Forgot password row (Sign In mode) */}
                {!isRegister && !isReset && (
                  <div className="flex items-center justify-between pt-0.5 pb-1">
                    <label className="inline-flex items-center gap-2 cursor-pointer group">
                      <span className="relative flex items-center justify-center">
                        <input
                          type="checkbox"
                          checked={rememberMe}
                          onChange={(e) => setRememberMe(e.target.checked)}
                          className="peer sr-only"
                        />
                        <span
                          className={`flex h-4 w-4 items-center justify-center rounded border transition-all ${
                            rememberMe
                              ? isDark
                                ? 'bg-[#6366f1] border-[#6366f1] keep-white'
                                : 'bg-[#141923] border-[#141923] keep-white'
                              : isDark
                                ? 'bg-[#1a2236] border-white/20 group-hover:border-white/40'
                                : 'bg-white border-slate-300 group-hover:border-slate-500'
                          }`}
                        >
                          {rememberMe && <Check size={11} strokeWidth={3} />}
                        </span>
                      </span>
                      <span
                        className={`text-[12px] ${
                          isDark ? 'text-slate-300' : 'text-slate-600'
                        }`}
                      >
                        Remember me
                      </span>
                    </label>

                    <button
                      type="button"
                      onClick={() => {
                        setIsReset(true);
                        setResetStep('request');
                        setError('');
                        setInfo('');
                      }}
                      className={`text-[11.5px] font-medium transition-colors cursor-pointer ${
                        isDark
                          ? 'text-slate-400 hover:text-indigo-300'
                          : 'text-slate-500 hover:text-slate-900'
                      }`}
                    >
                      Forgot password?
                    </button>
                  </div>
                )}

                {/* Error / Info Feedback */}
                <AnimatePresence>
                  {error && (
                    <motion.div
                      initial={{ opacity: 0, y: -4 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0 }}
                      className={`rounded-xl border px-3.5 py-2 text-[11.5px] font-medium ${
                        isDark
                          ? 'border-red-500/25 bg-red-500/10 text-red-300'
                          : 'border-red-200 bg-red-50 text-red-700'
                      }`}
                    >
                      {error}
                    </motion.div>
                  )}
                  {info && !error && (
                    <motion.div
                      initial={{ opacity: 0, y: -4 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0 }}
                      className={`rounded-xl border px-3.5 py-2 text-[11.5px] font-medium ${
                        isDark
                          ? 'border-emerald-500/25 bg-emerald-500/10 text-emerald-300'
                          : 'border-emerald-200 bg-emerald-50 text-emerald-700'
                      }`}
                    >
                      {info}
                    </motion.div>
                  )}
                </AnimatePresence>

                {/* Primary Pill CTA Button */}
                <motion.button
                  type="submit"
                  disabled={loading}
                  whileHover={{ scale: 1.01 }}
                  whileTap={{ scale: 0.985 }}
                  className={`group flex w-full items-center justify-center gap-2 rounded-full py-3 text-[13.5px] font-semibold keep-white transition-all disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer ${
                    isDark
                      ? 'bg-gradient-to-r from-[#4f6ef7] to-[#6366f1] shadow-[0_10px_26px_rgba(79,110,247,0.34)] hover:brightness-110'
                      : 'bg-gradient-to-b from-[#1e2636] to-[#0f141e] shadow-[0_10px_24px_rgba(15,23,42,0.22)] hover:from-[#273145] hover:to-[#141b28]'
                  }`}
                >
                  {loading ? (
                    <div className="h-4 w-4 animate-spin rounded-full border-2 border-white/30 border-t-white" />
                  ) : (
                    <>
                      {isReset
                        ? resetStep === 'request'
                          ? 'Send Reset Code'
                          : 'Reset Password'
                        : isRegister
                          ? 'Create Account'
                          : 'Login'}
                      <ArrowRight
                        size={15}
                        className="transition-transform group-hover:translate-x-0.5"
                      />
                    </>
                  )}
                </motion.button>
              </form>

              {/* "or" Hairline Divider */}
              <div className="my-3.5 flex items-center gap-3">
                <div
                  className={`h-px flex-1 ${
                    isDark ? 'bg-white/10' : 'bg-slate-200'
                  }`}
                />
                <span
                  className={`text-[11px] font-medium ${
                    isDark ? 'text-slate-500' : 'text-slate-400'
                  }`}
                >
                  or
                </span>
                <div
                  className={`h-px flex-1 ${
                    isDark ? 'bg-white/10' : 'bg-slate-200'
                  }`}
                />
              </div>

              {/* Secondary Outlined Action Pill (Toggle Login <-> Register / Reset) */}
              <button
                type="button"
                onClick={() => switchMode(!isRegister && !isReset)}
                className={`group flex w-full items-center justify-center gap-2 rounded-full border py-2.5 text-[13px] font-semibold transition-all cursor-pointer ${
                  isDark
                    ? 'border-white/15 bg-white/[0.03] text-slate-200 hover:bg-white/[0.07] hover:border-white/25'
                    : 'border-slate-300/95 bg-white text-slate-800 hover:bg-slate-50 hover:border-slate-400'
                }`}
              >
                {isRegister || isReset ? (
                  <>
                    <LogIn size={14} className="opacity-80" />
                    <span>{isReset ? 'Back to Login' : 'Sign In to Account'}</span>
                  </>
                ) : (
                  <>
                    <UserPlus size={14} className="opacity-80" />
                    <span>Create New Account</span>
                  </>
                )}
                <ArrowRight
                  size={14}
                  className="opacity-70 transition-transform group-hover:translate-x-0.5"
                />
              </button>

              {/* Bottom Credential Notice Pill */}
              <div
                className={`mt-4 flex items-center justify-center gap-2.5 rounded-full border px-3.5 py-2 ${
                  isDark
                    ? 'bg-white/[0.04] border-white/10 text-slate-300'
                    : 'bg-[#f2f5fa] border-slate-200/85 text-slate-700'
                }`}
              >
                <span
                  className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full ${
                    isDark
                      ? 'bg-indigo-500/20 text-indigo-300'
                      : 'bg-[#141923] keep-white'
                  }`}
                >
                  <KeyRound size={11} />
                </span>
                <span className="text-[10px] font-bold tracking-[0.09em] uppercase truncate">
                  {isRegister
                    ? 'LOCAL OFFLINE ACCOUNT REGISTRATION'
                    : 'USE LOCAL CREDENTIALS FOR LOGIN'}
                </span>
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500" />
              </div>

              {/* Card Copyright & Local Security Footer */}
              <p
                className={`mt-3.5 text-center text-[10.5px] ${
                  isDark ? 'text-slate-500' : 'text-slate-400'
                }`}
              >
                © 2026 Chanakya AI. Offline security — data remains local.
              </p>
            </div>
          </motion.div>
        </div>
      </main>
    </div>
  );
}
