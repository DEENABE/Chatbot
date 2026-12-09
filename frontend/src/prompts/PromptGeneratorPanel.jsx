import React, { useEffect, useRef } from 'react';
import { X } from 'lucide-react';
import { useAppStore } from '../stores/useAppStore.js';
import { usePromptGeneratorStore } from '../stores/usePromptGeneratorStore.js';
import DashboardView from './DashboardView.jsx';
import GeneratorView from './GeneratorView.jsx';
import TemplatesView from './TemplatesView.jsx';
import HistoryView from './HistoryView.jsx';
import CategoriesView from './CategoriesView.jsx';
import DataView from './DataView.jsx';
import './promptGenerator.css';

const SUB_NAV_ITEMS = [
  { id: 'dashboard', label: 'Dashboard' },
  { id: 'generator', label: 'Generator' },
  { id: 'templates', label: 'Templates' },
  { id: 'history', label: 'History' },
  { id: 'categories', label: 'Categories' },
  { id: 'data', label: 'Data' },
];

/**
 * Full Prompt Generator workspace matching both reference screenshots:
 * - Dark vertical sub-sidebar ("Prompt Generator" + Dashboard, Generator, Templates, History, Categories, Data)
 * - Right canvas displaying the selected sub-view
 */
export default function PromptGeneratorPanel() {
  const userId = useAppStore((s) => s.user?.id || null);
  const section = usePromptGeneratorStore((s) => s.section);
  const setSection = usePromptGeneratorStore((s) => s.setSection);
  const fetchState = usePromptGeneratorStore((s) => s.fetchState);
  const resetStoreOnLogout = usePromptGeneratorStore((s) => s.resetStoreOnLogout);
  const loading = usePromptGeneratorStore((s) => s.loading);
  const loaded = usePromptGeneratorStore((s) => s.loaded);
  const loadedForUserId = usePromptGeneratorStore((s) => s.loadedForUserId);
  const error = usePromptGeneratorStore((s) => s.error);
  const notice = usePromptGeneratorStore((s) => s.notice);
  const clearMessages = usePromptGeneratorStore((s) => s.clearMessages);

  const prevUserIdRef = useRef(userId);

  useEffect(() => {
    if (prevUserIdRef.current && prevUserIdRef.current !== userId) {
      resetStoreOnLogout();
    }
    prevUserIdRef.current = userId;
    if (userId) {
      const needsReload = !loaded || (loadedForUserId && loadedForUserId !== userId);
      fetchState(needsReload, userId);
    }
  }, [userId, loaded, loadedForUserId, fetchState, resetStoreOnLogout]);

  return (
    <div className="pg-root flex h-full min-h-0 w-full flex-col overflow-hidden md:flex-row">
      {/* Dark Left Sub-Sidebar (matches both reference screenshots) */}
      <aside
        aria-label="Prompt Generator sections"
        className="pg-sidebar hidden w-48 shrink-0 flex-col py-5 md:flex lg:w-52 select-none"
      >
        <div className="px-4 pb-5">
          <button
            type="button"
            onClick={() => setSection('dashboard')}
            className="text-left cursor-pointer"
          >
            <div className="text-[17px] font-bold leading-tight tracking-tight text-[var(--pg-sidebar-title)]">
              Prompt
            </div>
            <div className="text-[17px] font-bold leading-tight tracking-tight text-[var(--pg-sidebar-title)]">
              Generator
            </div>
          </button>
        </div>

        <nav className="flex-1 space-y-1 px-2.5">
          {SUB_NAV_ITEMS.map((item) => {
            const active = section === item.id;
            return (
              <button
                key={item.id}
                type="button"
                aria-current={active ? 'page' : undefined}
                onClick={() => setSection(item.id)}
                className={`flex w-full items-center rounded-lg px-3 py-2 text-left text-[13px] transition-colors cursor-pointer ${
                  active
                    ? 'bg-[var(--pg-sidebar-active-bg)] font-medium text-[var(--pg-sidebar-active-ink)]'
                    : 'text-[var(--pg-sidebar-link)] hover:bg-white/[0.06] hover:text-[var(--pg-sidebar-link-hover)]'
                }`}
              >
                {item.label}
              </button>
            );
          })}
        </nav>
      </aside>

      {/* Compact Horizontal Nav on Narrow Screens */}
      <div className="pg-sidebar flex shrink-0 items-center gap-1 overflow-x-auto px-3 py-2 md:hidden">
        <span className="mr-2 shrink-0 text-[13px] font-bold text-[var(--pg-sidebar-title)]">
          Prompt Generator
        </span>
        {SUB_NAV_ITEMS.map((item) => {
          const active = section === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setSection(item.id)}
              className={`shrink-0 rounded-md px-2.5 py-1 text-[12px] cursor-pointer ${
                active
                  ? 'bg-[var(--pg-sidebar-active-bg)] font-medium text-[var(--pg-sidebar-active-ink)]'
                  : 'text-[var(--pg-sidebar-link)] hover:text-[var(--pg-sidebar-link-hover)]'
              }`}
            >
              {item.label}
            </button>
          );
        })}
      </div>

      {/* Main Content Area */}
      <div className="pg-canvas min-w-0 flex-1 overflow-y-auto px-4 py-5 sm:px-7 sm:py-6">
        {(error || notice) && (
          <div className="mx-auto mb-4 max-w-6xl">
            {error && (
              <div className="flex items-center justify-between gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-3.5 py-2 text-[12.5px] text-red-500">
                <span>{error}</span>
                <button
                  type="button"
                  onClick={clearMessages}
                  aria-label="Dismiss message"
                  className="rounded p-0.5 hover:bg-red-500/15 cursor-pointer"
                >
                  <X size={13} />
                </button>
              </div>
            )}
            {notice && !error && (
              <div className="flex items-center justify-between gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3.5 py-2 text-[12.5px] text-emerald-600 dark:text-emerald-400">
                <span>{notice}</span>
                <button
                  type="button"
                  onClick={clearMessages}
                  aria-label="Dismiss message"
                  className="rounded p-0.5 hover:bg-emerald-500/15 cursor-pointer"
                >
                  <X size={13} />
                </button>
              </div>
            )}
          </div>
        )}

        {loading && !loaded ? (
          <div className="flex h-52 items-center justify-center text-xs uppercase tracking-widest text-[var(--pg-muted)] animate-pulse">
            Loading Prompt Generator...
          </div>
        ) : section === 'dashboard' ? (
          <DashboardView />
        ) : section === 'generator' ? (
          <GeneratorView />
        ) : section === 'templates' ? (
          <TemplatesView />
        ) : section === 'history' ? (
          <HistoryView />
        ) : section === 'categories' ? (
          <CategoriesView />
        ) : (
          <DataView />
        )}
      </div>
    </div>
  );
}
