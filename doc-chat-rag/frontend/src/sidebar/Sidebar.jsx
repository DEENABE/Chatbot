import React, { useEffect, useMemo, useState } from 'react';
import { motion } from 'framer-motion';
import {
  Activity,
  ArrowUpRight,
  BookOpen,
  Brain,
  Check,
  Languages,
  LogOut,
  PanelLeftClose,
  Search,
  Settings,
  Sparkles,
  SquarePen,
  Trash2,
  Wand2,
  X,
} from 'lucide-react';
import { useAppStore } from '../stores/useAppStore.js';
import { useNavStore } from '../stores/useNavStore.js';
import { useTranslatorStore } from '../stores/useTranslatorStore.js';
import UserAvatar from '../components/UserAvatar.jsx';
import { presets } from '../animations/presets.js';

const SIDEBAR_HISTORY_LIMIT = 8;

/**
 * Left navigation sidebar matching Image 1's clean ethereal layout:
 * - Brand + collapse toggle
 * - Pill Search bar (live filters Chat History)
 * - Pill nav items: New Chat, Translator, Library (Knowledge), Memories
 * - Chat History list with ↗ arrows
 * - Compact Settings, Diagnostics, Profile & Logout footer
 */
export default function Sidebar({ open, onClose }) {
  const tab = useNavStore((state) => state.tab);
  const workspaceTab = useNavStore((state) => state.workspaceTab);
  const setTab = useNavStore((state) => state.setTab);
  const openWorkspace = useNavStore((state) => state.openWorkspace);
  const openSettings = useNavStore((state) => state.openSettings);

  const user = useAppStore((state) => state.user);
  const logout = useAppStore((state) => state.logout);
  const conversations = useAppStore((state) => state.conversations);
  const activeChatId = useAppStore((state) => state.activeChatId);
  const generatingChats = useAppStore((state) => state.generatingChats);
  const documents = useAppStore((state) => state.documents);
  const totalLearningLessons = useAppStore((state) => state.totalLearningLessons);
  const selectChat = useAppStore((state) => state.selectChat);
  const createChat = useAppStore((state) => state.createChat);
  const deleteChat = useAppStore((state) => state.deleteChat);
  const clearAllChats = useAppStore((state) => state.clearAllChats);
  const fetchHistory = useAppStore((state) => state.fetchHistory);
  const isTranslatingDoc = useTranslatorStore((state) => state.isTranslatingDoc);
  const docProgress = useTranslatorStore((state) => state.docProgress);
  const hasUnreadDocResult = useTranslatorStore((state) => state.hasUnreadDocResult);

  const [searchQuery, setSearchQuery] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState(null);
  const [confirmClearAll, setConfirmClearAll] = useState(false);

  useEffect(() => {
    fetchHistory();
  }, [fetchHistory]);

  const displayName = user?.displayName || user?.username || '';

  const filteredChats = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const list = Array.isArray(conversations) ? conversations : [];
    if (!q) return list.slice(0, SIDEBAR_HISTORY_LIMIT);
    return list
      .filter((chat) => {
        if ((chat.title || '').toLowerCase().includes(q)) return true;
        return (chat.messages || []).some(
          (m) => typeof m?.content === 'string' && m.content.toLowerCase().includes(q),
        );
      })
      .slice(0, 14);
  }, [conversations, searchQuery]);

  const startNewChat = () => {
    createChat();
    setTab('chat');
  };

  const navItems = [
    {
      id: 'new-chat',
      label: 'New Chat',
      icon: SquarePen,
      active: tab === 'chat' && !activeChatId,
      onClick: startNewChat,
    },
    {
      id: 'prompts',
      label: 'Prompt Generator',
      icon: Wand2,
      active: tab === 'prompts',
      onClick: () => setTab('prompts'),
    },
    {
      id: 'translator',
      label: 'Translator',
      icon: Languages,
      badge: isTranslatingDoc
        ? `${docProgress?.percent ?? 0}%`
        : hasUnreadDocResult
          ? 'Done'
          : null,
      liveDot: isTranslatingDoc,
      active: tab === 'translator',
      onClick: () => setTab('translator'),
    },
    {
      id: 'library',
      label: 'Library',
      icon: BookOpen,
      badge: documents.length > 0 ? documents.length : null,
      active: tab === 'workspace' && workspaceTab === 'knowledge',
      onClick: () => openWorkspace('knowledge'),
    },
    {
      id: 'memories',
      label: 'Memories',
      icon: Brain,
      badge: totalLearningLessons > 0 ? totalLearningLessons : null,
      active: tab === 'workspace' && workspaceTab === 'memories',
      onClick: () => openWorkspace('memories'),
    },
  ];

  if (!open) return null;

  return (
    <motion.aside
      initial={{ width: 0, opacity: 0.6 }}
      animate={{ width: 256, opacity: 1 }}
      exit={{ width: 0, opacity: 0 }}
      transition={presets.springSmooth}
      aria-label="Main navigation"
      className="app-sidebar relative z-20 flex h-full min-h-0 w-64 shrink-0 flex-col overflow-hidden select-none"
    >
      {/* Top brand header + collapse toggle */}
      <div className="flex h-14 shrink-0 items-center justify-between px-4">
        <button
          type="button"
          onClick={startNewChat}
          title="Chanakya AI — Start a new chat"
          className="flex min-w-0 items-center gap-2.5 cursor-pointer"
        >
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-[#4f6ef7] via-[#6366f1] to-[#8b5cf6] keep-white shadow-md shadow-indigo-500/25">
            <Sparkles size={15} />
          </span>
          <span className="truncate text-[15px] font-bold tracking-tight">
            CHANAKYA AI
          </span>
        </button>

        <button
          type="button"
          onClick={onClose}
          aria-label="Collapse sidebar"
          title="Collapse sidebar"
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[var(--app-muted)] hover:bg-[var(--app-surface-hover)] hover:text-[var(--app-ink)] transition-colors cursor-pointer"
        >
          <PanelLeftClose size={16} />
        </button>
      </div>

      {/* Scrollable middle */}
      <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-3 pb-3">
        {/* Pill Search Bar (like Image 1) */}
        <div className="relative mt-1 mb-3">
          <Search
            size={14}
            className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-[var(--app-muted)]"
          />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search"
            aria-label="Search chats"
            className="app-pill h-9 w-full rounded-full pl-9 pr-8 text-xs placeholder:text-[var(--app-faint)] focus:border-[var(--app-accent)]"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              aria-label="Clear search"
              className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-full p-0.5 text-[var(--app-muted)] hover:text-[var(--app-ink)] cursor-pointer"
            >
              <X size={12} />
            </button>
          )}
        </div>

        {/* Stacked pill navigation items (matching Image 1) */}
        <nav className="space-y-1.5" aria-label="Primary sections">
          {navItems.map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                type="button"
                aria-current={item.active ? 'page' : undefined}
                onClick={item.onClick}
                className={`flex h-10 w-full items-center gap-2.5 rounded-full px-3.5 text-[13px] font-medium cursor-pointer transition-all ${
                  item.active ? 'app-pill-active' : 'app-pill'
                }`}
              >
                <Icon
                  size={15}
                  className={item.active ? 'text-[var(--app-accent)]' : 'text-[var(--app-muted)]'}
                />
                <span className="min-w-0 flex-1 truncate text-left">{item.label}</span>
                {item.liveDot && (
                  <span
                    className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-emerald-500"
                    title="Translating in background"
                  />
                )}
                {item.badge != null && (
                  <span className="rounded-full bg-[#4f6ef7]/12 px-2 py-0.5 text-[10px] font-semibold text-[#4f6ef7] tabular-nums">
                    {item.badge}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        {/* Chat History section with per-chat delete & clear all */}
        <div className="mt-5">
          <div className="mb-2 flex items-center justify-between gap-1 px-2">
            <span className="text-[11.5px] font-semibold text-[var(--app-ink-2)]">
              Chat History
            </span>
            <div className="flex items-center gap-0.5">
              {conversations.length > 0 &&
                (confirmClearAll ? (
                  <div className="flex items-center gap-1 rounded-lg bg-red-500/10 px-1.5 py-0.5 text-[10px]">
                    <span className="font-medium text-red-500">Clear?</span>
                    <button
                      type="button"
                      onClick={() => {
                        clearAllChats();
                        setConfirmClearAll(false);
                        setConfirmDeleteId(null);
                      }}
                      title="Confirm clear all history"
                      aria-label="Confirm clear all history"
                      className="rounded p-0.5 text-red-500 hover:bg-red-500/20 cursor-pointer"
                    >
                      <Check size={11} />
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmClearAll(false)}
                      title="Cancel"
                      aria-label="Cancel clear all history"
                      className="rounded p-0.5 text-[var(--app-muted)] hover:text-[var(--app-ink)] cursor-pointer"
                    >
                      <X size={11} />
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      setConfirmDeleteId(null);
                      setConfirmClearAll(true);
                    }}
                    title="Delete all chat history"
                    aria-label="Delete all chat history"
                    className="rounded-md p-1 text-[var(--app-muted)] hover:bg-red-500/10 hover:text-red-500 transition-colors cursor-pointer"
                  >
                    <Trash2 size={12} />
                  </button>
                ))}
              <button
                type="button"
                onClick={() => setTab('history')}
                title="Open full chat history"
                aria-label="Open full chat history"
                className="rounded-md p-1 text-[var(--app-muted)] hover:bg-[var(--app-surface-hover)] hover:text-[var(--app-ink)] transition-colors cursor-pointer"
              >
                <ArrowUpRight size={13} />
              </button>
            </div>
          </div>

          {filteredChats.length === 0 ? (
            <p className="px-2 py-2 text-[11px] text-[var(--app-faint)]">
              {searchQuery ? 'No matching chats' : 'Your conversations will appear here'}
            </p>
          ) : (
            <div className="space-y-0.5">
              {filteredChats.map((chat) => {
                const active = tab === 'chat' && activeChatId === chat.id;
                const confirming = confirmDeleteId === chat.id;
                return (
                  <div
                    key={chat.id}
                    className={`group flex w-full items-center gap-1 rounded-xl px-2 py-1.5 text-[12px] transition-colors ${
                      active
                        ? 'app-pill-active font-semibold'
                        : 'text-[var(--app-ink-2)] hover:bg-[var(--app-surface-hover)] hover:text-[var(--app-ink)]'
                    }`}
                  >
                    <button
                      type="button"
                      title={chat.title || 'Untitled chat'}
                      onClick={() => {
                        setConfirmDeleteId(null);
                        setTab('chat');
                        selectChat(chat.id);
                      }}
                      className="flex min-w-0 flex-1 items-center gap-2 text-left cursor-pointer"
                    >
                      <ArrowUpRight
                        size={13}
                        className={`shrink-0 transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5 ${
                          active ? 'text-[var(--app-accent)]' : 'text-[var(--app-muted)]'
                        }`}
                      />
                      <span className="min-w-0 flex-1 truncate">
                        {chat.title || 'Untitled chat'}
                      </span>
                    </button>

                    {generatingChats[chat.id] && !confirming && (
                      <span
                        className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-emerald-500"
                        title="Generating response"
                      />
                    )}

                    {confirming ? (
                      <div className="flex shrink-0 items-center gap-0.5">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            deleteChat(chat.id);
                            setConfirmDeleteId(null);
                          }}
                          title="Confirm delete chat"
                          aria-label={`Confirm delete ${chat.title || 'chat'}`}
                          className="rounded-md p-1 text-red-500 hover:bg-red-500/15 cursor-pointer"
                        >
                          <Check size={12} />
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setConfirmDeleteId(null);
                          }}
                          title="Cancel delete"
                          aria-label="Cancel delete"
                          className="rounded-md p-1 text-[var(--app-muted)] hover:text-[var(--app-ink)] cursor-pointer"
                        >
                          <X size={12} />
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setConfirmClearAll(false);
                          setConfirmDeleteId(chat.id);
                        }}
                        title="Delete chat"
                        aria-label={`Delete ${chat.title || 'chat'}`}
                        className="shrink-0 rounded-md p-1 text-[var(--app-muted)] opacity-0 transition-all hover:bg-red-500/10 hover:text-red-500 focus-visible:opacity-100 group-hover:opacity-100 cursor-pointer"
                      >
                        <Trash2 size={12} />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Compact theme-consistent footer: Diagnostics, Settings, Profile, Logout */}
      <div className="shrink-0 border-t border-[var(--app-border)] p-3 space-y-2">
        <div className="grid grid-cols-2 gap-1.5">
          <button
            type="button"
            onClick={() => openWorkspace('diagnostics')}
            className={`flex h-8 items-center justify-center gap-1.5 rounded-xl text-[11.5px] font-medium cursor-pointer ${
              tab === 'workspace' && workspaceTab === 'diagnostics' ? 'app-pill-active' : 'app-pill'
            }`}
          >
            <Activity size={13} />
            <span>Diagnostics</span>
          </button>
          <button
            type="button"
            onClick={() => setTab('settings')}
            className={`flex h-8 items-center justify-center gap-1.5 rounded-xl text-[11.5px] font-medium cursor-pointer ${
              tab === 'settings' ? 'app-pill-active' : 'app-pill'
            }`}
          >
            <Settings size={13} />
            <span>Settings</span>
          </button>
        </div>

        {user && (
          <div className="app-pill flex items-center gap-2.5 rounded-2xl p-2">
            <button
              type="button"
              onClick={() => openSettings('profile')}
              className="flex min-w-0 flex-1 items-center gap-2.5 text-left cursor-pointer"
              title="Open profile"
            >
              <UserAvatar className="h-8 w-8 shrink-0 rounded-full text-xs" />
              <div className="min-w-0 flex-1">
                <div className="truncate text-xs font-semibold leading-tight">
                  {displayName}
                </div>
                <div className="truncate text-[10px] text-[var(--app-muted)]">
                  @{user.username}
                </div>
              </div>
            </button>
            <button
              type="button"
              onClick={logout}
              title="Log out"
              aria-label="Log out"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[var(--app-muted)] hover:bg-red-500/10 hover:text-red-500 transition-colors cursor-pointer"
            >
              <LogOut size={14} />
            </button>
          </div>
        )}
      </div>
    </motion.aside>
  );
}
