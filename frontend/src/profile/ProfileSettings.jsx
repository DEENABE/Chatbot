import React, { useEffect, useRef, useState } from 'react';
import {
  Camera,
  KeyRound,
  LoaderCircle,
  ShieldCheck,
  ToggleLeft,
  ToggleRight,
} from 'lucide-react';
import { useAppStore } from '../stores/useAppStore.js';
import ProfileDetails from './ProfileDetails.jsx';
import UserAvatar from '../components/UserAvatar.jsx';

const AVATAR_TYPES = ['image/png', 'image/jpeg', 'image/webp'];
const AVATAR_ACCEPT = AVATAR_TYPES.join(',');
const AVATAR_MAX_BYTES = 2 * 1024 * 1024;
const REMEMBERED_USERNAME_KEY = 'chanakya-remembered-username';

function avatarFileError(file) {
  if (!file) return 'Choose an image.';
  if (!AVATAR_TYPES.includes(file.type)) return 'Use a PNG, JPEG or WebP image.';
  if (file.size > AVATAR_MAX_BYTES) return 'Profile pictures must be 2 MB or smaller.';
  return '';
}

function isUsernameRemembered() {
  try {
    return Boolean(window.localStorage?.getItem(REMEMBERED_USERNAME_KEY));
  } catch {
    return false;
  }
}

