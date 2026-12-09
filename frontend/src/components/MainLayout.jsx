import React, { Suspense, useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { ArrowRight, CheckCircle2 } from 'lucide-react';
import { useAppStore } from '../stores/useAppStore.js';
import { useNavStore } from '../stores/useNavStore.js';
import AppNavbar from './AppNavbar.jsx';
import ErrorBoundary from './ErrorBoundary.jsx';
import ChanakyaLogo from './ChanakyaLogo.jsx';
import robotMascot from '../assets/auth_robot_mascot.png';
import chanakyaHero from '../assets/chanakya_cosmic_hero.jpg';

const LoginScreen = React.lazy(() => import('./LoginScreen.jsx'));
const Sidebar = React.lazy(() => import('../sidebar/Sidebar.jsx'));
const ContextPanel = React.lazy(() => import('./ContextPanel.jsx'));
const ChatArea = React.lazy(() => import('../chat/ChatArea.jsx'));
const InputArea = React.lazy(() => import('../chat/InputArea.jsx'));
const AgentsPanel = React.lazy(() => import('../agents/AgentsPanel.jsx'));
const ReportsPanel = React.lazy(() => import('../dashboard/ReportsPanel.jsx'));
const TranslatorPanel = React.lazy(() => import('../translator/TranslatorPanel.jsx'));
const PromptGeneratorPanel = React.lazy(() => import('../prompts/PromptGeneratorPanel.jsx'));
const HistoryPanel = React.lazy(() => import('../history/HistoryPanel.jsx'));
const WorkspaceHub = React.lazy(() => import('../workspace/WorkspaceHub.jsx'));
const CodingPanel = React.lazy(() => import('../coding/CodingPanel.jsx'));
const SettingsPanel = React.lazy(() => import('../settings/SettingsPanel.jsx'));

export default function MainLayout() {
  const user = useAppStore((state) => state.user);
  const isAuthLoading = useAppStore((state) => state.isAuthLoading);
  const authWelcomeEvent = useAppStore((state) => state.authWelcomeEvent);
  const clearAuthWelcomeEvent = useAppStore((state) => state.clearAuthWelcomeEvent);
  const settings = useAppStore((state) => state.settings);
  const activeChatId = useAppStore((state) => state.activeChatId);
  const activeMessages = useAppStore((state) => state.activeMessages);
  const createChat = useAppStore((state) => state.createChat);

  const activeTab = useNavStore((state) => state.tab);
  const setTab = useNavStore((state) => state.setTab);
  const contextPanelOpen = useNavStore((state) => state.contextPanelOpen);
  const toggleContextPanel = useNavStore((state) => state.toggleContextPanel);

  const resizeRef = useRef(null);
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

  // Global keyboard shortcuts for workspace ergonomics (Ctrl+N, Ctrl+B, Ctrl+\)
  useEffect(() => {
    const onKeyDown = (event) => {
      if (!(event.ctrlKey || event.metaKey)) return;
      const key = event.key.toLowerCase();
      if (key === 'n') {
        event.preventDefault();
        createChat();
        setTab('chat');
      } else if (key === 'b') {
        event.preventDefault();
        setSidebarOpen((open) => !open);
      } else if (event.key === '\\') {
        event.preventDefault();
        toggleContextPanel();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [createChat, setTab, toggleContextPanel]);

  if (!user) {
    if (isAuthLoading) {
      return (
        <div
          className={`${themeClass} ${isDark ? 'auth-portal-dark' : 'auth-portal-light'} relative flex h-screen w-screen items-center justify-center overflow-hidden p-6 select-none`}
        >
          <div className="mx-auto grid w-full max-w-[960px] grid-cols-1 items-center gap-8 md:grid-cols-12">
            <div className="hidden md:flex md:col-span-5 flex-col items-center">
              <div className="relative w-full max-w-[340px] overflow-hidden rounded-[28px] border border-[var(--border-default)] shadow-[var(--shadow-lg)]">
                <img
                  src={chanakyaHero}
                  alt="Chanakya AI"
                  className="h-[420px] w-full object-cover object-top"
                />
                <div
                  className="absolute inset-0 flex flex-col justify-between p-5"
                  style={{
                    background:
                      'linear-gradient(180deg, rgba(5, 8, 23, 0.72) 0%, rgba(5, 8, 23, 0.08) 38%, rgba(5, 8, 23, 0.92) 100%)',
                  }}
                >
                  <div className="flex items-center gap-2">
                    <ChanakyaLogo size={30} />
                    <span className="text-sm font-extrabold tracking-wide uppercase text-white">
                      CHANAKYA <span className="text-indigo-300">AI</span>
                    </span>
                  </div>
                  <div className="text-center">
                    <p className="font-serif text-sm italic text-white/95">
                      &ldquo;Knowledge is Power&rdquo;
                    </p>
                    <p className="mt-0.5 text-[11px] font-semibold text-indigo-300">— Chanakya</p>
                  </div>
                </div>
              </div>
            </div>

            <div className="md:col-span-7 flex items-center justify-center">
              <div className="ch-cosmic-card flex h-[340px] w-full max-w-[460px] flex-col items-center justify-center gap-5 rounded-[28px] p-8 text-center">
                <div className="ch-cosmic-spinner h-14 w-14" />
                <div>
                  <div className="text-sm font-bold text-[var(--text-primary)]">
                    Initializing Chanakya AI
                  </div>
                  <p className="mt-1 text-xs text-[var(--text-muted)]">
                    Verifying local session &amp; offline workspace…
                  </p>
                </div>
              </div>
            </div>
          </div>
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

  const accent = settings.accentColor || '#6366f1';
  const useGlass = Boolean(settings.transparency && !isFull && window.electronAPI);
  const glassStyle = useGlass
    ? {
        background: `rgba(${isDark ? '6, 9, 25' : '246, 248, 255'}, ${settings.windowOpacity})`,
        backdropFilter: 'blur(16px)',
        WebkitBackdropFilter: 'blur(16px)',
      }
    : undefined;

  const isEmptyChat = activeTab === 'chat' && !activeChatId && activeMessages.length === 0;

  return (
    <div
      className={`${themeClass} flex h-screen w-screen overflow-hidden relative select-none ${isFull ? '' : 'rounded-2xl border'}`}
      style={{ borderColor: `${accent}30`, ...glassStyle }}
    >
      <Suspense fallback={<div className="app-sidebar w-[264px] shrink-0 animate-pulse" />}>
        <Sidebar open={sidebarOpen} onClose={() => setSidebarOpen(false)} />
      </Suspense>

      <main
        className={`${useGlass ? '' : 'app-canvas'} min-w-0 flex-1 flex flex-col overflow-hidden relative`}
      >
        <AppNavbar
          sidebarOpen={sidebarOpen}
          onToggleSidebar={() => setSidebarOpen((open) => !open)}
        />

        <div className="relative flex min-h-0 flex-1 overflow-hidden">
          <div className="relative flex min-w-0 flex-1 flex-col overflow-hidden">
            {activeTab === 'chat' ? (
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden relative">
                <div className="relative flex-1 overflow-hidden">
                  <ErrorBoundary variant="inline">
                    <Suspense
                      fallback={
                        <div className="flex h-full items-center justify-center text-xs uppercase tracking-widest text-[var(--text-muted)] animate-pulse">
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
                    <div className="flex h-full w-full items-center justify-center text-xs uppercase tracking-widest text-[var(--text-muted)] animate-pulse">
                      <span>Synchronizing workspace...</span>
                    </div>
                  }
                >
                  {activeTab === 'agents' ? (
                    <AgentsPanel />
                  ) : activeTab === 'reports' ? (
                    <ReportsPanel />
                  ) : activeTab === 'prompts' ? (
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
          </div>

          {contextPanelOpen && (
            <ErrorBoundary variant="inline">
              <Suspense fallback={<div className="w-80 shrink-0 border-l border-[var(--border-subtle)]" />}>
                <ContextPanel />
              </Suspense>
            </ErrorBoundary>
          )}
        </div>
      </main>

      {/* Post-Registration "Welcome to Chanakya AI!" Success Screen Overlay */}
      <AnimatePresence>
        {authWelcomeEvent === 'register' && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-50 flex items-center justify-center p-4 backdrop-blur-xl"
            style={{
              background: isDark
                ? 'radial-gradient(60% 60% at 50% 50%, rgba(37, 99, 235, 0.25) 0%, rgba(5, 8, 22, 0.94) 75%)'
                : 'radial-gradient(60% 60% at 50% 50%, rgba(99, 102, 241, 0.14) 0%, rgba(246, 248, 255, 0.96) 75%)',
            }}
          >
            <motion.div
              initial={{ opacity: 0, scale: 0.94, y: 16 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 10 }}
              className="ch-cosmic-card grid w-full max-w-2xl grid-cols-1 items-center gap-6 rounded-[30px] p-8 sm:grid-cols-2"
            >
              <div className="relative flex flex-col items-center justify-center">
                <span
                  className="pointer-events-none absolute inset-4 rounded-full blur-3xl"
                  style={{
                    background:
                      'radial-gradient(circle, rgba(56, 189, 248, 0.45) 0%, rgba(99, 102, 241, 0.30) 50%, transparent 72%)',
                  }}
                />
                <motion.img
                  src={robotMascot}
                  alt="Chanakya AI Robot"
                  animate={{ y: [0, -8, 0] }}
                  transition={{ duration: 3.2, repeat: Infinity, ease: 'easeInOut' }}
                  className="relative z-10 h-44 w-44 object-contain drop-shadow-[0_18px_32px_rgba(37,99,235,0.45)]"
                />
                <span className="mt-1 h-2.5 w-32 rounded-full bg-cyan-400/35 blur-sm" />
              </div>

              <div className="flex flex-col items-center text-center sm:items-start sm:text-left">
                <span className="mb-4 flex h-16 w-16 items-center justify-center rounded-full border-2 border-cyan-400/60 bg-gradient-to-br from-blue-500/30 to-cyan-400/20 text-cyan-300 shadow-[0_0_32px_rgba(56,189,248,0.45)]">
                  <CheckCircle2 size={34} />
                </span>
                <h2 className="text-2xl font-extrabold tracking-tight text-[var(--text-primary)]">
                  Welcome to Chanakya AI!
                </h2>
                <p className="mt-2 text-xs leading-relaxed text-[var(--text-secondary)]">
                  Your account has been successfully created. Start exploring the power of private,
                  100% offline local AI.
                </p>
                <button
                  type="button"
                  onClick={() => {
                    clearAuthWelcomeEvent();
                    setTab('chat');
                  }}
                  className="ch-btn-gradient mt-6 inline-flex items-center gap-2 rounded-full px-6 py-2.5 text-xs font-bold cursor-pointer"
                >
                  <span>Start Chat</span>
                  <ArrowRight size={15} />
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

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
