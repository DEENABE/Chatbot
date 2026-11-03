import React, { useEffect } from 'react';
import { useAppStore } from '../stores/useAppStore.js';

/**
 * The signed-in user's profile picture, or their initial on the accent colour
 * when they have none. `className` sets size and shape (e.g. "h-7 w-7 rounded-lg").
 */
export default function UserAvatar({ className = 'h-7 w-7 rounded-lg text-xs', style }) {
  const user = useAppStore((state) => state.user);
  const avatar = useAppStore((state) => state.avatar);
  const loadAvatar = useAppStore((state) => state.loadAvatar);
  const accent = useAppStore((state) => state.settings.accentColor) || '#3b82f6';
  const stamp = user?.avatarUpdatedAt ?? null;

  useEffect(() => {
    if (avatar.stamp !== stamp) loadAvatar();
  }, [stamp, avatar.stamp, loadAvatar]);

  const name = user?.displayName || user?.username || '?';
  if (avatar.url && avatar.stamp === stamp)
    return (
      <img
        src={avatar.url}
        alt=""
        aria-hidden="true"
        draggable={false}
        className={`shrink-0 object-cover ${className}`}
        style={style}
      />
    );
  return (
    <span
      aria-hidden="true"
      className={`flex shrink-0 items-center justify-center font-semibold text-black ${className}`}
      style={{ background: accent, ...style }}
    >
      {name.charAt(0).toUpperCase()}
    </span>
  );
}
