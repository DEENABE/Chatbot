import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { motion, AnimatePresence } from 'framer-motion';
import {
  AlertTriangle,
  Award,
  Brain,
  Check,
  CheckCircle2,
  Eye,
  EyeOff,
  FileText,
  Folder,
  KeyRound,
  Lock,
  MessageSquare,
  Shield,
  ShieldCheck,
  ToggleLeft,
  ToggleRight,
  Trash2,
  X,
} from 'lucide-react';
import { useAppStore } from '../stores/useAppStore.js';
import { presets } from '../animations/presets.js';
import UserAvatar from '../components/UserAvatar.jsx';
import ChanakyaLogo from '../components/ChanakyaLogo.jsx';
import chanakyaHero from '../assets/chanakya_cosmic_hero.jpg';

const REMEMBERED_USERNAME_KEY = 'chanakya-remembered-username';

function isUsernameRemembered() {
  try {
    return Boolean(window.localStorage?.getItem(REMEMBERED_USERNAME_KEY));
  } catch {
    return false;
  }
}

function PasswordStrengthChecks({ password }) {
  const checks = [
    { label: 'At least 8 characters', ok: password.length >= 8 },
    { label: 'Uppercase & lowercase', ok: /[a-z]/.test(password) && /[A-Z]/.test(password) },
    { label: 'Includes a number', ok: /\d/.test(password) },
    { label: 'Special character', ok: /[^A-Za-z0-9]/.test(password) },
  ];
  return (
    <div className="grid grid-cols-2 gap-1.5 pt-1 text-[11px]">
      {checks.map((item) => (
        <div key={item.label} className="flex items-center gap-1.5">
          <span
            className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-md border transition-colors ${
              item.ok
                ? 'border-emerald-400/45 bg-emerald-500/20 text-emerald-400'
                : 'border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] text-[var(--text-faint)]'
            }`}
          >
            <Check size={10} strokeWidth={3} />
          </span>
          <span className={item.ok ? 'font-medium text-[var(--text-primary)]' : 'text-[var(--text-muted)]'}>
            {item.label}
          </span>
        </div>
      ))}
    </div>
  );
}

/**
 * Manage Security Settings Modal:
 * Split-screen Cosmic Chanakya hero on the left + Luminous Frosted Glass Security Control Panel on the right.
 * Supports Password Update, Local Session & Privacy Controls, and Account Deletion with live workspace stats.
 */
export default function ProfileDetails({ onClose }) {
  const user = useAppStore((state) => state.user);
  const profileStats = useAppStore((state) => state.profileStats);
  const fetchProfileStats = useAppStore((state) => state.fetchProfileStats);
  const conversations = useAppStore((state) => state.conversations);
  const folders = useAppStore((state) => state.folders);
  const documents = useAppStore((state) => state.documents);
  const memories = useAppStore((state) => state.memories);
  const settings = useAppStore((state) => state.settings);
  const changePassword = useAppStore((state) => state.changePassword);
  const deleteAccount = useAppStore((state) => state.deleteAccount);

  const isDark = settings.theme === 'dark';
  const themeClass = isDark ? 'theme-dark' : 'theme-light';
  const isAdmin = String(user?.role || '').trim().toLowerCase() === 'admin';
  const roleLabel = isAdmin ? 'Admin' : 'User';
  const departmentLabel = String(user?.department || '').trim() || 'General';

  useEffect(() => {
    const onKeyDown = (event) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  useEffect(() => {
    if (!user?.id) return undefined;
    fetchProfileStats();
    const timer = setInterval(() => {
      if (typeof document === 'undefined' || !document.hidden) {
        fetchProfileStats();
      }
    }, 4000);
    const onFocus = () => fetchProfileStats();
    const onVisibility = () => {
      if (!document.hidden) fetchProfileStats();
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [user?.id, fetchProfileStats]);

  const liveChats = profileStats?.updatedAt ? profileStats.chats : conversations.length;
  const liveFolders = profileStats?.updatedAt ? profileStats.folders : folders.length;
  const liveDocs = profileStats?.updatedAt ? profileStats.docs : documents.length;
  const liveFacts = profileStats?.updatedAt ? profileStats.facts : memories.length;

  const [section, setSection] = useState('password'); // 'password' | 'privacy' | 'danger'
  const [rememberUsername, setRememberUsername] = useState(() => isUsernameRemembered());

  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showCurrentPw, setShowCurrentPw] = useState(false);
  const [showNewPw, setShowNewPw] = useState(false);
  const [pwError, setPwError] = useState('');
  const [pwSuccess, setPwSuccess] = useState(false);
  const [pwLoading, setPwLoading] = useState(false);

  const [deleteConfirmed, setDeleteConfirmed] = useState(false);
  const [deletePassword, setDeletePassword] = useState('');
  const [deleteError, setDeleteError] = useState('');
  const [deleteLoading, setDeleteLoading] = useState(false);

  const toggleRememberUsername = () => {
    const next = !rememberUsername;
    setRememberUsername(next);
    try {
      if (next && user?.username) {
        window.localStorage?.setItem(REMEMBERED_USERNAME_KEY, user.username);
      } else {
        window.localStorage?.removeItem(REMEMBERED_USERNAME_KEY);
      }
    } catch {
      /* ignore storage restrictions */
    }
  };

  const handleChangePassword = async (e) => {
    e.preventDefault();
    setPwError('');
    setPwSuccess(false);
    if (newPassword.length < 8) {
      setPwError('New password must be at least 8 characters.');
      return;
    }
    if (newPassword !== confirmPassword) {
      setPwError('New passwords do not match.');
      return;
    }
    setPwLoading(true);
    try {
      await changePassword(currentPassword, newPassword);
      setPwSuccess(true);
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setTimeout(() => setPwSuccess(false), 2600);
    } catch (err) {
      setPwError(err.response?.data?.error || err.message || 'Could not change password.');
    } finally {
      setPwLoading(false);
    }
  };

  const handleDeleteAccount = async (e) => {
    e.preventDefault();
    setDeleteError('');
    if (!deleteConfirmed) {
      setDeleteError('Check the confirmation box to proceed.');
      return;
    }
    setDeleteLoading(true);
    try {
      await deleteAccount(deletePassword);
      onClose();
    } catch (err) {
      setDeleteError(err.response?.data?.error || err.message || 'Could not delete account.');
      setDeleteLoading(false);
    }
  };

  const inputCls = 'ch-cosmic-input w-full rounded-xl py-2.5 pl-10 pr-10 text-xs';
  const iconCls =
    'pointer-events-none absolute left-3.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]';

  const tabs = [
    { id: 'password', label: 'Password', icon: KeyRound },
    { id: 'privacy', label: 'Privacy & Session', icon: ShieldCheck },
    { id: 'danger', label: 'Danger Zone', icon: Trash2 },
  ];

  return createPortal(
    <div
      className={`${themeClass} fixed inset-0 z-[9999] flex items-center justify-center p-4 backdrop-blur-md select-none`}
      style={{
        background: isDark
          ? 'radial-gradient(65% 65% at 30% 45%, rgba(59, 130, 246, 0.22) 0%, rgba(4, 7, 21, 0.88) 72%)'
          : 'radial-gradient(65% 65% at 30% 45%, rgba(99, 102, 241, 0.14) 0%, rgba(15, 23, 42, 0.42) 75%)',
      }}
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <motion.div
        initial={{ scale: 0.95, opacity: 0, y: 14 }}
        animate={{ scale: 1, opacity: 1, y: 0 }}
        exit={{ scale: 0.95, opacity: 0, y: 10 }}
        transition={presets.appleBounce}
        role="dialog"
        aria-modal="true"
        aria-labelledby="manage-security-title"
        className={`relative grid w-full max-w-[920px] max-h-[88vh] grid-cols-1 overflow-hidden rounded-[30px] border shadow-[var(--shadow-lg)] md:grid-cols-12 ${
          isDark
            ? 'auth-portal-dark border-indigo-400/25'
            : 'auth-portal-light border-indigo-300/45'
        }`}
      >
        {/* Ambient cosmic light waves along the bottom edge */}
        <div
          className="pointer-events-none absolute inset-x-0 bottom-0 h-28 opacity-75"
          style={{
            background:
              'radial-gradient(58% 90% at 50% 100%, rgba(99, 102, 241, 0.32) 0%, rgba(56, 189, 248, 0.14) 45%, transparent 78%)',
          }}
          aria-hidden="true"
        />

        {/* LEFT COLUMN: Cosmic Chanakya Hero Panel (Matches Reference Image) */}
        <div className="relative hidden md:flex md:col-span-5 flex-col justify-between overflow-hidden">
          <img
            src={chanakyaHero}
            alt="Chanakya AI Security"
            draggable={false}
            className="absolute inset-0 h-full w-full object-cover object-top"
          />
          <div
            className="absolute inset-0"
            style={{
              background:
                'linear-gradient(180deg, rgba(5, 8, 23, 0.72) 0%, rgba(5, 8, 23, 0.15) 36%, rgba(5, 8, 23, 0.78) 78%, rgba(5, 8, 23, 0.96) 100%)',
            }}
          />

          {/* Top-left glowing Chanakya AI brand lockup */}
          <div className="relative z-10 flex items-center gap-2.5 p-6">
            <ChanakyaLogo size={34} />
            <span className="text-[15px] font-extrabold tracking-wide uppercase text-white">
              CHANAKYA <span className="text-indigo-300">AI</span>
            </span>
          </div>

          {/* Bottom Quote + Local Security Seal */}
          <div className="relative z-10 space-y-3 p-6">
            <div className="text-center">
              <p className="font-serif text-[16px] italic text-white/95 drop-shadow">
                &ldquo;Knowledge is Power&rdquo;
              </p>
              <p className="mt-0.5 text-xs font-semibold tracking-wider text-indigo-200/90">
                — Chanakya
              </p>
            </div>
            <div className="flex items-center justify-center gap-2 rounded-2xl border border-indigo-300/20 bg-indigo-950/60 px-3.5 py-2 text-[11px] font-medium text-indigo-100 backdrop-blur-md">
              <ShieldCheck size={14} className="shrink-0 text-emerald-400" />
              <span>Zero Telemetry &bull; 100% Local Vault</span>
            </div>
          </div>
        </div>

        {/* RIGHT COLUMN: Luminous Frosted Glass Manage Security Card */}
        <div className="relative z-10 flex min-h-0 flex-col p-4 sm:p-6 md:col-span-7">
          <div className="ch-cosmic-card relative flex min-h-0 flex-1 flex-col overflow-hidden rounded-[24px] p-5 sm:p-6">
            {/* Processing Overlay with Glowing Cyan-to-Violet Ring Spinner */}
            <AnimatePresence>
              {(pwLoading || deleteLoading) && (
                <motion.div
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  className="absolute inset-0 z-30 flex flex-col items-center justify-center gap-3.5 rounded-[24px] backdrop-blur-md"
                  style={{
                    background: isDark ? 'rgba(8, 12, 34, 0.78)' : 'rgba(246, 248, 255, 0.82)',
                  }}
                >
                  <div className="ch-cosmic-spinner h-14 w-14" />
                  <p className="text-xs font-semibold tracking-wide text-[var(--text-primary)]">
                    {pwLoading ? 'Updating local security credentials…' : 'Removing local account…'}
                  </p>
                </motion.div>
              )}
            </AnimatePresence>

            {/* Header */}
            <div className="flex items-start justify-between gap-3 border-b border-[var(--border-subtle)] pb-4">
              <div className="flex items-center gap-3">
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl border border-cyan-400/35 bg-gradient-to-br from-blue-500/25 to-violet-500/25 text-cyan-300 shadow-[0_0_20px_rgba(56,189,248,0.28)]">
                  <Shield size={19} />
                </span>
                <div>
                  <h2
                    id="manage-security-title"
                    className="text-base font-extrabold tracking-tight text-[var(--text-primary)]"
                  >
                    Manage Security Settings
                  </h2>
                  <p className="mt-0.5 text-[11.5px] text-[var(--text-muted)]">
                    Password protection, local sessions &amp; account vault controls
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={onClose}
                aria-label="Close security settings"
                className="app-pill flex h-8 w-8 shrink-0 items-center justify-center rounded-full cursor-pointer"
              >
                <X size={15} />
              </button>
            </div>

            {/* Scrollable Body */}
            <div className="mt-4 min-h-0 flex-1 space-y-4 overflow-y-auto pr-1">
              {/* Compact User Identity + Live Stats Strip */}
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] p-3.5">
                <div className="flex min-w-0 items-center gap-3">
                  <UserAvatar className="h-11 w-11 shrink-0 rounded-full text-sm font-bold ring-2 ring-cyan-400/45" />
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-xs font-bold text-[var(--text-primary)]">
                        {user?.displayName || user?.username}
                      </span>
                      <span
                        className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[9.5px] font-bold uppercase tracking-wider ${
                          isAdmin
                            ? 'border-amber-400/35 bg-amber-500/15 text-amber-300'
                            : 'border-emerald-400/35 bg-emerald-500/15 text-emerald-400'
                        }`}
                      >
                        <Award size={9} />
                        {roleLabel}
                      </span>
                    </div>
                    <p className="mt-0.5 truncate text-[11px] text-[var(--text-muted)]">
                      @{user?.username || 'user'} &bull; {departmentLabel}
                    </p>
                  </div>
                </div>

                <div className="flex items-center gap-2 text-[10.5px]">
                  {[
                    { icon: MessageSquare, label: 'Chats', value: liveChats },
                    { icon: Folder, label: 'Folders', value: liveFolders },
                    { icon: FileText, label: 'Docs', value: liveDocs },
                    { icon: Brain, label: 'Facts', value: liveFacts },
                  ].map((stat) => {
                    const StatIcon = stat.icon;
                    return (
                      <div
                        key={stat.label}
                        title={`${stat.value} ${stat.label}`}
                        className="flex items-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1"
                      >
                        <StatIcon size={11} className="text-[var(--accent-indigo-hover)]" />
                        <span className="font-bold tabular-nums text-[var(--text-primary)]">
                          {stat.value}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Section Segmented Pills */}
              <div
                role="tablist"
                aria-label="Security sections"
                className="flex flex-wrap gap-1.5"
              >
                {tabs.map((item) => {
                  const Icon = item.icon;
                  const active = section === item.id;
                  const isDanger = item.id === 'danger';
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      onClick={() => {
                        setSection(item.id);
                        setPwError('');
                        setDeleteError('');
                      }}
                      className={`inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-semibold transition-all cursor-pointer ${
                        active
                          ? isDanger
                            ? 'bg-red-500/90 text-white keep-white shadow-[0_6px_20px_rgba(239,68,68,0.35)]'
                            : 'ch-btn-gradient'
                          : 'app-pill'
                      }`}
                    >
                      <Icon size={13} />
                      <span>{item.label}</span>
                    </button>
                  );
                })}
              </div>

              {/* TAB 1: CHANGE PASSWORD */}
              {section === 'password' && (
                <form onSubmit={handleChangePassword} className="space-y-3">
                  <div className="relative">
                    <Lock className={iconCls} />
                    <input
                      type={showCurrentPw ? 'text' : 'password'}
                      value={currentPassword}
                      onChange={(e) => {
                        setCurrentPassword(e.target.value);
                        if (pwError) setPwError('');
                      }}
                      placeholder="Current password"
                      aria-label="Current password"
                      autoComplete="current-password"
                      required
                      className={inputCls}
                    />
                    <button
                      type="button"
                      onClick={() => setShowCurrentPw((v) => !v)}
                      aria-label={showCurrentPw ? 'Hide current password' : 'Show current password'}
                      className="absolute right-3 top-1/2 -translate-y-1/2 p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                    >
                      {showCurrentPw ? <EyeOff size={14} /> : <Eye size={14} />}
                    </button>
                  </div>

                  <div className="relative">
                    <Lock className={iconCls} />
                    <input
                      type={showNewPw ? 'text' : 'password'}
                      value={newPassword}
                      onChange={(e) => {
                        setNewPassword(e.target.value);
                        if (pwError) setPwError('');
                      }}
                      placeholder="New password"
                      aria-label="New password"
                      autoComplete="new-password"
                      required
                      className={inputCls}
                    />
                    <button
                      type="button"
                      onClick={() => setShowNewPw((v) => !v)}
                      aria-label={showNewPw ? 'Hide new password' : 'Show new password'}
                      className="absolute right-3 top-1/2 -translate-y-1/2 p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                    >
                      {showNewPw ? <EyeOff size={14} /> : <Eye size={14} />}
                    </button>
                  </div>

                  <div className="relative">
                    <Lock className={iconCls} />
                    <input
                      type={showNewPw ? 'text' : 'password'}
                      value={confirmPassword}
                      onChange={(e) => {
                        setConfirmPassword(e.target.value);
                        if (pwError) setPwError('');
                      }}
                      placeholder="Confirm new password"
                      aria-label="Confirm new password"
                      autoComplete="new-password"
                      required
                      className={inputCls}
                    />
                  </div>

                  <PasswordStrengthChecks password={newPassword} />

                  {pwError && (
                    <div
                      role="alert"
                      className="rounded-xl border border-red-500/30 bg-red-500/10 px-3.5 py-2 text-xs font-medium text-red-400"
                    >
                      {pwError}
                    </div>
                  )}

                  {pwSuccess && (
                    <div
                      role="status"
                      className="flex items-center gap-2 rounded-xl border border-emerald-500/35 bg-emerald-500/15 px-3.5 py-2 text-xs font-semibold text-emerald-400"
                    >
                      <CheckCircle2 size={15} />
                      <span>Password updated and other sessions revoked.</span>
                    </div>
                  )}

                  <div className="pt-1">
                    <button
                      type="submit"
                      disabled={pwLoading}
                      className="ch-btn-gradient flex w-full items-center justify-center gap-2 rounded-full py-2.5 text-xs font-bold cursor-pointer"
                    >
                      <KeyRound size={14} />
                      <span>Update Password</span>
                    </button>
                  </div>
                </form>
              )}

              {/* TAB 2: PRIVACY & SESSION */}
              {section === 'privacy' && (
                <div className="space-y-3">
                  <div className="flex items-center justify-between gap-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] p-4 text-xs">
                    <div>
                      <div className="font-bold text-[var(--text-primary)]">Remember Username</div>
                      <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                        Keep your username prefilled on the local login screen
                      </p>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={rememberUsername}
                      aria-label="Remember username"
                      onClick={toggleRememberUsername}
                      className="shrink-0 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                    >
                      {rememberUsername ? (
                        <ToggleRight size={30} className="text-[var(--accent-indigo-hover)]" />
                      ) : (
                        <ToggleLeft size={30} />
                      )}
                    </button>
                  </div>

                  <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] p-4 space-y-2.5 text-xs">
                    <div className="flex items-center gap-2 font-bold text-[var(--text-primary)]">
                      <ShieldCheck size={15} className="text-emerald-400" />
                      <span>Local Offline Security Guarantees</span>
                    </div>
                    <ul className="space-y-1.5 text-[11.5px] text-[var(--text-secondary)]">
                      <li className="flex items-center gap-2">
                        <CheckCircle2 size={13} className="shrink-0 text-emerald-400" />
                        <span>Passwords hashed locally with salted scrypt (64-byte key)</span>
                      </li>
                      <li className="flex items-center gap-2">
                        <CheckCircle2 size={13} className="shrink-0 text-emerald-400" />
                        <span>Changing your password automatically invalidates old sessions</span>
                      </li>
                      <li className="flex items-center gap-2">
                        <CheckCircle2 size={13} className="shrink-0 text-emerald-400" />
                        <span>All chats, RAG vectors, and memories stay strictly on this device</span>
                      </li>
                    </ul>
                  </div>
                </div>
              )}

              {/* TAB 3: DANGER ZONE */}
              {section === 'danger' && (
                <form onSubmit={handleDeleteAccount} className="space-y-3">
                  <div className="flex gap-2.5 rounded-2xl border border-red-500/30 bg-red-500/10 p-3.5 text-xs leading-relaxed text-red-400">
                    <AlertTriangle size={16} className="mt-0.5 shrink-0" />
                    <span>
                      This permanently deletes your local account, chat history, indexed documents,
                      and saved memories on this computer. This action cannot be undone.
                    </span>
                  </div>

                  <div className="relative">
                    <Lock className={iconCls} />
                    <input
                      type="password"
                      value={deletePassword}
                      onChange={(e) => {
                        setDeletePassword(e.target.value);
                        if (deleteError) setDeleteError('');
                      }}
                      placeholder="Confirm your current password"
                      aria-label="Confirm your current password"
                      required
                      className={inputCls}
                    />
                  </div>

                  <label className="flex items-center gap-2.5 text-xs text-[var(--text-secondary)] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={deleteConfirmed}
                      onChange={(e) => setDeleteConfirmed(e.target.checked)}
                      className="h-4 w-4 rounded accent-red-500"
                    />
                    <span>I understand all my local data will be permanently deleted.</span>
                  </label>

                  {deleteError && (
                    <div
                      role="alert"
                      className="rounded-xl border border-red-500/30 bg-red-500/10 px-3.5 py-2 text-xs font-medium text-red-400"
                    >
                      {deleteError}
                    </div>
                  )}

                  <button
                    type="submit"
                    disabled={deleteLoading}
                    className="flex w-full items-center justify-center gap-2 rounded-full bg-red-600 py-2.5 text-xs font-bold text-white keep-white shadow-[0_8px_22px_rgba(220,38,38,0.38)] hover:bg-red-500 transition-all disabled:opacity-50 cursor-pointer"
                  >
                    <Trash2 size={14} />
                    <span>Permanently Delete Account</span>
                  </button>
                </form>
              )}
            </div>
          </div>
        </div>
      </motion.div>
    </div>,
    document.body,
  );
}
