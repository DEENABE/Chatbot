import React, { useEffect, useRef, useState } from 'react';
import { Camera, LoaderCircle } from 'lucide-react';
import { useAppStore } from '../stores/useAppStore.js';
import ProfileDetails from './ProfileDetails.jsx';
import UserAvatar from '../components/UserAvatar.jsx';

const AVATAR_TYPES = ['image/png', 'image/jpeg', 'image/webp'];
const AVATAR_ACCEPT = AVATAR_TYPES.join(',');
const AVATAR_MAX_BYTES = 2 * 1024 * 1024;

/** Why a chosen file cannot be a profile picture, or '' when it can. */
function avatarFileError(file) {
  if (!file) return 'Choose an image.';
  if (!AVATAR_TYPES.includes(file.type)) return 'Use a PNG, JPEG or WebP image.';
  if (file.size > AVATAR_MAX_BYTES) return 'Profile pictures must be 2 MB or smaller.';
  return '';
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
  const accent = useAppStore((state) => state.settings.accentColor) || '#3b82f6';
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
    <div className="space-y-4 text-sm text-stone-300">
      <div className="flex items-center gap-3 rounded-2xl border border-white/[0.06] bg-white/[0.02] p-3">
        <button
          type="button"
          onClick={() => avatarInputRef.current?.click()}
          disabled={avatarBusy}
          title="Change profile picture"
          aria-label="Change profile picture"
          className="group relative shrink-0 rounded-xl disabled:opacity-60 cursor-pointer"
        >
          <UserAvatar className="h-12 w-12 rounded-xl text-lg" />
          <span className="absolute inset-0 flex items-center justify-center rounded-xl bg-black/50 text-white opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100">
            {avatarBusy ? (
              <LoaderCircle size={16} className="animate-spin" />
            ) : (
              <Camera size={16} />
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
        <div className="min-w-0 flex-1">
          <h3 className="truncate font-semibold text-white">
            {user?.displayName || user?.username}
          </h3>
          <p className="mt-0.5 truncate text-xs text-stone-500">
            @{user?.username} · {roleLabel}
            {user?.department ? ` · ${user.department}` : ''}
          </p>
          <div className="mt-1 flex gap-3 text-[11px]">
            <button
              type="button"
              onClick={() => avatarInputRef.current?.click()}
              disabled={avatarBusy}
              className="disabled:opacity-50 cursor-pointer"
              style={{ color: accent }}
            >
              {user?.avatarUpdatedAt ? 'Change photo' : 'Upload photo'}
            </button>
            {user?.avatarUpdatedAt && (
              <button
                type="button"
                onClick={dropAvatar}
                disabled={avatarBusy}
                className="text-stone-500 hover:text-stone-300 disabled:opacity-50 cursor-pointer"
              >
                Remove
              </button>
            )}
          </div>
        </div>
      </div>
      {avatarError && (
        <p role="alert" className="-mt-2 text-xs text-red-300">
          {avatarError}
        </p>
      )}
      <div className="grid grid-cols-4 gap-2 text-center">
        {[
          { label: 'Chats', value: profileStats?.chats ?? 0 },
          { label: 'Folders', value: profileStats?.folders ?? 0 },
          { label: 'Docs', value: profileStats?.docs ?? 0 },
          { label: 'Facts', value: profileStats?.facts ?? 0 },
        ].map((item) => (
          <div
            key={item.label}
            className="rounded-xl border border-white/[0.06] bg-white/[0.02] px-2 py-2"
          >
            <div className="text-sm font-bold tabular-nums">{item.value}</div>
            <div className="text-[10px] uppercase tracking-wider text-stone-500">{item.label}</div>
          </div>
        ))}
      </div>
      <form onSubmit={save} className="space-y-3">
        {[
          { key: 'displayName', label: 'Display name', max: 100 },
          { key: 'email', label: 'Email (optional)', max: 254, type: 'email' },
          { key: 'department', label: 'Department (optional)', max: 100 },
        ].map((field) => (
          <label key={field.key} className="block text-xs text-stone-400">
            {field.label}
            <input
              type={field.type || 'text'}
              value={form[field.key]}
              maxLength={field.max}
              required={field.key === 'displayName'}
              onChange={(event) => setForm({ ...form, [field.key]: event.target.value })}
              className="mt-1 w-full rounded-lg border border-white/10 bg-black/20 px-3 py-2 text-sm text-white outline-none focus:border-blue-400"
            />
          </label>
        ))}
        {error && (
          <p role="alert" className="text-xs text-red-300">
            {error}
          </p>
        )}
        {notice && (
          <p role="status" className="text-xs text-emerald-300">
            {notice}
          </p>
        )}
        <button
          disabled={busy}
          className="rounded-lg bg-blue-500 px-4 py-2 text-xs font-semibold text-white disabled:opacity-50"
        >
          {busy ? 'Saving…' : 'Save profile'}
        </button>
      </form>
      <div className="border-t border-white/10 pt-3">
        <button
          type="button"
          onClick={() => setShowSecurity(true)}
          className="text-xs text-stone-300 underline"
        >
          Password and account controls
        </button>
      </div>
      {showSecurity && <ProfileDetails onClose={() => setShowSecurity(false)} />}
    </div>
  );
}
