import React, { useMemo, useState } from 'react';
import {
  ArrowRight,
  Check,
  Code2,
  Copy,
  FileText,
  Pencil,
  Plus,
  Search,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { usePromptGeneratorStore } from '../stores/usePromptGeneratorStore.js';
import {
  OUTPUT_FORMAT_PRESETS,
  PLATFORMS,
  ROLE_PRESETS,
  TONE_PRESETS,
  buildPrompt,
  getPlatform,
} from './promptEngine.js';

const EMPTY_DRAFT = {
  name: '',
  description: '',
  platform: 'chatgpt',
  category: 'Writing',
  role: '',
  task: '',
  context: '',
  constraints: '',
  example: '',
  outputFormat: '',
  tone: 'Professional',
};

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

export default function TemplatesView() {
  const templates = usePromptGeneratorStore((s) => s.templates);
  const categories = usePromptGeneratorStore((s) => s.categories);
  const loadItemIntoGenerator = usePromptGeneratorStore((s) => s.loadItemIntoGenerator);
  const saveTemplate = usePromptGeneratorStore((s) => s.saveTemplate);
  const updateTemplate = usePromptGeneratorStore((s) => s.updateTemplate);
  const deleteTemplate = usePromptGeneratorStore((s) => s.deleteTemplate);
  const saving = usePromptGeneratorStore((s) => s.saving);

  const [query, setQuery] = useState('');
  const [filterPlatform, setFilterPlatform] = useState('all');
  const [filterCategory, setFilterCategory] = useState('all');
  const [copiedId, setCopiedId] = useState(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState(null);

  const [editingId, setEditingId] = useState(null); // null = closed, 'new' = creating, <id> = editing
  const [draft, setDraft] = useState(EMPTY_DRAFT);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return templates.filter((tpl) => {
      if (filterPlatform !== 'all' && tpl.platform !== filterPlatform) return false;
      if (filterCategory !== 'all' && tpl.category !== filterCategory) return false;
      if (!q) return true;
      return [tpl.name, tpl.description, tpl.category, tpl.role, tpl.task, tpl.context]
        .join(' ')
        .toLowerCase()
        .includes(q);
    });
  }, [templates, query, filterPlatform, filterCategory]);

  const openCreate = () => {
    setDraft({
      ...EMPTY_DRAFT,
      category: categories[0]?.name || 'Writing',
    });
    setEditingId('new');
  };

  const openEdit = (tpl) => {
    setDraft({
      name: tpl.name || '',
      description: tpl.description || '',
      platform: tpl.platform || 'chatgpt',
      category: tpl.category || 'Writing',
      role: tpl.role || '',
      task: tpl.task || '',
      context: tpl.context || '',
      constraints: tpl.constraints || '',
      example: tpl.example || '',
      outputFormat: tpl.outputFormat || '',
      tone: tpl.tone || 'Professional',
    });
    setEditingId(tpl.id);
  };

  const handleSubmit = async (event) => {
    event.preventDefault();
    if (!draft.name.trim()) return;
    if (editingId === 'new') {
      const created = await saveTemplate(draft);
      if (created) setEditingId(null);
    } else if (editingId) {
      const updated = await updateTemplate(editingId, draft);
      if (updated) setEditingId(null);
    }
  };

  const handleCopyTemplate = async (tpl) => {
    const prompt = buildPrompt(tpl.platform, tpl);
    try {
      await copyText(prompt);
      setCopiedId(tpl.id);
      setTimeout(() => setCopiedId(null), 1600);
    } catch {
      // ignore clipboard restrictions
    }
  };

  return (
    <div className="mx-auto w-full max-w-5xl space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-[22px] font-bold tracking-tight text-[var(--pg-ink)]">Templates</h1>
          <p className="mt-0.5 text-[13px] text-[var(--pg-muted)]">
            Reusable prompt blueprints. Load any template into the generator or create your own.
          </p>
        </div>
        <button
          type="button"
          onClick={openCreate}
          className="pg-btn-primary inline-flex h-9 items-center gap-1.5 px-3.5 text-[12.5px] font-medium cursor-pointer"
        >
          <Plus size={14} />
          <span>New template</span>
        </button>
      </div>

      {/* Create / Edit Template Form */}
      {editingId && (
        <form onSubmit={handleSubmit} className="pg-card p-5 space-y-3.5">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-[14px] font-semibold text-[var(--pg-ink)]">
              {editingId === 'new' ? 'Create template' : 'Edit template'}
            </h2>
            <button
              type="button"
              onClick={() => setEditingId(null)}
              className="rounded p-1 text-[var(--pg-muted)] hover:text-[var(--pg-ink)] cursor-pointer"
              aria-label="Close form"
            >
              <X size={15} />
            </button>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-[12px] font-medium text-[var(--pg-ink-2)]">
                Name *
              </label>
              <input
                type="text"
                required
                value={draft.name}
                onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))}
                placeholder="e.g. Incident Postmortem Brief"
                className="pg-input h-9 w-full px-3 text-[13px]"
              />
            </div>

            <div>
              <label className="mb-1 block text-[12px] font-medium text-[var(--pg-ink-2)]">
                Description
              </label>
              <input
                type="text"
                value={draft.description}
                onChange={(e) => setDraft((d) => ({ ...d, description: e.target.value }))}
                placeholder="Short summary of when to use this template"
                className="pg-input h-9 w-full px-3 text-[13px]"
              />
            </div>

            <div>
              <label className="mb-1 block text-[12px] font-medium text-[var(--pg-ink-2)]">
                Platform
              </label>
              <select
                value={draft.platform}
                onChange={(e) => setDraft((d) => ({ ...d, platform: e.target.value }))}
                className="pg-input h-9 w-full px-3 text-[13px]"
              >
                {PLATFORMS.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="mb-1 block text-[12px] font-medium text-[var(--pg-ink-2)]">
                Category
              </label>
              <input
                type="text"
                list="pg-tpl-categories"
                value={draft.category}
                onChange={(e) => setDraft((d) => ({ ...d, category: e.target.value }))}
                className="pg-input h-9 w-full px-3 text-[13px]"
              />
              <datalist id="pg-tpl-categories">
                {categories.map((c) => (
                  <option key={c.id} value={c.name} />
                ))}
              </datalist>
            </div>

            <div>
              <label className="mb-1 block text-[12px] font-medium text-[var(--pg-ink-2)]">
                Role / persona
              </label>
              <input
                type="text"
                list="pg-tpl-roles"
                value={draft.role}
                onChange={(e) => setDraft((d) => ({ ...d, role: e.target.value }))}
                placeholder="e.g. Training Instructor"
                className="pg-input h-9 w-full px-3 text-[13px]"
              />
              <datalist id="pg-tpl-roles">
                {ROLE_PRESETS.map((r) => (
                  <option key={r} value={r} />
                ))}
              </datalist>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="mb-1 block text-[12px] font-medium text-[var(--pg-ink-2)]">
                  Output format
                </label>
                <input
                  type="text"
                  list="pg-tpl-formats"
                  value={draft.outputFormat}
                  onChange={(e) => setDraft((d) => ({ ...d, outputFormat: e.target.value }))}
                  placeholder="Optional"
                  className="pg-input h-9 w-full px-2.5 text-[13px]"
                />
                <datalist id="pg-tpl-formats">
                  {OUTPUT_FORMAT_PRESETS.map((f) => (
                    <option key={f} value={f} />
                  ))}
                </datalist>
              </div>
              <div>
                <label className="mb-1 block text-[12px] font-medium text-[var(--pg-ink-2)]">
                  Tone
                </label>
                <select
                  value={draft.tone}
                  onChange={(e) => setDraft((d) => ({ ...d, tone: e.target.value }))}
                  className="pg-input h-9 w-full px-2.5 text-[13px]"
                >
                  {TONE_PRESETS.map((t) => (
                    <option key={t} value={t}>
                      {t}
                    </option>
                  ))}
                  <option value="None">None</option>
                </select>
              </div>
            </div>
          </div>

          <div>
            <label className="mb-1 block text-[12px] font-medium text-[var(--pg-ink-2)]">
              Task
            </label>
            <textarea
              rows={2}
              value={draft.task}
              onChange={(e) => setDraft((d) => ({ ...d, task: e.target.value }))}
              placeholder="What should the model do?"
              className="pg-input w-full px-3 py-2 text-[13px]"
            />
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-[12px] font-medium text-[var(--pg-ink-2)]">
                Context
              </label>
              <textarea
                rows={2}
                value={draft.context}
                onChange={(e) => setDraft((d) => ({ ...d, context: e.target.value }))}
                className="pg-input w-full px-3 py-2 text-[13px]"
              />
            </div>
            <div>
              <label className="mb-1 block text-[12px] font-medium text-[var(--pg-ink-2)]">
                Constraints (one per line)
              </label>
              <textarea
                rows={2}
                value={draft.constraints}
                onChange={(e) => setDraft((d) => ({ ...d, constraints: e.target.value }))}
                className="pg-input w-full px-3 py-2 text-[13px]"
              />
            </div>
          </div>

          <div>
            <label className="mb-1 block text-[12px] font-medium text-[var(--pg-ink-2)]">
              Example (optional)
            </label>
            <textarea
              rows={2}
              value={draft.example}
              onChange={(e) => setDraft((d) => ({ ...d, example: e.target.value }))}
              className="pg-input w-full px-3 py-2 text-[13px]"
            />
          </div>

          <div className="flex items-center gap-2 pt-1">
            <button
              type="submit"
              disabled={saving || !draft.name.trim()}
              className="pg-btn-primary h-9 px-4 text-[12.5px] font-medium cursor-pointer"
            >
              {editingId === 'new' ? 'Create template' : 'Save changes'}
            </button>
            <button
              type="button"
              onClick={() => setEditingId(null)}
              className="pg-btn-secondary h-9 px-3.5 text-[12.5px] font-medium cursor-pointer"
            >
              Cancel
            </button>
          </div>
        </form>
      )}

      {/* Search & Filters */}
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
            placeholder="Search templates..."
            className="pg-input h-9 w-full pl-8 pr-3 text-[13px]"
          />
        </div>
        <select
          value={filterPlatform}
          onChange={(e) => setFilterPlatform(e.target.value)}
          aria-label="Filter by platform"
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
          aria-label="Filter by category"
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

      {/* Templates Split Layout: Categories Rail + Glowing Template Cards */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
        <aside className="pg-card hidden lg:flex lg:col-span-3 flex-col justify-between p-3.5">
          <div>
            <div className="mb-2 px-2 text-[11px] font-bold uppercase tracking-wider text-[var(--pg-muted)]">
              Categories
            </div>
            <div className="space-y-1">
              <button
                type="button"
                onClick={() => setFilterCategory('all')}
                className={`flex w-full items-center justify-between rounded-xl px-3 py-2 text-left text-xs font-semibold transition-all cursor-pointer ${
                  filterCategory === 'all'
                    ? 'pg-btn-primary'
                    : 'text-[var(--pg-ink-2)] hover:bg-[var(--pg-pill-hover)]'
                }`}
              >
                <span>All Categories</span>
                <span className="text-[10.5px] opacity-80 tabular-nums">{templates.length}</span>
              </button>
              {categories.map((cat) => {
                const active = filterCategory === cat.name;
                const count = templates.filter((t) => t.category === cat.name).length;
                return (
                  <button
                    key={cat.id}
                    type="button"
                    onClick={() => setFilterCategory(cat.name)}
                    className={`flex w-full items-center justify-between rounded-xl px-3 py-2 text-left text-xs font-medium transition-all cursor-pointer ${
                      active
                        ? 'pg-btn-primary'
                        : 'text-[var(--pg-ink-2)] hover:bg-[var(--pg-pill-hover)]'
                    }`}
                  >
                    <span className="truncate">{cat.name}</span>
                    <span className="text-[10.5px] opacity-75 tabular-nums">{count}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="mt-5 flex flex-col items-center rounded-xl border border-[var(--pg-card-border)] bg-[var(--pg-preview-bg)] p-4 text-center">
            <span className="ch-brand-mark mb-2 flex h-11 w-11 items-center justify-center rounded-2xl">
              <Code2 size={20} />
            </span>
            <div className="text-xs font-bold text-[var(--pg-ink)]">Prompt Blueprints</div>
            <p className="mt-0.5 text-[10.5px] text-[var(--pg-muted)]">
              Click Use on any card to customize in the generator.
            </p>
          </div>
        </aside>

        <div className="lg:col-span-9">
          {filtered.length === 0 ? (
            <div className="pg-card p-8 text-center text-[13px] text-[var(--pg-muted)]">
              No templates match your filter.
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2">
              {filtered.map((tpl) => {
                const pMeta = getPlatform(tpl.platform);
                const confirming = confirmDeleteId === tpl.id;
                const isCoding = String(tpl.category || '').toLowerCase().includes('cod');
                return (
                  <article key={tpl.id} className="pg-card flex flex-col justify-between p-4">
                    <div>
                      <div className="flex items-start justify-between gap-2.5">
                        <div className="flex min-w-0 items-start gap-2.5">
                          <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-indigo-400/30 bg-indigo-500/15 text-indigo-400">
                            {isCoding ? <Code2 size={16} /> : tpl.category === 'Writing' ? <FileText size={16} /> : <Sparkles size={16} />}
                          </span>
                          <h3 className="text-[14px] font-bold leading-snug text-[var(--pg-ink)]">
                            {tpl.name}
                          </h3>
                        </div>
                        <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-[var(--pg-pill-border)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--pg-ink-2)]">
                          <span
                            className="h-1.5 w-1.5 rounded-full"
                            style={{ backgroundColor: pMeta.dotColor }}
                          />
                          {pMeta.name}
                        </span>
                      </div>

                      {tpl.description && (
                        <p className="mt-2 text-[12px] text-[var(--pg-muted)]">{tpl.description}</p>
                      )}

                      <div className="mt-2.5 flex flex-wrap items-center gap-1.5 text-[11px]">
                        {tpl.category && (
                          <span className="rounded-full bg-[var(--pg-preview-bg)] px-2.5 py-0.5 font-semibold text-[var(--pg-ink-2)]">
                            {tpl.category}
                          </span>
                        )}
                        {tpl.role && (
                          <span className="rounded-full bg-[var(--pg-preview-bg)] px-2.5 py-0.5 text-[var(--pg-muted)]">
                            Role: {tpl.role}
                          </span>
                        )}
                        {tpl.tone && (
                          <span className="rounded-full bg-[var(--pg-preview-bg)] px-2.5 py-0.5 text-[var(--pg-muted)]">
                            Tone: {tpl.tone}
                          </span>
                        )}
                      </div>

                      {tpl.task && (
                        <p className="mt-2.5 line-clamp-2 rounded-xl bg-[var(--pg-preview-bg)] px-3 py-2 text-[12px] text-[var(--pg-ink-2)]">
                          {tpl.task}
                        </p>
                      )}
                    </div>

                    <div className="mt-3.5 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--pg-row-divider)] pt-3">
                      <button
                        type="button"
                        onClick={() => loadItemIntoGenerator(tpl)}
                        className="pg-btn-primary inline-flex h-8 items-center gap-1.5 rounded-full px-3.5 text-[12px] font-semibold cursor-pointer"
                      >
                        <span>Use</span>
                        <ArrowRight size={12.5} />
                      </button>

                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => handleCopyTemplate(tpl)}
                          title="Copy generated prompt"
                          className="pg-btn-secondary inline-flex h-8 items-center gap-1 px-2.5 text-[11.5px] cursor-pointer"
                        >
                          {copiedId === tpl.id ? <Check size={12} /> : <Copy size={12} />}
                          <span>{copiedId === tpl.id ? 'Copied' : 'Copy'}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => openEdit(tpl)}
                          title="Edit template"
                          aria-label={`Edit ${tpl.name}`}
                          className="pg-btn-secondary flex h-8 w-8 items-center justify-center cursor-pointer"
                        >
                          <Pencil size={12} />
                        </button>
                        {confirming ? (
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => {
                                deleteTemplate(tpl.id);
                                setConfirmDeleteId(null);
                              }}
                              className="h-8 rounded-lg bg-red-600 px-2 text-[11px] font-medium text-white cursor-pointer"
                            >
                              Delete
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteId(null)}
                              className="pg-btn-secondary h-8 px-2 text-[11px] cursor-pointer"
                            >
                              No
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(tpl.id)}
                            title="Delete template"
                            aria-label={`Delete ${tpl.name}`}
                            className="pg-btn-secondary flex h-8 w-8 items-center justify-center hover:text-red-500 cursor-pointer"
                          >
                            <Trash2 size={12} />
                          </button>
                        )}
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
