import { useEffect } from 'react';
import { useAppStore } from '../stores/useAppStore.js';
import { isAppBusy, shouldCollapse } from './idlePolicy.js';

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
 * Shrinks the full-screen or windowed app back to the bubble after a stretch
 * with no mouse or keyboard use. Desktop app only.
 */
export function useIdleCollapse() {
  const isExpanded = useAppStore((state) => state.isExpanded);

  useEffect(() => {
    if (!isExpanded || !window.electronAPI) return undefined;

    let lastActivity = Date.now();
    const markActive = () => {
      lastActivity = Date.now();
    };
    ACTIVITY_EVENTS.forEach((name) => window.addEventListener(name, markActive, { passive: true }));
    window.addEventListener('scroll', markActive, { passive: true, capture: true });

    // Reset the idle clock whenever a query or background task is active so the
    // full idle timeout only begins after all running work completes.
    const unsubscribeStore = useAppStore.subscribe((state) => {
      if (isAppBusy(state)) {
        lastActivity = Date.now();
      }
    });

    const timer = setInterval(() => {
      const state = useAppStore.getState();
      const busy = isAppBusy(state, { hidden: document.hidden });
      if (busy) {
        lastActivity = Date.now();
        return;
      }
      if (shouldCollapse({ idleMs: Date.now() - lastActivity, busy })) {
        state.setWindowMode('bubble');
      }
    }, CHECK_INTERVAL_MS);

    return () => {
      clearInterval(timer);
      unsubscribeStore();
      ACTIVITY_EVENTS.forEach((name) => window.removeEventListener(name, markActive));
      window.removeEventListener('scroll', markActive, { capture: true });
    };
  }, [isExpanded]);
}
