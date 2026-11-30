import React, { useEffect, useState } from 'react';
import { Sparkles, ThumbsDown, ThumbsUp, Trash2 } from 'lucide-react';
import { memories as api, history as historyApi } from '../services/api.js';
import { useAppStore } from '../stores/useAppStore.js';
import { useNavStore } from '../stores/useNavStore.js';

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

  const [editing, setEditing] = useState(null);
  const [key, setKey] = useState('');
  const [value, setValue] = useState('');
  const [category, setCategory] = useState('preference');
  const [query, setQuery] = useState('');

  const load = async (activeTab = tab) => {
    if (activeTab === 'learning') {
      const { data } = await historyApi.learning();
      setLearningRows(data.rules || []);
      fetchLearningRules?.();
      return;
    }
    const { data } = await (activeTab === 'long' ? api.longTerm() : api.get());
    setRows(data.memories || []);
  };

  useEffect(() => {
    let active = true;
    setEditing(null);
    setError('');
    setBusy(true);
    const req =
      tab === 'learning'
        ? historyApi.learning().then((r) => {
            if (active) setLearningRows(r.data.rules || []);
          })
        : (tab === 'long' ? api.longTerm() : api.get()).then((r) => {
            if (active) setRows(r.data.memories || []);
          });

    req
      .catch(() => {
        if (active) setError('Unable to load memory.');
      })
      .finally(() => {
        if (active) setBusy(false);
      });
    return () => {
      active = false;
    };
  }, [tab]);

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

  const inputCls =
    'mt-1 w-full rounded-xl border border-[var(--app-border)] bg-[var(--app-surface-solid)] px-3 py-2 text-xs text-[var(--app-ink)] placeholder:text-[var(--app-faint)] focus:border-[var(--app-accent)]';

  const tabs = [
    { id: 'learning', label: `Self-Learning (${learningRows.length})` },
    { id: 'long', label: 'Long-term memory' },
    { id: 'legacy', label: 'Saved entries' },
  ];

  return (
    <section className="h-full overflow-y-auto p-5">
      <div className="mx-auto max-w-3xl space-y-4">
        <div>
          <h2 className="text-base font-bold">Memory &amp; Self-Learning</h2>
          <p className="mt-0.5 text-xs text-[var(--app-muted)]">
            Live feedback (👍 / 👎) and saved facts stay 100% on this computer and guide future AI
            answers automatically.
          </p>
        </div>

        <div className="flex flex-wrap gap-1.5" role="tablist">
          {tabs.map((item) => {
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setTab(item.id)}
                className={`rounded-full px-3.5 py-1.5 text-xs font-semibold transition-all cursor-pointer ${
                  active ? 'app-pill-active text-[var(--app-accent)]' : 'app-pill'
                }`}
              >
                {item.label}
              </button>
            );
          })}
        </div>

        {error && (
          <p role="alert" className="text-xs text-red-500">
            {error}
          </p>
        )}

        {tab === 'learning' ? (
          <div className="space-y-3">
            <div className="glass-card flex flex-wrap items-center justify-between gap-2 rounded-2xl p-3.5">
              <div className="flex items-start gap-2.5">
                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[#4f6ef7]/12 text-[#4f6ef7]">
                  <Sparkles size={15} />
                </span>
                <div>
                  <div className="text-xs font-semibold">Adaptive Self-Learning Active</div>
                  <p className="text-[11px] text-[var(--app-muted)]">
                    Every thumbs-up, thumbs-down, and correction note teaches Chanakya how to give
                    you better answers next time.
                  </p>
                </div>
              </div>
              {learningRows.length > 0 && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => act(() => historyApi.clearLearning())}
                  className="app-pill rounded-full px-3 py-1 text-[11px] font-medium text-red-500 hover:bg-red-500/10 cursor-pointer"
                >
                  Clear all
                </button>
              )}
            </div>

            {busy && <p className="text-xs text-[var(--app-muted)]">Loading learned rules…</p>}

            {!busy && learningRows.length === 0 ? (
              <div className="glass-card rounded-2xl p-8 text-center">
                <Sparkles size={22} className="mx-auto mb-2 text-[var(--app-accent)] opacity-70" />
                <div className="text-xs font-semibold">No learned feedback yet</div>
                <p className="mt-1 text-[11px] text-[var(--app-muted)]">
                  Click 👍 or 👎 under any AI response in chat to teach Chanakya your preferred
                  style, length, and formatting.
                </p>
              </div>
            ) : (
              <ul className="space-y-2">
                {learningRows.map((rule) => (
                  <li
                    key={rule.id}
                    className="glass-card flex items-start justify-between gap-3 rounded-2xl p-3.5"
                  >
                    <div className="flex items-start gap-2.5 min-w-0">
                      <span
                        className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-lg ${
                          rule.rating === 'up'
                            ? 'bg-emerald-500/15 text-emerald-500'
                            : 'bg-rose-500/15 text-rose-500'
                        }`}
                      >
                        {rule.rating === 'up' ? <ThumbsUp size={12} /> : <ThumbsDown size={12} />}
                      </span>
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="rounded-full bg-[var(--app-surface-soft)] px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-[var(--app-muted)]">
                            {rule.category}
                          </span>
                          {rule.updatedAt && (
                            <span className="text-[10px] text-[var(--app-faint)]">
                              {new Date(rule.updatedAt).toLocaleString()}
                            </span>
                          )}
                        </div>
                        <p className="mt-1 text-xs leading-5 font-medium">{rule.ruleText}</p>
                        {rule.questionSample && (
                          <p className="mt-1 truncate text-[10.5px] text-[var(--app-muted)]">
                            From: “{rule.questionSample}”
                          </p>
                        )}
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => act(() => historyApi.deleteLearning(rule.id))}
                      aria-label="Delete learned rule"
                      title="Remove this learned rule"
                      className="rounded-lg p-1.5 text-[var(--app-muted)] hover:bg-red-500/10 hover:text-red-500 transition-colors cursor-pointer"
                    >
                      <Trash2 size={13} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : (
          <>
            {tab === 'long' ? (
              <form onSubmit={save} className="glass-card rounded-2xl p-4 space-y-3 text-xs">
                <label className="block font-medium">
                  Fact name
                  <input
                    className={inputCls}
                    value={key}
                    disabled={!!editing || busy}
                    onChange={(e) => setKey(e.target.value)}
                    placeholder="preferred_language"
                    maxLength={100}
                    required
                    pattern="[a-z][a-z0-9_.-]*"
                  />
                </label>
                <label className="block font-medium">
                  Value
                  <textarea
                    className={inputCls}
                    value={value}
                    onChange={(e) => setValue(e.target.value)}
                    placeholder="Tamil"
                    maxLength={2000}
                    required
                    disabled={busy}
                  />
                </label>
                <label className="block font-medium">
                  Category
                  <select
                    className={inputCls}
                    value={category}
                    onChange={(e) => setCategory(e.target.value)}
                    disabled={busy}
                  >
                    {['preference', 'fact', 'project', 'workflow'].map((c) => (
                      <option key={c}>{c}</option>
                    ))}
                  </select>
                </label>
                <div className="flex items-center gap-2">
                  <button
                    className="rounded-xl bg-[#4f6ef7] px-4 py-2 text-xs font-semibold keep-white shadow-sm hover:brightness-110 cursor-pointer disabled:opacity-50"
                    disabled={busy}
                    type="submit"
                  >
                    {editing ? 'Save changes' : 'Save memory'}
                  </button>
                  {editing && (
                    <button
                      type="button"
                      className="app-pill rounded-xl px-3 py-2 text-xs cursor-pointer"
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
              <p className="text-xs text-[var(--app-muted)]">
                These older entries remain available for review. Save a fact explicitly in the
                Long-term memory tab to use it.
              </p>
            )}

            <input
              className={inputCls}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search memories..."
              aria-label="Search memories"
            />

            {busy && <p role="status" className="text-xs text-[var(--app-muted)]">Loading...</p>}

            <ul className="space-y-2.5">
              {rows
                .filter((r) =>
                  `${r.key || ''} ${r.value || r.content}`
                    .toLowerCase()
                    .includes(query.toLowerCase()),
                )
                .map((r) => (
                  <li key={r.id} className="glass-card rounded-2xl p-3.5 text-xs">
                    <div className="flex items-center gap-2">
                      <strong>{r.key || r.type}</strong>
                      {r.status === 'uncertain' && (
                        <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-600 dark:text-amber-300">
                          Uncertain
                        </span>
                      )}
                    </div>
                    <p className="mt-1 whitespace-pre-wrap break-words text-[var(--app-ink-2)]">
                      {r.value || r.content}
                    </p>
                    {tab === 'long' && (
                      <p className="mt-1 text-[11px] text-[var(--app-muted)]">
                        {r.userCorrection ? 'Set by you' : 'Learned from a chat'}
                        {r.updatedAt ? ` · ${new Date(r.updatedAt).toLocaleDateString()}` : ''}
                        {r.sourceConversationId && (
                          <>
                            {' · '}
                            <button
                              type="button"
                              className="underline decoration-dotted hover:text-[var(--app-ink)] cursor-pointer"
                              onClick={() => openSourceChat(r.sourceConversationId)}
                            >
                              Open source chat
                            </button>
                          </>
                        )}
                      </p>
                    )}
                    {tab === 'long' && r.alternatives?.length > 0 && (
                      <div className="mt-2 rounded-xl border border-amber-500/20 bg-amber-500/5 p-2.5 text-xs">
                        <p className="text-amber-700 dark:text-amber-200">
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
                          Keep “{r.value}”
                        </button>
                      </div>
                    )}
                    <div className="mt-2 flex items-center gap-3 text-[11px]">
                      {tab === 'long' && (
                        <button
                          type="button"
                          disabled={busy}
                          className="font-medium text-[var(--app-accent)] hover:underline cursor-pointer"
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
                        className="font-medium text-red-500 hover:underline cursor-pointer"
                        onClick={() =>
                          act(() => (tab === 'long' ? api.deleteLongTerm(r.id) : api.delete(r.id)))
                        }
                      >
                        Delete
                      </button>
                    </div>
                  </li>
                ))}
            </ul>
            {!busy && !rows.length && (
              <p className="text-xs text-[var(--app-muted)]">No saved memories.</p>
            )}
          </>
        )}
      </div>
    </section>
  );
}
