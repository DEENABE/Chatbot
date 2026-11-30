import React, { useMemo, useState } from 'react';
import {
  BookmarkPlus,
  Check,
  Copy,
  Search,
  Send,
  Trash2,
} from 'lucide-react';
import { usePromptGeneratorStore } from '../stores/usePromptGeneratorStore.js';
import { useAppStore } from '../stores/useAppStore.js';
import { useNavStore } from '../stores/useNavStore.js';
import { PLATFORMS, getPlatform } from './promptEngine.js';

async function copyText(text) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const el = document.createElement('textarea');
  el.value = text;
  el.style.position = 'fixed';
  el.style.opacity = '0';
  document.body.appendChild(el);
  el.select();
  document.execCommand('copy');
  el.remove();
}

function formatDate(iso) {
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso || '';
  }
}

export default function HistoryView() {
  const history = usePromptGeneratorStore((s) => s.history);
  const categories = usePromptGeneratorStore((s) => s.categories);
  const loadItemIntoGenerator = usePromptGeneratorStore((s) => s.loadItemIntoGenerator);
  const deleteHistoryItem = usePromptGeneratorStore((s) => s.deleteHistoryItem);
  const clearHistory = usePromptGeneratorStore((s) => s.clearHistory);
  const saveTemplate = usePromptGeneratorStore((s) => s.saveTemplate);
  const setSection = usePromptGeneratorStore((s) => s.setSection);

  const setInputText = useAppStore((s) => s.setInputText);
  const setTab = useNavStore((s) => s.setTab);

  const [query, setQuery] = useState('');
  const [filterPlatform, setFilterPlatform] = useState('all');
  const [filterCategory, setFilterCategory] = useState('all');
  const [copiedId, setCopiedId] = useState(null);
  const [expandedId, setExpandedId] = useState(null);
  const [confirmClear, setConfirmClear] = useState(false);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return history.filter((item) => {
      if (filterPlatform !== 'all' && item.platform !== filterPlatform) return false;
      if (filterCategory !== 'all' && item.category !== filterCategory) return false;
      if (!q) return true;
      return [item.generatedPrompt, item.category, item.role, item.task, item.context]
        .join(' ')
        .toLowerCase()
        .includes(q);
    });
  }, [history, query, filterPlatform, filterCategory]);

  const handleCopy = async (item) => {
    try {
      await copyText(item.generatedPrompt);
      setCopiedId(item.id);
      setTimeout(() => setCopiedId(null), 1600);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleSendToChat = (item) => {
    setInputText(item.generatedPrompt);
    setTab('chat');
  };

  const handleSaveAsTemplate = async (item) => {
    const name =
      item.task?.trim().slice(0, 52) ||
      (item.role ? `${item.role} Prompt` : `${getPlatform(item.platform).name} Template`);
    await saveTemplate({
      name,
      description: 'Saved from prompt history',
      platform: item.platform,
      category: item.category || 'Writing',
      role: item.role,
      task: item.task,
      context: item.context,
      constraints: item.constraints,
      example: item.example,
      outputFormat: item.outputFormat,
      tone: item.tone || 'Professional',
    });
  };

  return (
    <div className="mx-auto w-full max-w-5xl space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-[22px] font-bold tracking-tight text-[var(--pg-ink)]">History</h1>
          <p className="mt-0.5 text-[13px] text-[var(--pg-muted)]">
            Review, search, reuse, or send previously saved prompts to chat.
          </p>
        </div>

        {history.length > 0 &&
          (confirmClear ? (
            <div className="flex items-center gap-2">
              <span className="text-[12px] font-medium text-red-500">Clear all history?</span>
              <button
                type="button"
                onClick={() => {
                  clearHistory();
                  setConfirmClear(false);
                }}
                className="h-8 rounded-lg bg-red-600 px-3 text-[12px] font-medium text-white cursor-pointer"
              >
                Confirm
              </button>
              <button
                type="button"
                onClick={() => setConfirmClear(false)}
                className="pg-btn-secondary h-8 px-3 text-[12px] cursor-pointer"
              >
                Cancel
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setConfirmClear(true)}
              className="pg-btn-secondary inline-flex h-9 items-center gap-1.5 px-3 text-[12.5px] font-medium hover:text-red-500 cursor-pointer"
            >
              <Trash2 size={13} />
              <span>Clear history</span>
            </button>
          ))}
      </div>

      {/* Filters */}
      <div className="pg-card flex flex-wrap items-center gap-2.5 p-3.5">
        <div className="relative min-w-[200px] flex-1">
          <Search
            size={14}
            className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[var(--pg-muted)]"
          />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search saved prompts..."
            className="pg-input h-9 w-full pl-8 pr-3 text-[13px]"
          />
        </div>
        <select
          value={filterPlatform}
          onChange={(e) => setFilterPlatform(e.target.value)}
          aria-label="Filter history by platform"
          className="pg-input h-9 px-3 text-[12.5px] cursor-pointer"
        >
          <option value="all">All platforms</option>
          {PLATFORMS.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
        <select
          value={filterCategory}
          onChange={(e) => setFilterCategory(e.target.value)}
          aria-label="Filter history by category"
          className="pg-input h-9 px-3 text-[12.5px] cursor-pointer"
        >
          <option value="all">All categories</option>
          {categories.map((cat) => (
            <option key={cat.id} value={cat.name}>
              {cat.name}
            </option>
          ))}
        </select>
      </div>

      {/* History List */}
      {filtered.length === 0 ? (
        <div className="pg-card p-8 text-center">
          <p className="text-[13px] text-[var(--pg-muted)]">
            {history.length === 0
              ? 'No prompts in history yet. Build a prompt in the Generator and click "Save to history".'
              : 'No history items match your search.'}
          </p>
          {history.length === 0 && (
            <button
              type="button"
              onClick={() => setSection('generator')}
              className="pg-btn-primary mt-3 inline-flex h-9 items-center px-4 text-[12.5px] font-medium cursor-pointer"
            >
              Open generator
            </button>
          )}
        </div>
      ) : (
        <div className="space-y-3">
          {filtered.map((item) => {
            const pMeta = getPlatform(item.platform);
            const expanded = expandedId === item.id;
            return (
              <article key={item.id} className="pg-card p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--pg-pill-border)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--pg-ink)]">
                      <span
                        className="h-1.5 w-1.5 rounded-full"
                        style={{ backgroundColor: pMeta.dotColor }}
                      />
                      {pMeta.name}
                    </span>
                    {item.category && (
                      <span className="rounded-md bg-[var(--pg-preview-bg)] px-2 py-0.5 text-[11px] font-medium text-[var(--pg-ink-2)]">
                        {item.category}
                      </span>
                    )}
                    <span className="text-[11px] tabular-nums text-[var(--pg-muted)]">
                      {(item.charCount || item.generatedPrompt.length).toLocaleString()} chars
                    </span>
                  </div>
                  <span className="text-[11px] text-[var(--pg-muted)]">
                    {formatDate(item.createdAt)}
                  </span>
                </div>

                <pre
                  onClick={() => setExpandedId(expanded ? null : item.id)}
                  title="Click to expand or collapse"
                  className={`pg-preview mt-2.5 cursor-pointer overflow-x-auto p-3 font-mono text-[12px] leading-relaxed whitespace-pre-wrap break-words select-text ${
                    expanded ? 'max-h-[420px] overflow-y-auto' : 'line-clamp-4'
                  }`}
                >
                  {item.generatedPrompt}
                </pre>

                <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => loadItemIntoGenerator(item)}
                      className="pg-btn-primary h-8 px-3 text-[12px] font-medium cursor-pointer"
                    >
                      Load in generator
                    </button>
                    <button
                      type="button"
                      onClick={() => handleCopy(item)}
                      className="pg-btn-secondary inline-flex h-8 items-center gap-1 px-2.5 text-[12px] cursor-pointer"
                    >
                      {copiedId === item.id ? <Check size={12} /> : <Copy size={12} />}
                      <span>{copiedId === item.id ? 'Copied' : 'Copy'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleSendToChat(item)}
                      className="pg-btn-secondary inline-flex h-8 items-center gap-1 px-2.5 text-[12px] cursor-pointer"
                    >
                      <Send size={12} />
                      <span>Send to Chat</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleSaveAsTemplate(item)}
                      className="pg-btn-secondary inline-flex h-8 items-center gap-1 px-2.5 text-[12px] cursor-pointer"
                    >
                      <BookmarkPlus size={12} />
                      <span>Save as template</span>
                    </button>
                  </div>

                  <button
                    type="button"
                    onClick={() => deleteHistoryItem(item.id)}
                    title="Delete entry"
                    aria-label="Delete history entry"
                    className="pg-btn-secondary flex h-8 w-8 items-center justify-center hover:text-red-500 cursor-pointer"
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
