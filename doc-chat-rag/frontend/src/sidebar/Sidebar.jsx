import React, { useEffect, useMemo, useRef, useState } from 'react';
import { motion } from 'framer-motion';
import {
  Activity,
  ArrowUpRight,
  BarChart3,
  BookOpen,
  Bot,
  Brain,
  Check,
  Info,
  Languages,
  LogOut,
  PanelLeftClose,
  Search,
  Settings,
  SquarePen,
  Trash2,
  Wand2,
  X,
} from 'lucide-react';
import { useAppStore } from '../stores/useAppStore.js';
import { useNavStore } from '../stores/useNavStore.js';
import { useTranslatorStore } from '../stores/useTranslatorStore.js';
import UserAvatar from '../components/UserAvatar.jsx';
import ChanakyaLogo from '../components/ChanakyaLogo.jsx';
import { presets } from '../animations/presets.js';

const SIDEBAR_HISTORY_LIMIT = 14;

function getDateBucket(iso) {
  if (!iso) return 'Recent';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'Recent';
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const ts = date.getTime();
  if (ts >= startOfToday) return 'Today';
  if (ts >= startOfToday - 86_400_000) return 'Yesterday';
  if (ts >= startOfToday - 7 * 86_400_000) return 'Previous 7 Days';
  return 'Older';
}

function groupChatsByDate(chats) {
  const order = ['Today', 'Yesterday', 'Previous 7 Days', 'Older', 'Recent'];
  const map = new Map();
  for (const chat of chats) {
    const bucket = getDateBucket(chat.updatedAt || chat.createdAt);
    if (!map.has(bucket)) map.set(bucket, []);
    map.get(bucket).push(chat);
  }
  return order.filter((b) => map.has(b)).map((b) => ({ label: b, items: map.get(b) }));
}