export default function ProfileSettings() {
  const user = useAppStore((state) => state.user);
  const profileStats = useAppStore((state) => state.profileStats);
  const fetchProfileStats = useAppStore((state) => state.fetchProfileStats);
  const updateProfile = useAppStore((state) => state.updateProfile);
  const uploadAvatar = useAppStore((state) => state.uploadAvatar);
  const removeAvatar = useAppStore((state) => state.removeAvatar);
  const roleLabel = String(user?.role || '').trim().toLowerCase() === 'admin' ? 'Admin' : 'User';

  const avatarInputRef = useRef(null);
  const [avatarBusy, setAvatarBusy] = useState(false);
  const [avatarError, setAvatarError] = useState('');
  const [rememberUsername, setRememberUsername] = useState(() => isUsernameRemembered());

  const changeAvatar = async (action) => {
    setAvatarError('');
    setAvatarBusy(true);
    try {
      await action();
    } catch (failure) {
      setAvatarError(
        failure.response?.data?.error || 'The profile picture could not be saved. Try again.',
      );
    } finally {
      setAvatarBusy(false);
    }
  };

  const chooseAvatar = (event) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    const problem = avatarFileError(file);
    if (problem) {
      setAvatarError(problem);
      return;
    }
    changeAvatar(() => uploadAvatar(file));
  };

  const dropAvatar = () => changeAvatar(removeAvatar);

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
      /* ignore storage errors */
    }
  };

  const [form, setForm] = useState({
    displayName: user?.displayName || '',
    email: user?.email || '',
    department: user?.department || '',
  });

  useEffect(() => {
    setForm({
      displayName: user?.displayName || '',
      email: user?.email || '',
      department: user?.department || '',
    });
  }, [user?.id, user?.displayName, user?.email, user?.department]);

  useEffect(() => {
    if (!user?.id) return undefined;
    fetchProfileStats();
    const timer = setInterval(() => {
      if (typeof document === 'undefined' || !document.hidden) fetchProfileStats();
    }, 5000);
    return () => clearInterval(timer);
  }, [user?.id, fetchProfileStats]);

  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [showSecurity, setShowSecurity] = useState(false);

  const save = async (event) => {
    event.preventDefault();
    setNotice('');
    setError('');
    if (!form.displayName.trim() || form.displayName.trim().length > 100) {
      setError('Display name must contain 1 to 100 characters.');
      return;
    }
    if (form.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(form.email)) {
      setError('Enter a valid email address or leave it blank.');
      return;
    }
    setBusy(true);
    try {
      await updateProfile({
        ...form,
        displayName: form.displayName.trim(),
        email: form.email.trim(),
        department: form.department.trim(),
      });
      setNotice('Profile saved on this device.');
    } catch (failure) {
      setError(failure.response?.data?.error || 'Profile could not be saved. Try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-5 text-sm">
      {/* Top 2-Column Layout: Profile Avatar Card + Account Information Card */}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-12">
        {/* Left: Avatar & Role Card */}
        <div className="flex flex-col items-center justify-center rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] p-5 text-center md:col-span-5">
          <button
            type="button"
            onClick={() => avatarInputRef.current?.click()}
            disabled={avatarBusy}
            title="Change profile picture"
            aria-label="Change profile picture"
            className="group relative mb-3 shrink-0 rounded-full disabled:opacity-60 cursor-pointer"
          >
            <UserAvatar className="h-20 w-20 rounded-full text-2xl ring-2 ring-indigo-400/50 shadow-[0_0_24px_rgba(99,102,241,0.3)]" />
            <span className="absolute inset-0 flex items-center justify-center rounded-full bg-black/55 text-white opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100">
              {avatarBusy ? (
                <LoaderCircle size={18} className="animate-spin" />
              ) : (
                <Camera size={18} />
              )}
            </span>
          </button>

          <input
            ref={avatarInputRef}
            type="file"
            accept={AVATAR_ACCEPT}
            onChange={chooseAvatar}
            className="hidden"
          />

          <h3 className="max-w-full truncate text-base font-bold text-[var(--text-primary)]">
            {user?.displayName || user?.username}
          </h3>
          <p className="mt-0.5 truncate text-xs text-[var(--text-muted)]">@{user?.username}</p>

          <span className="mt-2 inline-flex rounded-full bg-[var(--accent-indigo-soft)] px-3 py-0.5 text-[11px] font-bold text-[var(--accent-indigo-hover)]">
            {roleLabel}
          </span>

          <div className="mt-3.5 flex items-center gap-2">
            <button
              type="button"
              onClick={() => avatarInputRef.current?.click()}
              disabled={avatarBusy}
              className="app-pill rounded-full px-3.5 py-1.5 text-[11px] font-semibold cursor-pointer disabled:opacity-50"
            >
              {user?.avatarUpdatedAt ? 'Change Photo' : 'Upload Photo'}
            </button>
            {user?.avatarUpdatedAt && (
              <button
                type="button"
                onClick={dropAvatar}
                disabled={avatarBusy}
                className="rounded-full px-2.5 py-1.5 text-[11px] font-medium text-[var(--text-muted)] hover:text-red-400 cursor-pointer disabled:opacity-50"
              >
                Remove
              </button>
            )}
          </div>

          {avatarError && (
            <p role="alert" className="mt-2 text-xs text-red-400">
              {avatarError}
            </p>
          )}
        </div>

        {/* Right: Account Information + Workspace Stats */}
        <div className="flex flex-col justify-between gap-4 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] p-5 md:col-span-7">
          <div>
            <h3 className="text-xs font-bold uppercase tracking-wider text-[var(--text-muted)]">
              Account Information
            </h3>
            <dl className="mt-3 divide-y divide-[var(--border-subtle)] text-xs">
              <div className="flex items-center justify-between py-2">
                <dt className="text-[var(--text-muted)]">Username</dt>
                <dd className="font-semibold text-[var(--text-primary)]">{user?.username || '—'}</dd>
              </div>
              <div className="flex items-center justify-between py-2">
                <dt className="text-[var(--text-muted)]">Email</dt>
                <dd className="font-semibold text-[var(--text-primary)]">
                  {user?.email || 'Not set'}
                </dd>
              </div>
              <div className="flex items-center justify-between py-2">
                <dt className="text-[var(--text-muted)]">Department</dt>
                <dd className="font-semibold text-[var(--text-primary)]">
                  {user?.department || 'General'}
                </dd>
              </div>
              <div className="flex items-center justify-between py-2">
                <dt className="text-[var(--text-muted)]">Role</dt>
                <dd className="font-semibold text-[var(--accent-indigo-hover)]">{roleLabel}</dd>
              </div>
            </dl>
          </div>

          <div className="grid grid-cols-4 gap-2 text-center">
            {[
              { label: 'Chats', value: profileStats?.chats ?? 0 },
              { label: 'Folders', value: profileStats?.folders ?? 0 },
              { label: 'Docs', value: profileStats?.docs ?? 0 },
              { label: 'Facts', value: profileStats?.facts ?? 0 },
            ].map((item) => (
              <div
                key={item.label}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-2"
              >
                <div className="text-sm font-extrabold tabular-nums text-[var(--text-primary)]">
                  {item.value}
                </div>
                <div className="text-[10px] font-medium uppercase tracking-wider text-[var(--text-muted)]">
                  {item.label}
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Edit Profile Details Form */}
      <form
        onSubmit={save}
        className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] p-5 space-y-3.5"
      >
        <h3 className="text-xs font-bold uppercase tracking-wider text-[var(--text-muted)]">
          Edit Profile Details
        </h3>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          {[
            { key: 'displayName', label: 'Display Name', max: 100 },
            { key: 'email', label: 'Email (Optional)', max: 254, type: 'email' },
            { key: 'department', label: 'Department (Optional)', max: 100 },
          ].map((field) => (
            <label key={field.key} className="block text-xs font-medium text-[var(--text-secondary)]">
              {field.label}
              <input
                type={field.type || 'text'}
                value={form[field.key]}
                maxLength={field.max}
                required={field.key === 'displayName'}
                onChange={(event) => setForm({ ...form, [field.key]: event.target.value })}
                className="ch-cosmic-input mt-1 h-9 w-full rounded-xl px-3 text-xs"
              />
            </label>
          ))}
        </div>

        {error && (
          <p role="alert" className="text-xs font-medium text-red-400">
            {error}
          </p>
        )}
        {notice && (
          <p role="status" className="text-xs font-medium text-emerald-400">
            {notice}
          </p>
        )}

        <div className="flex justify-end">
          <button
            disabled={busy}
            className="ch-btn-gradient rounded-full px-5 py-2 text-xs font-bold cursor-pointer disabled:opacity-50"
          >
            {busy ? 'Saving…' : 'Save Profile'}
          </button>
        </div>
      </form>

      {/* Security Settings Card */}
      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] p-5 space-y-4">
        <div className="flex items-center gap-2.5">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-sky-400/30 bg-sky-500/15 text-sky-400 shadow-[0_0_16px_rgba(56,189,248,0.2)]">
            <ShieldCheck size={18} />
          </span>
          <div>
            <h3 className="text-xs font-bold uppercase tracking-wider text-[var(--text-primary)]">
              Security Settings
            </h3>
            <p className="text-[11px] text-[var(--text-muted)]">
              Local device sign-in preferences, password updates, and account controls.
            </p>
          </div>
        </div>

        <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3 text-xs">
          <div>
            <div className="font-semibold text-[var(--text-primary)]">Remember Me</div>
            <div className="text-[11px] text-[var(--text-muted)]">
              Prefill your username automatically on the local login screen
            </div>
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={rememberUsername}
            aria-label="Remember username on this device"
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

        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3 text-xs">
          <div className="flex items-center gap-2.5">
            <KeyRound size={15} className="text-[var(--accent-indigo-hover)]" />
            <div>
              <div className="font-semibold text-[var(--text-primary)]">
                Password &amp; Account Controls
              </div>
              <div className="text-[11px] text-[var(--text-muted)]">
                Change your local account password or permanently delete local data
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setShowSecurity(true)}
            className="app-pill rounded-full px-3.5 py-1.5 text-xs font-semibold cursor-pointer"
          >
            Manage Security
          </button>
        </div>
      </div>

      {showSecurity && <ProfileDetails onClose={() => setShowSecurity(false)} />}
    </div>
  );
}
