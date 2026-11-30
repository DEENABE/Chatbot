import React, { Suspense, useEffect, useState } from 'react';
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
const SettingsPanel = React.lazy(() => import('../settings/SettingsPanel.jsx'));

export default function MainLayout() {
  const user = useAppStore((state) => state.user);
  const isAuthLoading = useAppStore((state) => state.isAuthLoading);
  const settings = useAppStore((state) => state.settings);
  const activeChatId = useAppStore((state) => state.activeChatId);
  const activeMessages = useAppStore((state) => state.activeMessages);
  const activeTab = useNavStore((state) => state.tab);

  const [sidebarOpen, setSidebarOpen] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 760 : true,
  );

  const isDark = settings.theme === 'dark';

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

  const themeClass = isDark ? 'theme-dark' : 'theme-light';

  if (!user) {
    if (isAuthLoading) {
      return (
        <div className={`${themeClass} app-canvas flex h-screen w-screen items-center justify-center text-xs font-mono uppercase tracking-widest animate-pulse`}>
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

  const isEmptyChat = activeTab === 'chat' && !activeChatId && activeMessages.length === 0;

  return (
    <div className={`${themeClass} flex h-screen w-screen overflow-hidden relative select-none`}>
      <Suspense
        fallback={<div className="app-sidebar w-64 shrink-0 animate-pulse" />}
      >
        <Sidebar open={sidebarOpen} onClose={() => setSidebarOpen(false)} />
      </Suspense>

      <main className="app-canvas min-w-0 flex-1 flex flex-col overflow-hidden relative">
        {/* Unified Navbar identical across EVERY page (Chat, Library, Memories, Projects, History, Settings) */}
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
            {/* On empty chat, InputArea is centered inside Welcome (Image 1); once chatting, docked at bottom */}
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
    </div>
  );
}
