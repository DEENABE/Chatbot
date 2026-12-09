import { useEffect } from 'react';
import { useAppStore } from '../stores/useAppStore.js';
import { isAppBusy } from './idlePolicy.js';

const IDLE_LOGOUT_MS = 15 * 60 * 1000;
const CHECK_INTERVAL_MS = 15 * 1000;
const ACTIVITY_EVENTS = [
  'mousemove',
  'mousedown',
  'pointerdown',
  'keydown',
  'wheel',
  'touchstart',
  'focus',
];

/**
 * Automatically signs out unattended office/LAN browser sessions after 15 minutes
 * of inactivity when no chat generation or upload is actively running.
 */
export function useIdleLogout({ timeoutMs = IDLE_LOGOUT_MS } = {}) {
  const userId = useAppStore((state) => state.user?.id);

  useEffect(() => {
    if (!userId) return undefined;
    let lastActivity = Date.now();
    const markActive = () => {
      lastActivity = Date.now();
    };
    ACTIVITY_EVENTS.forEach((name) => window.addEventListener(name, markActive, { passive: true }));
    window.addEventListener('scroll', markActive, { passive: true, capture: true });

    const unsubscribe = useAppStore.subscribe((state) => {
      if (isAppBusy(state)) lastActivity = Date.now();
    });

    const timer = setInterval(() => {
      const state = useAppStore.getState();
      if (!state.user) return;
      if (isAppBusy(state)) {
        lastActivity = Date.now();
        return;
      }
      if (Date.now() - lastActivity >= timeoutMs) {
        state.logout();
      }
    }, CHECK_INTERVAL_MS);

    return () => {
      clearInterval(timer);
      unsubscribe();
      ACTIVITY_EVENTS.forEach((name) => window.removeEventListener(name, markActive));
      window.removeEventListener('scroll', markActive, { capture: true });
    };
  }, [userId, timeoutMs]);
}
