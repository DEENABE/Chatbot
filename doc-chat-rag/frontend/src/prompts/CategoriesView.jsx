import React, { useMemo, useState } from 'react';
import { Check, Pencil, Plus, Trash2, X } from 'lucide-react';
import { usePromptGeneratorStore } from '../stores/usePromptGeneratorStore.js';
import { CATEGORY_COLOR_SWATCHES } from './promptEngine.js';

export default function CategoriesView() {
  const categories = usePromptGeneratorStore((s) => s.categories);
  const templates = usePromptGeneratorStore((s) => s.templates);
  const history = usePromptGeneratorStore((s) => s.history);
  const createCategory = usePromptGeneratorStore((s) => s.createCategory);
  const updateCategory = usePromptGeneratorStore((s) => s.updateCategory);
  const deleteCategory = usePromptGeneratorStore((s) => s.deleteCategory);
  const updateFormField = usePromptGeneratorStore((s) => s.updateFormField);
  const setSection = usePromptGeneratorStore((s) => s.setSection);
  const saving = usePromptGeneratorStore((s) => s.saving);

  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [color, setColor] = useState(CATEGORY_COLOR_SWATCHES[0]);

  const [editingId, setEditingId] = useState(null);
  const [editDraft, setEditDraft] = useState({ name: '', description: '', color: '#3b82f6' });
  const [confirmDeleteId, setConfirmDeleteId] = useState(null);

  const usageCounts = useMemo(() => {
    const map = {};
    for (const cat of categories) {
      const key = cat.name.toLowerCase();
      map[key] = { templates: 0, history: 0 };
    }
    for (const tpl of templates) {
      const key = String(tpl.category || '').toLowerCase();
      if (map[key]) map[key].templates += 1;
    }
    for (const item of history) {
      const key = String(item.category || '').toLowerCase();
      if (map[key]) map[key].history += 1;
    }
    return map;
  }, [categories, templates, history]);

  const handleCreate = async (event) => {
    event.preventDefault();
    if (!name.trim()) return;
    const created = await createCategory({
      name: name.trim(),
      description: description.trim(),
      color,
    });
    if (created) {
      setName('');
      setDescription('');
    }
  };

  const startEdit = (cat) => {
    setEditingId(cat.id);
    setEditDraft({
      name: cat.name || '',
      description: cat.description || '',
      color: cat.color || '#6366f1',
    });
  };

  const handleSaveEdit = async (catId) => {
    if (!editDraft.name.trim()) return;
    const updated = await updateCategory(catId, {
      name: editDraft.name.trim(),
      description: editDraft.description.trim(),
      color: editDraft.color,
    });
    if (updated) setEditingId(null);
  };

  const startPromptInCategory = (catName) => {
    updateFormField('category', catName);
    setSection('generator');
  };

  return (
    <div className="mx-auto w-full max-w-5xl space-y-4">
      <div>
        <h1 className="text-[22px] font-bold tracking-tight text-[var(--pg-ink)]">Categories</h1>
        <p className="mt-0.5 text-[13px] text-[var(--pg-muted)]">
          Organize your prompt templates and history into categories.
        </p>
      </div>

      {/* Add Category Card */}
      <form onSubmit={handleCreate} className="pg-card p-5 space-y-3">
        <h2 className="text-[14px] font-semibold text-[var(--pg-ink)]">Add category</h2>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label className="mb-1 block text-[12px] font-medium text-[var(--pg-ink-2)]">
              Category name *
            </label>
            <input
              type="text"
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Legal & Compliance"
              className="pg-input h-9 w-full px-3 text-[13px]"
            />
          </div>
          <div>
            <label className="mb-1 block text-[12px] font-medium text-[var(--pg-ink-2)]">
              Description (optional)
            </label>
            <input
              type="text"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="What types of prompts belong here?"
              className="pg-input h-9 w-full px-3 text-[13px]"
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
          <div className="flex items-center gap-2">
            <span className="text-[12px] text-[var(--pg-muted)]">Color:</span>
            {CATEGORY_COLOR_SWATCHES.map((swatch) => (
              <button
                key={swatch}
                type="button"
                onClick={() => setColor(swatch)}
                aria-label={`Select color ${swatch}`}
                className={`h-5 w-5 rounded-full cursor-pointer transition-transform ${
                  color === swatch ? 'scale-110 ring-2 ring-[var(--pg-ink)] ring-offset-2 ring-offset-transparent' : ''
                }`}
                style={{ backgroundColor: swatch }}
              />
            ))}
          </div>

          <button
            type="submit"
            disabled={saving || !name.trim()}
            className="pg-btn-primary inline-flex h-9 items-center gap-1.5 px-4 text-[12.5px] font-medium cursor-pointer"
          >
            <Plus size={14} />
            <span>Add category</span>
          </button>
        </div>
      </form>

      {/* Category List */}
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        {categories.map((cat) => {
          const counts = usageCounts[cat.name.toLowerCase()] || { templates: 0, history: 0 };
          const isEditing = editingId === cat.id;
          const confirming = confirmDeleteId === cat.id;

          return (
            <article key={cat.id} className="pg-card p-4">
              {isEditing ? (
                <div className="space-y-2.5">
                  <input
                    type="text"
                    value={editDraft.name}
                    onChange={(e) => setEditDraft((d) => ({ ...d, name: e.target.value }))}
                    className="pg-input h-9 w-full px-3 text-[13px]"
                  />
                  <input
                    type="text"
                    value={editDraft.description}
                    onChange={(e) => setEditDraft((d) => ({ ...d, description: e.target.value }))}
                    placeholder="Description"
                    className="pg-input h-9 w-full px-3 text-[12.5px]"
                  />
                  <div className="flex items-center gap-1.5">
                    {CATEGORY_COLOR_SWATCHES.map((swatch) => (
                      <button
                        key={swatch}
                        type="button"
                        onClick={() => setEditDraft((d) => ({ ...d, color: swatch }))}
                        className={`h-4 w-4 rounded-full cursor-pointer ${
                          editDraft.color === swatch ? 'ring-2 ring-[var(--pg-ink)]' : ''
                        }`}
                        style={{ backgroundColor: swatch }}
                      />
                    ))}
                  </div>
                  <div className="flex items-center gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => handleSaveEdit(cat.id)}
                      className="pg-btn-primary inline-flex h-8 items-center gap-1 px-3 text-[12px] font-medium cursor-pointer"
                    >
                      <Check size={12} />
                      <span>Save</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setEditingId(null)}
                      className="pg-btn-secondary inline-flex h-8 items-center gap-1 px-3 text-[12px] cursor-pointer"
                    >
                      <X size={12} />
                      <span>Cancel</span>
                    </button>
                  </div>
                </div>
              ) : (
                <div className="flex flex-col justify-between gap-3">
                  <div>
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span
                          className="h-2.5 w-2.5 shrink-0 rounded-full"
                          style={{ backgroundColor: cat.color || '#6366f1' }}
                        />
                        <h3 className="text-[14px] font-semibold text-[var(--pg-ink)]">{cat.name}</h3>
                      </div>
                      <div className="flex items-center gap-1.5 text-[11px] text-[var(--pg-muted)] tabular-nums">
                        <span>{counts.templates} templates</span>
                        <span>·</span>
                        <span>{counts.history} prompts</span>
                      </div>
                    </div>
                    {cat.description && (
                      <p className="mt-1.5 text-[12px] text-[var(--pg-muted)]">{cat.description}</p>
                    )}
                  </div>

                  <div className="flex items-center justify-between gap-2 border-t border-[var(--pg-row-divider)] pt-2.5">
                    <button
                      type="button"
                      onClick={() => startPromptInCategory(cat.name)}
                      className="pg-btn-secondary h-8 px-3 text-[12px] font-medium cursor-pointer"
                    >
                      New prompt
                    </button>
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => startEdit(cat)}
                        aria-label={`Edit ${cat.name}`}
                        className="pg-btn-secondary flex h-8 w-8 items-center justify-center cursor-pointer"
                      >
                        <Pencil size={12} />
                      </button>
                      {confirming ? (
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => {
                              deleteCategory(cat.id);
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
                          onClick={() => setConfirmDeleteId(cat.id)}
                          aria-label={`Delete ${cat.name}`}
                          className="pg-btn-secondary flex h-8 w-8 items-center justify-center hover:text-red-500 cursor-pointer"
                        >
                          <Trash2 size={12} />
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              )}
            </article>
          );
        })}
      </div>
    </div>
  );
}
