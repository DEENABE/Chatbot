import React, { Suspense, useEffect } from 'react';
import { useAppStore } from './stores/useAppStore.js';
import { useIdleLogout } from './hooks/useIdleLogout.js';

const MainLayout = React.lazy(() => import('./components/MainLayout.jsx'));

export default function App() {
  const checkAuth = useAppStore((state) => state.checkAuth);
  const fetchModels = useAppStore((state) => state.fetchModels);
  const theme = useAppStore((state) => state.settings.theme);

  useIdleLogout();

  useEffect(() => {
    checkAuth();
    fetchModels();
  }, [checkAuth, fetchModels]);

  const isDark = theme === 'dark';

  return (
    <Suspense
      fallback={
        <div
          className={`${isDark ? 'theme-dark' : 'theme-light'} app-canvas w-screen h-screen flex flex-col items-center justify-center select-none`}
        >
          <div className="h-10 w-10 animate-spin rounded-full border-2 border-[#4f6ef7]/25 border-t-[#4f6ef7]" />
          <div className="mt-4 text-[10px] uppercase font-bold tracking-widest text-[var(--app-muted)] animate-pulse font-mono">
            Chanakya AI — Document Intelligence, RAG &amp; Translator
          </div>
        </div>
      }
    >
      <MainLayout />
    </Suspense>
  );
}
