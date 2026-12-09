import React, { useEffect, useState } from 'react';
import {
  Bookmark,
  Brain,
  Clock,
  Plus,
  Search,
  Sparkles,
  Star,
  ThumbsDown,
  ThumbsUp,
  Trash2,
} from 'lucide-react';
import { memories as api, history as historyApi } from '../services/api.js';
import { useAppStore } from '../stores/useAppStore.js';
import { useNavStore } from '../stores/useNavStore.js';
import cosmicBrain3d from '../assets/cosmic_brain_3d.jpg';

function formatRelative(iso) {
  if (!iso) return '';
  const ts = new Date(iso).getTime();
  if (Number.isNaN(ts)) return '';
  const diffMin = Math.max(1, Math.round((Date.now() - ts) / 60_000));
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr} hour${diffHr === 1 ? '' : 's'} ago`;
  const diffDay = Math.round(diffHr / 24);
  if (diffDay < 30) return `${diffDay} day${diffDay === 1 ? '' : 's'} ago`;
  return new Date(ts).toLocaleDateString();
}

export default function MemoryPanel() {
  const selectChat = useAppStore((state) => state.selectChat);
  const fetchLearningRules = useAppStore((state) => state.fetchLearningRules);
  const setNavTab = useNavStore((state) => state.setTab);

  const openSourceChat = (conversationId) => {
    selectChat(conversationId);
    setNavTab('chat');
  };

  const [tab, setTab] = useState('learning');
  const [rows, setRows] = useState([]);
  const [learningRows, setLearningRows] = useState([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [reloadSeq, setReloadSeq] = useState(0);

  const [editing, setEditing] = useState(null);
  const [key, setKey] = useState('');
  const [value, setValue] = useState('');
  const [category, setCategory] = useState('preference');
  const [query, setQuery] = useState('');

  const fetchTab = async (activeTab) => {
    const response =
      activeTab === 'learning'
        ? await historyApi.learning()
        : await (activeTab === 'long' ? api.longTerm() : api.get());
    if (!response?.data || typeof response.data !== 'object') {
      throw new Error('Unexpected response from local server.');
    }
    return response.data;
  };

  const formatLoadError = (err) => {
    const serverMsg = err?.response?.data?.error;
    if (typeof serverMsg === 'string' && serverMsg.trim()) {
      return `Unable to load memory: ${serverMsg.trim()}`;
    }
    if (!err?.response || err.response.status >= 500) {
      return 'Unable to load memory — cannot reach the local server. Make sure the backend is running, then click Retry.';
    }
    return 'Unable to load memory.';
  };

  const load = async (activeTab = tab) => {
    const data = await fetchTab(activeTab);
    if (activeTab === 'learning') {
      setLearningRows(data.rules || []);
      fetchLearningRules?.();
      return;
    }
    setRows(data.memories || []);
  };

  useEffect(() => {
    let active = true;
    let retryTimer = null;
    setEditing(null);
    setError('');
    setBusy(true);

    const run = async () => {
      const retryDelays = [500, 1200];
      for (let attempt = 0; ; attempt += 1) {
        try {
          const data = await fetchTab(tab);
          if (!active) return;
          if (tab === 'learning') setLearningRows(data.rules || []);
          else setRows(data.memories || []);
          return;
        } catch (err) {
          if (!active) return;
          const status = err?.response?.status;
          const retryable = !status || status >= 500 || status === 429;
          if (!retryable || attempt >= retryDelays.length) {
            setError(formatLoadError(err));
            return;
          }
          await new Promise((resolve) => {
            retryTimer = setTimeout(resolve, retryDelays[attempt]);
          });
          if (!active) return;
        }
      }
    };

    run().finally(() => {
      if (active) setBusy(false);
    });
    return () => {
      active = false;
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [tab, reloadSeq]);

  const act = async (operation) => {
    setBusy(true);
    setError('');
    try {
      await operation();
      await load();
      useAppStore.getState().fetchProfileStats();
    } catch (e) {
      setError(
        e.response?.data?.error ||
          'Action could not be completed. Credentials and unsafe instructions are not accepted.',
      );
    } finally {
      setBusy(false);
    }
  };

  const save = (event) => {
    event.preventDefault();
    act(async () => {
      const response = editing
        ? await api.updateLongTerm(editing, { value, category })
        : await api.saveLongTerm({ key, value, category });
      if (!response.data.memory) throw new Error('Not saved');
      setEditing(null);
      setKey('');
      setValue('');
    });
  };

  const inputCls = 'ch-cosmic-input mt-1 w-full rounded-xl px-3 py-2 text-xs';

  const categoryCards = [
    {
      id: 'learning',
      title: 'Self-Learning',
      subtitle: 'Learn from your chats (100% local)',
      icon: Brain,
      badgeCls: 'border-violet-400/35 bg-violet-500/20 text-violet-300',
      count: learningRows.length,
    },
    {
      id: 'long',
      title: 'Long-term Memory',
      subtitle: 'Remember important information',
      icon: Clock,
      badgeCls: 'border-emerald-400/35 bg-emerald-500/20 text-emerald-300',
    },
    {
      id: 'legacy',
      title: 'Saved Entries',
      subtitle: 'Your useful saved data',
      icon: Bookmark,
      badgeCls: 'border-amber-400/35 bg-amber-500/20 text-amber-300',
    },
  ];

  return (
    <section className="h-full overflow-y-auto px-4 py-5 sm:px-6 select-none">
      <div className="mx-auto max-w-5xl space-y-5 pb-8">
        {/* Header */}
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="text-xl font-bold tracking-tight text-[var(--text-primary)]">
              Memories &amp; Self-Learning
            </h1>
            <p className="mt-0.5 text-xs text-[var(--text-muted)]">
              Your personal knowledge, preferences and learning history — stored 100% locally on this PC.
            </p>
          </div>
          <button
            type="button"
            onClick={() => setTab('long')}
            className="ch-btn-gradient inline-flex h-9 items-center gap-1.5 rounded-full px-4 text-xs font-semibold cursor-pointer"
          >
            <Plus size={14} />
            <span>Manage Memory</span>
          </button>
        </div>

        {/* Top Hero: 3 Interactive Cosmic Category Cards + 3D Neural Brain Visual */}
        <div className="grid grid-cols-1 items-center gap-4 lg:grid-cols-12">
          <div
            role="tablist"
            aria-label="Memory categories"
            className="grid grid-cols-1 gap-3 sm:grid-cols-3 lg:col-span-8"
          >
            {categoryCards.map((item) => {
              const Icon = item.icon;
              const active = tab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setTab(item.id)}
                  className={`ch-cosmic-card ch-cosmic-card-interactive flex flex-col items-start rounded-2xl p-4 text-left cursor-pointer ${
                    active
                      ? 'border-[var(--accent-indigo-hover)] ring-2 ring-indigo-500/35'
                      : ''
                  }`}
                >
                  <div className="mb-3 flex w-full items-center justify-between">
                    <span
                      className={`flex h-10 w-10 items-center justify-center rounded-xl border ${item.badgeCls}`}
                    >
                      <Icon size={18} />
                    </span>
                    {item.count != null && (
                      <span className="rounded-full bg-[var(--accent-indigo-soft)] px-2 py-0.5 text-[10.5px] font-bold text-[var(--accent-indigo-hover)] tabular-nums">
                        {item.count}
                      </span>
                    )}
                  </div>
                  <div className="text-sm font-bold text-[var(--text-primary)]">{item.title}</div>
                  <p className="mt-0.5 text-[11px] leading-snug text-[var(--text-muted)]">
                    {item.subtitle}
                  </p>
                </button>
              );
            })}
          </div>

          <div className="hidden lg:flex lg:col-span-4 items-center justify-center">
            <div className="relative flex items-center justify-center">
              <img
                src={cosmicBrain3d}
                alt="Neural AI Memory Brain"
                draggable={false}
                className="ch-artwork-blend h-44 w-44 object-contain"
              />
            </div>
          </div>
        </div>

        {error && (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-red-500/30 bg-red-500/10 px-4 py-3 text-xs text-red-400"
          >
            <span>{error}</span>
            <button
              type="button"
              disabled={busy}
              onClick={() => setReloadSeq((n) => n + 1)}
              className="app-pill rounded-full px-3 py-1 text-[11px] font-semibold cursor-pointer disabled:opacity-50"
            >
              Retry
            </button>
          </div>
        )}

        {/* Active Tab Content */}
        {tab === 'learning' ? (
          <div className="space-y-3">
            <div className="ch-cosmic-card flex flex-wrap items-center justify-between gap-3 rounded-2xl p-4">
              <div className="flex items-start gap-3">
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-indigo-400/35 bg-indigo-500/20 text-indigo-300">
                  <Sparkles size={16} />
                </span>
                <div>
                  <div className="text-xs font-bold text-[var(--text-primary)]">
                    Adaptive Self-Learning Active
                  </div>
                  <p className="mt-0.5 text-[11.5px] text-[var(--text-muted)]">
                    Every thumbs-up, thumbs-down, and correction note teaches Chanakya your
                    preferred style, depth, and formatting automatically.
                  </p>
                </div>
              </div>
              {learningRows.length > 0 && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => act(() => historyApi.clearLearning())}
                  className="app-pill rounded-full px-3 py-1.5 text-[11px] font-semibold text-red-400 hover:bg-red-500/15 cursor-pointer"
                >
                  Clear all
                </button>
              )}
            </div>

            {busy && <p className="text-xs text-[var(--text-muted)]">Loading learned rules…</p>}

            {!busy && learningRows.length === 0 ? (
              <div className="ch-cosmic-card rounded-2xl p-8 text-center">
                <Sparkles size={24} className="mx-auto mb-2 text-[var(--accent-indigo-hover)] opacity-75" />
                <div className="text-sm font-bold text-[var(--text-primary)]">
                  No learned feedback yet
                </div>
                <p className="mt-1 text-xs text-[var(--text-muted)]">
                  Click 👍 or 👎 under any AI response in chat to teach Chanakya your preferred
                  style, length, and formatting.
                </p>
              </div>
            ) : (
              <div className="ch-cosmic-card rounded-2xl p-4">
                <div className="mb-3 flex items-center justify-between">
                  <h2 className="text-xs font-bold uppercase tracking-wider text-[var(--text-muted)]">
                    Recent Learned Preferences ({learningRows.length})
                  </h2>
                </div>
                <ul className="divide-y divide-[var(--border-subtle)]">
                  {learningRows.map((rule) => (
                    <li
                      key={rule.id}
                      className="flex items-start justify-between gap-3 py-3 first:pt-1 last:pb-1"
                    >
                      <div className="flex min-w-0 items-start gap-3">
                        <span
                          className={`mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-xl ${
                            rule.rating === 'up'
                              ? 'bg-emerald-500/15 text-emerald-400'
                              : 'bg-rose-500/15 text-rose-400'
                          }`}
                        >
                          {rule.rating === 'up' ? <ThumbsUp size={13} /> : <ThumbsDown size={13} />}
                        </span>
                        <div className="min-w-0">
                          <p className="text-xs font-semibold leading-5 text-[var(--text-primary)]">
                            {rule.ruleText}
                          </p>
                          <div className="mt-1 flex flex-wrap items-center gap-2 text-[10.5px] text-[var(--text-muted)]">
                            <span className="rounded-full bg-[var(--accent-indigo-soft)] px-2 py-0.5 font-semibold uppercase tracking-wide text-[var(--accent-indigo-hover)]">
                              {rule.category}
                            </span>
                            {rule.questionSample && (
                              <span className="truncate">From: &ldquo;{rule.questionSample}&rdquo;</span>
                            )}
                          </div>
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        {rule.updatedAt && (
                          <span className="hidden sm:inline text-[10.5px] text-[var(--text-faint)]">
                            {formatRelative(rule.updatedAt)}
                          </span>
                        )}
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => act(() => historyApi.deleteLearning(rule.id))}
                          aria-label="Delete learned rule"
                          title="Remove this learned rule"
                          className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-red-500/15 hover:text-red-400 transition-colors cursor-pointer"
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        ) : (
          <div className="space-y-4">
            {tab === 'long' ? (
              <form onSubmit={save} className="ch-cosmic-card rounded-2xl p-5 space-y-3 text-xs">
                <div className="text-xs font-bold text-[var(--text-primary)]">
                  {editing ? 'Edit Long-term Memory' : 'Add New Long-term Memory'}
                </div>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <label className="block font-medium text-[var(--text-secondary)]">
                    Fact name
                    <input
                      className={inputCls}
                      value={key}
                      disabled={!!editing || busy}
                      onChange={(e) => setKey(e.target.value)}
                      placeholder="preferred_coding_model"
                      maxLength={100}
                      required
                      pattern="[a-z][a-z0-9_.-]*"
                    />
                  </label>
                  <label className="block font-medium text-[var(--text-secondary)]">
                    Category
                    <select
                      className={`${inputCls} cursor-pointer`}
                      value={category}
                      onChange={(e) => setCategory(e.target.value)}
                      disabled={busy}
                    >
                      {['preference', 'fact', 'project', 'workflow'].map((c) => (
                        <option key={c}>{c}</option>
                      ))}
                    </select>
                  </label>
                </div>
                <label className="block font-medium text-[var(--text-secondary)]">
                  Value
                  <textarea
                    rows={2}
                    className={inputCls}
                    value={value}
                    onChange={(e) => setValue(e.target.value)}
                    placeholder="e.g. Prefer Qwen models for coding tasks"
                    maxLength={2000}
                    required
                    disabled={busy}
                  />
                </label>
                <div className="flex items-center gap-2 pt-1">
                  <button
                    className="ch-btn-gradient rounded-full px-5 py-2 text-xs font-bold cursor-pointer disabled:opacity-50"
                    disabled={busy}
                    type="submit"
                  >
                    {editing ? 'Save changes' : 'Save memory'}
                  </button>
                  {editing && (
                    <button
                      type="button"
                      className="app-pill rounded-full px-4 py-2 text-xs font-semibold cursor-pointer"
                      onClick={() => {
                        setEditing(null);
                        setKey('');
                        setValue('');
                      }}
                    >
                      Cancel edit
                    </button>
                  )}
                </div>
              </form>
            ) : (
              <p className="text-xs text-[var(--text-muted)]">
                These older entries remain available for review. Save a fact explicitly in the
                Long-term Memory tab to actively guide responses.
              </p>
            )}

            <div className="relative">
              <Search
                size={14}
                className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-[var(--text-muted)]"
              />
              <input
                className="ch-cosmic-input h-9 w-full rounded-full pl-9 pr-4 text-xs"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search memories..."
                aria-label="Search memories"
              />
            </div>

            {busy && <p role="status" className="text-xs text-[var(--text-muted)]">Loading...</p>}

            <div className="ch-cosmic-card rounded-2xl p-4">
              <div className="mb-2 flex items-center justify-between">
                <h2 className="text-xs font-bold uppercase tracking-wider text-[var(--text-muted)]">
                  Recent Memories
                </h2>
                <span className="text-[11px] text-[var(--text-faint)]">
                  {rows.length} {rows.length === 1 ? 'entry' : 'entries'}
                </span>
              </div>

              {!busy && !rows.length ? (
                <p className="py-6 text-center text-xs text-[var(--text-muted)]">
                  No saved memories yet.
                </p>
              ) : (
                <ul className="divide-y divide-[var(--border-subtle)]">
                  {rows
                    .filter((r) =>
                      `${r.key || ''} ${r.value || r.content}`
                        .toLowerCase()
                        .includes(query.toLowerCase()),
                    )
                    .map((r) => (
                      <li key={r.id} className="py-3 first:pt-1 last:pb-1 text-xs">
                        <div className="flex items-start justify-between gap-3">
                          <div className="flex min-w-0 items-start gap-2.5">
                            <Star
                              size={14}
                              className="mt-0.5 shrink-0 text-violet-400"
                              fill="currentColor"
                            />
                            <div className="min-w-0">
                              <div className="flex flex-wrap items-center gap-2">
                                <strong className="text-[var(--text-primary)]">
                                  {r.key || r.type}
                                </strong>
                                {r.category && (
                                  <span className="rounded-full bg-[var(--accent-indigo-soft)] px-2 py-0.5 text-[10px] font-semibold text-[var(--accent-indigo-hover)]">
                                    {r.category}
                                  </span>
                                )}
                                {r.status === 'uncertain' && (
                                  <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] text-amber-400">
                                    Uncertain
                                  </span>
                                )}
                              </div>
                              <p className="mt-1 whitespace-pre-wrap break-words text-[var(--text-secondary)]">
                                {r.value || r.content}
                              </p>
                              {tab === 'long' && (
                                <p className="mt-1 text-[10.5px] text-[var(--text-muted)]">
                                  {r.userCorrection ? 'Set by you' : 'Learned from chat'}
                                  {r.updatedAt ? ` · ${formatRelative(r.updatedAt)}` : ''}
                                  {r.sourceConversationId && (
                                    <>
                                      {' · '}
                                      <button
                                        type="button"
                                        className="underline decoration-dotted hover:text-[var(--text-primary)] cursor-pointer"
                                        onClick={() => openSourceChat(r.sourceConversationId)}
                                      >
                                        Open source chat
                                      </button>
                                    </>
                                  )}
                                </p>
                              )}
                            </div>
                          </div>

                          <div className="flex shrink-0 items-center gap-2 text-[11px]">
                            {tab === 'long' && (
                              <button
                                type="button"
                                disabled={busy}
                                className="font-semibold text-[var(--accent-indigo-hover)] hover:underline cursor-pointer"
                                onClick={() => {
                                  setEditing(r.id);
                                  setKey(r.key);
                                  setValue(r.value);
                                  setCategory(r.category);
                                }}
                              >
                                Edit
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={busy}
                              className="font-semibold text-red-400 hover:underline cursor-pointer"
                              onClick={() =>
                                act(() =>
                                  tab === 'long' ? api.deleteLongTerm(r.id) : api.delete(r.id),
                                )
                              }
                            >
                              Delete
                            </button>
                          </div>
                        </div>

                        {tab === 'long' && r.alternatives?.length > 0 && (
                          <div className="mt-2 ml-6 rounded-xl border border-amber-500/25 bg-amber-500/10 p-2.5 text-xs">
                            <p className="text-amber-300">
                              {r.status === 'uncertain'
                                ? 'You have also said something different. Which is right?'
                                : 'You have also said this. Your saved answer is kept unless you switch.'}
                            </p>
                            <ul className="mt-1.5 space-y-1">
                              {r.alternatives.map((alt) => (
                                <li key={alt.id} className="flex flex-wrap items-center gap-2">
                                  <span>{alt.value}</span>
                                  <button
                                    type="button"
                                    disabled={busy}
                                    className="app-pill rounded-lg px-2 py-0.5 text-[11px] cursor-pointer"
                                    onClick={() => act(() => api.resolveLongTerm(r.id, alt.id))}
                                  >
                                    Use this
                                  </button>
                                </li>
                              ))}
                            </ul>
                            <button
                              type="button"
                              disabled={busy}
                              className="app-pill mt-1.5 rounded-lg px-2 py-0.5 text-[11px] cursor-pointer"
                              onClick={() => act(() => api.resolveLongTerm(r.id, null))}
                            >
                              Keep &ldquo;{r.value}&rdquo;
                            </button>
                          </div>
                        )}
                      </li>
                    ))}
                </ul>
              )}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
