import React, { Suspense, useEffect, useRef, useState } from 'react';
import { useAppStore } from '../stores/useAppStore.js';
import { useNavStore } from '../stores/useNavStore.js';
import AppNavbar from './AppNavbar.jsx';
import ErrorBoundary from './ErrorBoundary.jsx';

const LoginScreen = React.lazy(() => import('./LoginScreen.jsx'));
const Sidebar = React.lazy(() => import('../sidebar/Sidebar.jsx'));
const ChatArea = React.lazy(() => import('../chat/ChatArea.jsx'));
const InputArea = React.lazy(() => import('../chat/InputArea.jsx'));
const TranslatorPanel = React.lazy(() => import('../translator/TranslatorPanel.jsx'));
const PromptGeneratorPanel = React.lazy(() => import('../prompts/PromptGeneratorPanel.jsx'));
const HistoryPanel = React.lazy(() => import('../history/HistoryPanel.jsx'));
const WorkspaceHub = React.lazy(() => import('../workspace/WorkspaceHub.jsx'));
const CodingPanel = React.lazy(() => import('../coding/CodingPanel.jsx'));
const SettingsPanel = React.lazy(() => import('../settings/SettingsPanel.jsx'));

export default function MainLayout() {
  const user = useAppStore((state) => state.user);
  const isAuthLoading = useAppStore((state) => state.isAuthLoading);
  const settings = useAppStore((state) => state.settings);
  const activeChatId = useAppStore((state) => state.activeChatId);
  const activeMessages = useAppStore((state) => state.activeMessages);
  // chat | coding | translator | workspace | history | settings (see stores/useNavStore.js)
  const activeTab = useNavStore((state) => state.tab);
  const resizeRef = useRef(null);
  // Full-screen fills the display edge to edge; only the windowed layout gets
  // rounded corners and drag-resize handles.
  const isFull = useAppStore((state) => state.windowMode) === 'full';

  const [sidebarOpen, setSidebarOpen] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 760 : true,
  );

  const isDark = settings.theme === 'dark';
  const themeClass = isDark ? 'theme-dark' : 'theme-light';

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.dataset.theme = isDark ? 'dark' : 'light';
    }
  }, [isDark]);

  useEffect(() => {
    const onResize = () => {
      if (window.innerWidth < 700) setSidebarOpen(false);
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  if (!user) {
    // The session token lives in the Electron main process, not localStorage,
    // so on every launch there's a brief async round trip (checkAuth, in
    // App.jsx) before we know whether a still-valid session exists. Showing
    // the login form during that window would flash it even for a normal
    // "app just restarted, session's fine" case — wait for that check first.
    if (isAuthLoading) {
      return (
        <div
          className={`${themeClass} app-canvas flex h-screen w-screen items-center justify-center text-xs font-mono uppercase tracking-widest animate-pulse`}
        >
          Checking session...
        </div>
      );
    }
    return (
      <div className={`${themeClass} app-canvas h-screen w-screen overflow-hidden`}>
        <Suspense
          fallback={
            <div className="flex h-full w-full items-center justify-center text-xs font-mono uppercase tracking-widest animate-pulse">
              Checking credentials...
            </div>
          }
        >
          <LoginScreen />
        </Suspense>
      </div>
    );
  }

  // Handle Electron window resizing via custom border-drag handles
  const startResize = (e, direction) => {
    e.preventDefault();
    if (!window.electronAPI) return;

    resizeRef.current = {
      startX: e.screenX,
      startY: e.screenY,
      startW: window.innerWidth,
      startH: window.innerHeight,
    };

    const handleMouseMove = (moveEvent) => {
      if (!resizeRef.current) return;
      const deltaX = moveEvent.screenX - resizeRef.current.startX;
      const deltaY = moveEvent.screenY - resizeRef.current.startY;

      let newW = resizeRef.current.startW;
      let newH = resizeRef.current.startH;

      if (direction === 'se') {
        newW = Math.max(380, resizeRef.current.startW + deltaX);
        newH = Math.max(500, resizeRef.current.startH + deltaY);
      } else if (direction === 's') {
        newH = Math.max(500, resizeRef.current.startH + deltaY);
      } else if (direction === 'w') {
        newW = Math.max(380, resizeRef.current.startW + deltaX);
      }

      window.electronAPI.resize(newW, newH);
    };

    const handleMouseUp = () => {
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
      resizeRef.current = null;
    };

    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);
  };

  const accent = settings.accentColor || '#4f6ef7';
  // Appearance › Transparency: the small floating desktop window becomes see-through and blurred.
  // Full screen (and the browser) always use the solid canvas.
  const useGlass = Boolean(settings.transparency && !isFull && window.electronAPI);
  const glassStyle = useGlass
    ? {
        background: `rgba(${isDark ? '13, 16, 27' : '226, 233, 245'}, ${settings.windowOpacity})`,
        backdropFilter: 'blur(16px)',
        WebkitBackdropFilter: 'blur(16px)',
      }
    : undefined;

  // On an empty chat the composer sits inside the Welcome screen; once chatting it docks below.
  const isEmptyChat = activeTab === 'chat' && !activeChatId && activeMessages.length === 0;

  return (
    <div
      className={`${themeClass} flex h-screen w-screen overflow-hidden relative select-none ${isFull ? '' : 'rounded-2xl border'}`}
      style={{ borderColor: `${accent}26`, ...glassStyle }}
    >
      <Suspense fallback={<div className="app-sidebar w-64 shrink-0 animate-pulse" />}>
        <Sidebar open={sidebarOpen} onClose={() => setSidebarOpen(false)} />
      </Suspense>

      <main
        className={`${useGlass ? '' : 'app-canvas'} min-w-0 flex-1 flex flex-col overflow-hidden relative`}
      >
        {/* One navbar on every page (Chat, Coding, Translator, Workspace, History, Settings) */}
        <AppNavbar
          sidebarOpen={sidebarOpen}
          onToggleSidebar={() => setSidebarOpen((open) => !open)}
        />

        {activeTab === 'chat' ? (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden relative">
            <div className="relative flex-1 overflow-hidden">
              <ErrorBoundary variant="inline">
                <Suspense
                  fallback={
                    <div className="flex h-full items-center justify-center text-xs uppercase tracking-widest text-[var(--app-muted)] animate-pulse">
                      Loading chat…
                    </div>
                  }
                >
                  <ChatArea activeTab="chat" />
                </Suspense>
              </ErrorBoundary>
            </div>
            {!isEmptyChat && (
              <Suspense fallback={<div className="h-20" />}>
                <InputArea />
              </Suspense>
            )}
          </div>
        ) : (
          <div className="min-h-0 flex-1 overflow-hidden relative">
            <Suspense
              fallback={
                <div className="flex h-full w-full items-center justify-center text-xs uppercase tracking-widest text-[var(--app-muted)] animate-pulse">
                  <span>Synchronizing workspace...</span>
                </div>
              }
            >
              {activeTab === 'prompts' ? (
                <PromptGeneratorPanel />
              ) : activeTab === 'coding' ? (
                <CodingPanel />
              ) : activeTab === 'translator' ? (
                <TranslatorPanel />
              ) : activeTab === 'workspace' ? (
                <WorkspaceHub />
              ) : activeTab === 'history' ? (
                <HistoryPanel />
              ) : activeTab === 'settings' ? (
                <SettingsPanel />
              ) : (
                <ChatArea activeTab="chat" />
              )}
            </Suspense>
          </div>
        )}
      </main>

      {/* Resize corner and edge drag handles — windowed layout only */}
      {!isFull && window.electronAPI && (
        <>
          <div
            onMouseDown={(e) => startResize(e, 'se')}
            className="absolute bottom-0 right-0 w-4 h-4 cursor-se-resize z-50 flex items-end justify-end p-0.5 pointer-events-auto"
          >
            <svg width="8" height="8" viewBox="0 0 8 8" className="opacity-45" style={{ fill: accent }}>
              <path d="M6 0l2 2-6 6h-2v-2z" />
            </svg>
          </div>
          <div
            onMouseDown={(e) => startResize(e, 's')}
            className="absolute bottom-0 left-4 right-4 h-1.5 cursor-s-resize z-50"
          />
        </>
      )}
    </div>
  );
}
