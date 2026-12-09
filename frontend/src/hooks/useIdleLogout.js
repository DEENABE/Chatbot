import { useEffect } from 'react';
import * as apiService from '../services/api.js';
import { useAppStore } from '../stores/useAppStore.js';
import { IDLE_LOGOUT_MS, isAppActivelyWorking, shouldIdleLogout } from './idlePolicy.js';

const ACTIVITY_EVENTS = [
  'mousemove',
  'mousedown',
  'pointerdown',
  'pointermove',
  'keydown',
  'wheel',
  'touchstart',
  'focus',
];
const CHECK_INTERVAL_MS = 10 * 1000;

/**
 * Checks the backend for background work (upload indexing jobs, document jobs,
 * agent blackboards, or coding tasks) that may still be running even when the
 * user has closed the panel that started it.
 */
async function hasActiveBackendWork() {
  const [tasksResult, codingResult] = await Promise.allSettled([
    apiService.tasks.list(),
    apiService.coding.tasks(),
  ]);
  if (tasksResult.status === 'fulfilled' && Number(tasksResult.value?.data?.active) > 0) {
    return true;
  }
  if (codingResult.status === 'fulfilled') {
    const codingTasks = Array.isArray(codingResult.value?.data?.tasks)
      ? codingResult.value.data.tasks
      : [];
    const inactive = new Set([
      'done',
      'completed',
      'cancelled',
      'error',
      'failed',
      'blocked',
      'awaiting_approval',
      'waiting_approval',
      'paused',
    ]);
    if (codingTasks.some((task) => task && !inactive.has(String(task.status || '').toLowerCase()))) {
      return true;
    }
  }
  return false;
}

/**
 * Logs out a signed-in user after 5 minutes of no mouse/keyboard interaction,
 * unless any operation is running in the client or on the backend. While work
 * is running, the session stays logged in and the 5-minute idle timer restarts
 * once the work completes.
 */
export function useIdleLogout({ timeoutMs = IDLE_LOGOUT_MS } = {}) {
  const userId = useAppStore((state) => state.user?.id);

  useEffect(() => {
    if (!userId) return undefined;

    let lastActivity = Date.now();
    let checking = false;

    const markActive = () => {
      lastActivity = Date.now();
    };
    ACTIVITY_EVENTS.forEach((name) => window.addEventListener(name, markActive, { passive: true }));
    window.addEventListener('scroll', markActive, { passive: true, capture: true });

    // Any active operation resets the idle timer so the full 5-minute window
    // starts after running work finishes. Unattended approval modals never pause logout.
    const unsubscribeStore = useAppStore.subscribe((state) => {
      if (isAppActivelyWorking(state)) {
        lastActivity = Date.now();
      }
    });

    const timer = setInterval(async () => {
      if (checking) return;
      const state = useAppStore.getState();
      if (!state.user) return;
      const busy = isAppActivelyWorking(state);
      if (busy) {
        lastActivity = Date.now();
        return;
      }
      if (!shouldIdleLogout({ idleMs: Date.now() - lastActivity, timeoutMs, busy, signedIn: true }))
        return;

      checking = true;
      try {
        // Confirm no background server task (upload indexing, document job, coding agent) is running.
        if (await hasActiveBackendWork()) {
          lastActivity = Date.now();
          return;
        }
        const current = useAppStore.getState();
        if (!current.user) return;
        const stillBusy = isAppActivelyWorking(current);
        if (stillBusy) {
          lastActivity = Date.now();
          return;
        }
        if (
          shouldIdleLogout({
            idleMs: Date.now() - lastActivity,
            timeoutMs,
            busy: stillBusy,
            signedIn: Boolean(current.user),
          })
        ) {
          await current.logout();
        }
      } finally {
        checking = false;
      }
    }, CHECK_INTERVAL_MS);

    return () => {
      clearInterval(timer);
      unsubscribeStore();
      ACTIVITY_EVENTS.forEach((name) => window.removeEventListener(name, markActive));
      window.removeEventListener('scroll', markActive, { capture: true });
    };
  }, [userId, timeoutMs]);
}