export default function Sidebar({ open, onClose }) {
  const tab = useNavStore((state) => state.tab);
  const workspaceTab = useNavStore((state) => state.workspaceTab);
  const settingsTab = useNavStore((state) => state.settingsTab);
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
  const searchInputRef = useRef(null);

  useEffect(() => {
    fetchHistory();
  }, [fetchHistory]);

  useEffect(() => {
    const onKeyDown = (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        searchInputRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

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
      .slice(0, 20);
  }, [conversations, searchQuery]);

  const groupedChats = useMemo(() => groupChatsByDate(filteredChats), [filteredChats]);

  const startNewChat = () => {
    createChat();
    setTab('chat');
  };

  const navItems = [
    {
      id: 'agents',
      label: 'AI Agents',
      icon: Bot,
      active: tab === 'agents',
      onClick: () => setTab('agents'),
    },
    {
      id: 'library',
      label: 'Knowledge Base',
      icon: BookOpen,
      badge: documents.length > 0 ? documents.length : null,
      active: tab === 'workspace' && workspaceTab === 'knowledge',
      onClick: () => openWorkspace('knowledge'),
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
      id: 'memories',
      label: 'Memories',
      icon: Brain,
      badge: totalLearningLessons > 0 ? totalLearningLessons : null,
      active: tab === 'workspace' && workspaceTab === 'memories',
      onClick: () => openWorkspace('memories'),
    },
    {
      id: 'reports',
      label: 'Reports',
      icon: BarChart3,
      active: tab === 'reports',
      onClick: () => setTab('reports'),
    },
    {
      id: 'settings',
      label: 'Settings',
      icon: Settings,
      active: tab === 'settings' && settingsTab !== 'about' && settingsTab !== 'diagnostics',
      onClick: () => openSettings('profile'),
    },
    {
      id: 'diagnostics',
      label: 'Diagnostics',
      icon: Activity,
      active:
        (tab === 'workspace' && workspaceTab === 'diagnostics') ||
        (tab === 'settings' && settingsTab === 'diagnostics'),
      onClick: () => openWorkspace('diagnostics'),
    },
    {
      id: 'about',
      label: 'About',
      icon: Info,
      active: tab === 'settings' && settingsTab === 'about',
      onClick: () => openSettings('about'),
    },
  ];

  if (!open) return null;

  const isNewChatActive = tab === 'chat' && !activeChatId;

  return (
    <motion.aside
      initial={{ width: 0, opacity: 0.65 }}
      animate={{ width: 264, opacity: 1 }}
      exit={{ width: 0, opacity: 0 }}
      transition={presets.springSmooth}
      aria-label="Main navigation"
      className="app-sidebar relative z-20 flex h-full min-h-0 w-[264px] shrink-0 flex-col overflow-hidden select-none"
    >
      {/* Top Brand Header + Collapse Toggle */}
      <div className="flex h-15 shrink-0 items-center justify-between px-3.5 pt-2 pb-1">
        <button
          type="button"
          onClick={startNewChat}
          title="Chanakya AI — Start a new chat"
          className="flex min-w-0 items-center gap-2.5 cursor-pointer"
        >
          <ChanakyaLogo size={32} />
          <span className="flex min-w-0 flex-col text-left leading-tight">
            <span className="truncate text-[14.5px] font-bold tracking-tight text-[var(--text-primary)]">
              Chanakya AI
            </span>
            <span className="text-[9.5px] font-medium text-[var(--text-muted)]">
              v1.0 · Local RAG
            </span>
          </span>
        </button>

        <button
          type="button"
          onClick={onClose}
          aria-label="Collapse sidebar"
          title="Collapse sidebar (Ctrl+B)"
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl text-[var(--text-muted)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)] transition-colors cursor-pointer"
        >
          <PanelLeftClose size={16} />
        </button>
      </div>

      {/* Search + Vibrant New Chat Pill */}
      <div className="shrink-0 space-y-2.5 px-3 pt-2 pb-2.5">
        <div className="relative">
          <Search
            size={13.5}
            className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[var(--text-muted)]"
          />
          <input
            ref={searchInputRef}
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search..."
            aria-label="Search chats"
            className="ch-cosmic-input h-9 w-full rounded-xl pl-8 pr-12 text-xs"
          />
          {searchQuery ? (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              aria-label="Clear search"
              className="absolute right-2 top-1/2 -translate-y-1/2 rounded-full p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
            >
              <X size={12} />
            </button>
          ) : (
            <span className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-1.5 py-0.5 text-[9px] font-mono text-[var(--text-faint)]">
              Ctrl+K
            </span>
          )}
        </div>

        <button
          type="button"
          onClick={startNewChat}
          aria-current={isNewChatActive ? 'page' : undefined}
          className={`flex h-10 w-full items-center justify-between rounded-xl px-3.5 text-[13px] font-semibold transition-all cursor-pointer ${
            isNewChatActive
              ? 'ch-btn-gradient'
              : 'ch-surface hover:border-[var(--border-strong)] hover:bg-[var(--bg-surface-elevated)]'
          }`}
        >
          <span className="flex items-center gap-2.5">
            <SquarePen size={15} />
            <span>New Chat</span>
          </span>
          <span
            className={`text-[10px] font-mono ${
              isNewChatActive ? 'opacity-85' : 'text-[var(--text-faint)]'
            }`}
          >
            Ctrl+N
          </span>
        </button>
      </div>

      {/* Scrollable Middle: Workspace Navigation + Conversations */}
      <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-3 pb-3">
        <nav className="space-y-1" aria-label="Primary sections">
          {navItems.map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                type="button"
                aria-current={item.active ? 'page' : undefined}
                onClick={item.onClick}
                className={`flex h-9 w-full items-center gap-2.5 rounded-xl px-3 text-[12.5px] font-medium cursor-pointer transition-all ${
                  item.active
                    ? 'app-pill-active text-[var(--text-primary)]'
                    : 'text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]'
                }`}
              >
                <Icon
                  size={15}
                  className={item.active ? 'text-[var(--accent-indigo-hover)]' : 'text-[var(--text-muted)]'}
                />
                <span className="min-w-0 flex-1 truncate text-left">{item.label}</span>
                {item.liveDot && (
                  <span
                    className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-emerald-400"
                    title="Translating in background"
                  />
                )}
                {item.badge != null && (
                  <span className="rounded-full bg-[var(--accent-indigo-soft)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--accent-indigo-hover)] tabular-nums">
                    {item.badge}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        {/* Chat History */}
        <div className="mt-5 border-t border-[var(--border-subtle)] pt-3.5">
          <div className="mb-1.5 flex items-center justify-between gap-1 px-2">
            <span className="text-[10px] font-bold uppercase tracking-wider text-[var(--text-faint)]">
              Conversations
            </span>
            <div className="flex items-center gap-0.5">
              {conversations.length > 0 &&
                (confirmClearAll ? (
                  <div className="flex items-center gap-1 rounded-lg bg-red-500/10 px-1.5 py-0.5 text-[10px]">
                    <span className="font-medium text-red-400">Clear?</span>
                    <button
                      type="button"
                      onClick={() => {
                        clearAllChats();
                        setConfirmClearAll(false);
                        setConfirmDeleteId(null);
                      }}
                      title="Confirm clear all history"
                      aria-label="Confirm clear all history"
                      className="rounded p-0.5 text-red-400 hover:bg-red-500/20 cursor-pointer"
                    >
                      <Check size={11} />
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmClearAll(false)}
                      title="Cancel"
                      aria-label="Cancel clear all history"
                      className="rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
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
                    className="rounded-md p-1 text-[var(--text-muted)] hover:bg-red-500/10 hover:text-[var(--status-danger)] transition-colors cursor-pointer"
                  >
                    <Trash2 size={12} />
                  </button>
                ))}
              <button
                type="button"
                onClick={() => setTab('history')}
                title="Open full chat history"
                aria-label="Open full chat history"
                className="rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)] transition-colors cursor-pointer"
              >
                <ArrowUpRight size={13} />
              </button>
            </div>
          </div>

          {filteredChats.length === 0 ? (
            <p className="px-2 py-2 text-[11px] text-[var(--text-faint)]">
              {searchQuery ? 'No matching conversations' : 'Your conversations will appear here'}
            </p>
          ) : (
            <div className="space-y-3">
              {groupedChats.map((group) => (
                <div key={group.label} className="space-y-0.5">
                  <div className="px-2 pt-1 text-[10px] font-medium text-[var(--text-faint)]">
                    {group.label}
                  </div>
                  {group.items.map((chat) => {
                    const active = tab === 'chat' && activeChatId === chat.id;
                    const confirming = confirmDeleteId === chat.id;
                    return (
                      <div
                        key={chat.id}
                        className={`group flex w-full items-center gap-1 rounded-xl px-2.5 py-1.5 text-[12px] transition-colors ${
                          active
                            ? 'app-pill-active font-semibold text-[var(--text-primary)]'
                            : 'text-[var(--text-secondary)] hover:bg-[var(--bg-surface-hover)] hover:text-[var(--text-primary)]'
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
                          <span
                            className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                              active ? 'bg-[var(--accent-cyan)] shadow-[0_0_8px_#38bdf8]' : 'bg-transparent'
                            }`}
                            aria-hidden="true"
                          />
                          <span className="min-w-0 flex-1 truncate">
                            {chat.title || 'Untitled chat'}
                          </span>
                        </button>

                        {generatingChats[chat.id] && !confirming && (
                          <span
                            className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-emerald-400"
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
                              className="rounded-md p-1 text-[var(--status-danger)] hover:bg-red-500/15 cursor-pointer"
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
                              className="rounded-md p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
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
                            className="shrink-0 rounded-md p-1 text-[var(--text-muted)] opacity-0 transition-all hover:bg-red-500/10 hover:text-[var(--status-danger)] focus-visible:opacity-100 group-hover:opacity-100 cursor-pointer"
                          >
                            <Trash2 size={12} />
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Footer: Offline Indicator + User Profile Card */}
      <div className="shrink-0 border-t border-[var(--border-subtle)] p-3 space-y-2">
        {user && (
          <div className="ch-cosmic-card flex items-center gap-2.5 rounded-2xl p-2">
            <button
              type="button"
              onClick={() => openSettings('profile')}
              className="flex min-w-0 flex-1 items-center gap-2.5 text-left cursor-pointer"
              title="Open profile settings"
            >
              <UserAvatar className="h-9 w-9 shrink-0 rounded-full text-xs ring-2 ring-indigo-400/35" />
              <div className="min-w-0 flex-1">
                <div className="truncate text-xs font-semibold leading-tight text-[var(--text-primary)]">
                  {displayName}
                </div>
                <div className="truncate text-[10.5px] text-[var(--text-muted)]">
                  @{user.username}
                </div>
              </div>
            </button>
            <button
              type="button"
              onClick={logout}
              title="Log out"
              aria-label="Log out"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-xl text-[var(--text-muted)] hover:bg-red-500/15 hover:text-[var(--status-danger)] transition-colors cursor-pointer"
            >
              <LogOut size={14} />
            </button>
          </div>
        )}
      </div>
    </motion.aside>
  );
}
