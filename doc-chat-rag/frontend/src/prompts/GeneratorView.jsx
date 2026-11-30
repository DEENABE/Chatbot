import React, { useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  FileText,
  Image as ImageIcon,
  Loader2,
  Send,
  X,
} from 'lucide-react';
import {
  resolveFormFields,
  usePromptGeneratorStore,
} from '../stores/usePromptGeneratorStore.js';
import { useAppStore } from '../stores/useAppStore.js';
import { useNavStore } from '../stores/useNavStore.js';
import PlatformPills from './PlatformPills.jsx';
import {
  EXAMPLE_PRESETS,
  EXPORT_FORMATS,
  OUTPUT_FORMAT_PRESETS,
  ROLE_PRESETS,
  TONE_PRESETS,
  buildExportPayload,
  buildPrompt,
  getPlatform,
  triggerTextDownload,
} from './promptEngine.js';

function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(2)} MB`;
}

async function copyToClipboard(text) {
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

/**
 * Generator view matching Reference Image 1:
 * - Platform selector card + live template description
 * - Left column: Category, Role/persona, Task, Context, Constraints, Example,
 *   Upload document dropzone, Output format, Tone, Clear
 * - Right column: Live "<Platform> prompt" output, character count, Copy prompt,
 *   Export format + Export prompt, Save to history, Save as template (+ Send to Chat)
 */
export default function GeneratorView() {
  const platform = usePromptGeneratorStore((s) => s.platform);
  const setPlatform = usePromptGeneratorStore((s) => s.setPlatform);
  const form = usePromptGeneratorStore((s) => s.form);
  const categories = usePromptGeneratorStore((s) => s.categories);
  const updateFormField = usePromptGeneratorStore((s) => s.updateFormField);
  const selectExamplePreset = usePromptGeneratorStore((s) => s.selectExamplePreset);
  const clearForm = usePromptGeneratorStore((s) => s.clearForm);
  const attachFiles = usePromptGeneratorStore((s) => s.attachFiles);
  const toggleAttachmentIncluded = usePromptGeneratorStore((s) => s.toggleAttachmentIncluded);
  const removeAttachment = usePromptGeneratorStore((s) => s.removeAttachment);
  const saveCurrentToHistory = usePromptGeneratorStore((s) => s.saveCurrentToHistory);
  const saveTemplate = usePromptGeneratorStore((s) => s.saveTemplate);
  const saving = usePromptGeneratorStore((s) => s.saving);
  const extractingFiles = usePromptGeneratorStore((s) => s.extractingFiles);

  const setInputText = useAppStore((s) => s.setInputText);
  const setTab = useNavStore((s) => s.setTab);

  const fileInputRef = useRef(null);
  const [dragging, setDragging] = useState(false);
  const [copied, setCopied] = useState(false);
  const [savedFlash, setSavedFlash] = useState(false);
  const [showTemplateForm, setShowTemplateForm] = useState(false);
  const [templateName, setTemplateName] = useState('');
  const [templateDescription, setTemplateDescription] = useState('');

  const platformMeta = getPlatform(platform);

  const resolvedFields = useMemo(
    () => resolveFormFields(form, platform),
    [form, platform],
  );

  const generatedPrompt = useMemo(
    () => buildPrompt(platform, resolvedFields),
    [platform, resolvedFields],
  );

  const handleCopy = async () => {
    if (!generatedPrompt) return;
    try {
      await copyToClipboard(generatedPrompt);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard blocked in restricted context
    }
  };

  const handleExport = () => {
    if (!generatedPrompt) return;
    const payload = buildExportPayload(generatedPrompt, resolvedFields, form.exportFormat || 'txt');
    triggerTextDownload(payload.content, payload.filename, payload.mime);
  };

  const handleSaveHistory = async () => {
    const saved = await saveCurrentToHistory();
    if (saved) {
      setSavedFlash(true);
      setTimeout(() => setSavedFlash(false), 1800);
    }
  };

  const handleOpenTemplateModal = () => {
    const suggestedName =
      resolvedFields.task.trim().slice(0, 48) ||
      (resolvedFields.role ? `${resolvedFields.role} Prompt` : `${platformMeta.name} Template`);
    setTemplateName(suggestedName);
    setTemplateDescription('');
    setShowTemplateForm(true);
  };

  const handleConfirmSaveTemplate = async (event) => {
    event.preventDefault();
    if (!templateName.trim()) return;
    const created = await saveTemplate({
      name: templateName.trim(),
      description: templateDescription.trim(),
      platform,
      category: resolvedFields.category || 'Writing',
      role: resolvedFields.role,
      task: resolvedFields.task,
      context: resolvedFields.context,
      constraints: resolvedFields.constraints,
      example: resolvedFields.example,
      outputFormat: resolvedFields.outputFormat,
      tone: resolvedFields.tone || 'Professional',
    });
    if (created) {
      setShowTemplateForm(false);
      setTemplateName('');
      setTemplateDescription('');
    }
  };

  const handleSendToChat = () => {
    if (!generatedPrompt) return;
    setInputText(generatedPrompt);
    setTab('chat');
  };

  const handleDropFiles = async (event) => {
    event.preventDefault();
    setDragging(false);
    const files = event.dataTransfer?.files;
    if (files?.length) {
      await attachFiles(files);
    }
  };

  const handleFileChange = async (event) => {
    const files = event.target.files;
    if (files?.length) {
      await attachFiles(files);
    }
    event.target.value = '';
  };

  return (
    <div className="mx-auto w-full max-w-6xl space-y-4">
      {/* Header */}
      <div>
        <h1 className="text-[22px] font-bold tracking-tight text-[var(--pg-ink)]">
          Prompt generator
        </h1>
        <p className="mt-0.5 text-[13px] text-[var(--pg-muted)]">
          Fill in the fields. The prompt updates as you type.
        </p>
      </div>

      {/* Platform Selector Card */}
      <section className="pg-card p-4">
        <PlatformPills selectedId={platform} onSelect={setPlatform} />
        <p className="mt-2.5 text-[12px] text-[var(--pg-muted)]">
          {platformMeta.templateDescription}
        </p>
      </section>

      {/* Main Two-Column Grid */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2 lg:items-start">
        {/* Left Card: Form Fields */}
        <section className="pg-card p-5 space-y-4">
          {/* Category */}
          <div>
            <label htmlFor="pg-category" className="mb-1.5 block text-[12.5px] font-semibold text-[var(--pg-ink-2)]">
              Category
            </label>
            <div className="relative">
              <select
                id="pg-category"
                value={form.category}
                onChange={(e) => updateFormField('category', e.target.value)}
                className="pg-input h-9 w-full appearance-none pl-3 pr-8 text-[13px] cursor-pointer"
              >
                {categories.map((cat) => (
                  <option key={cat.id} value={cat.name}>
                    {cat.name}
                  </option>
                ))}
                <option value="__custom__">Custom...</option>
              </select>
              <ChevronDown
                size={14}
                className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-[var(--pg-muted)]"
              />
            </div>
            {form.category === '__custom__' && (
              <input
                type="text"
                value={form.customCategory}
                onChange={(e) => updateFormField('customCategory', e.target.value)}
                placeholder="Enter custom category (e.g. Writing)"
                className="pg-input mt-2 h-9 w-full px-3 text-[13px]"
              />
            )}
          </div>

          {/* Role / persona */}
          <div>
            <label htmlFor="pg-role" className="mb-1.5 block text-[12.5px] font-semibold text-[var(--pg-ink-2)]">
              Role / persona
            </label>
            <div className="relative">
              <select
                id="pg-role"
                value={form.role}
                onChange={(e) => updateFormField('role', e.target.value)}
                className="pg-input h-9 w-full appearance-none pl-3 pr-8 text-[13px] cursor-pointer"
              >
                <option value="">Select a role...</option>
                {ROLE_PRESETS.map((role) => (
                  <option key={role} value={role}>
                    {role}
                  </option>
                ))}
                <option value="__custom__">Custom...</option>
              </select>
              <ChevronDown
                size={14}
                className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-[var(--pg-muted)]"
              />
            </div>
            {form.role === '__custom__' && (
              <input
                type="text"
                value={form.customRole}
                onChange={(e) => updateFormField('customRole', e.target.value)}
                placeholder="e.g. Senior Solutions Architect"
                className="pg-input mt-2 h-9 w-full px-3 text-[13px]"
              />
            )}
          </div>

          {/* Task */}
          <div>
            <label htmlFor="pg-task" className="mb-1.5 block text-[12.5px] font-semibold text-[var(--pg-ink-2)]">
              Task
            </label>
            <textarea
              id="pg-task"
              rows={3}
              value={form.task}
              onChange={(e) => updateFormField('task', e.target.value)}
              placeholder="What should the model do?"
              className="pg-input w-full resize-y px-3 py-2 text-[13px] leading-relaxed"
            />
          </div>

          {/* Context */}
          <div>
            <label htmlFor="pg-context" className="mb-1.5 block text-[12.5px] font-semibold text-[var(--pg-ink-2)]">
              Context
            </label>
            <textarea
              id="pg-context"
              rows={3}
              value={form.context}
              onChange={(e) => updateFormField('context', e.target.value)}
              placeholder=""
              className="pg-input w-full resize-y px-3 py-2 text-[13px] leading-relaxed"
            />
          </div>

          {/* Constraints (one per line) */}
          <div>
            <label htmlFor="pg-constraints" className="mb-1.5 block text-[12.5px] font-semibold text-[var(--pg-ink-2)]">
              Constraints (one per line)
            </label>
            <textarea
              id="pg-constraints"
              rows={3}
              value={form.constraints}
              onChange={(e) => updateFormField('constraints', e.target.value)}
              placeholder=""
              className="pg-input w-full resize-y px-3 py-2 text-[13px] leading-relaxed"
            />
          </div>

          {/* Example (optional) */}
          <div>
            <label htmlFor="pg-example-preset" className="mb-1.5 block text-[12.5px] font-semibold text-[var(--pg-ink-2)]">
              Example (optional)
            </label>
            <div className="relative">
              <select
                id="pg-example-preset"
                value={form.examplePreset}
                onChange={(e) => selectExamplePreset(e.target.value)}
                className="pg-input h-9 w-full appearance-none pl-3 pr-8 text-[13px] cursor-pointer"
              >
                <option value="">Load an example...</option>
                {EXAMPLE_PRESETS.map((ex) => (
                  <option key={ex.id} value={ex.id}>
                    {ex.label}
                  </option>
                ))}
                <option value="__custom__">Custom...</option>
              </select>
              <ChevronDown
                size={14}
                className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-[var(--pg-muted)]"
              />
            </div>
            <textarea
              id="pg-example"
              rows={3}
              value={form.example}
              onChange={(e) => {
                updateFormField('example', e.target.value);
                if (form.examplePreset !== '__custom__' && e.target.value) {
                  updateFormField('examplePreset', '__custom__');
                }
              }}
              placeholder="Show one input and the output you expect, pick a sample above, or choose Custom to write your own."
              className="pg-input mt-2 w-full resize-y px-3 py-2 text-[13px] leading-relaxed"
            />
          </div>

          {/* Upload document (optional) */}
          <div>
            <span className="mb-1.5 block text-[12.5px] font-semibold text-[var(--pg-ink-2)]">
              Upload document (optional)
            </span>
            <div
              role="button"
              tabIndex={0}
              onClick={() => fileInputRef.current?.click()}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  fileInputRef.current?.click();
                }
              }}
              onDragOver={(e) => {
                e.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={handleDropFiles}
              className={`pg-dropzone flex min-h-[96px] flex-col items-center justify-center px-4 py-5 text-center cursor-pointer ${
                dragging ? 'pg-dropzone-active' : ''
              }`}
            >
              <input
                ref={fileInputRef}
                type="file"
                multiple
                onChange={handleFileChange}
                className="hidden"
              />
              {extractingFiles ? (
                <div className="flex items-center gap-2 text-[12.5px] font-medium text-[var(--pg-ink)]">
                  <Loader2 size={15} className="animate-spin" />
                  <span>Reading uploaded files...</span>
                </div>
              ) : (
                <>
                  <div className="text-[12.5px] text-[var(--pg-ink)]">
                    <strong className="font-semibold">Drop files here</strong> or click to browse
                  </div>
                  <div className="mt-1 text-[11.5px] text-[var(--pg-muted)]">
                    Images, PDF, Word, Excel, text, CSV and more. Up to 10 MB each.
                  </div>
                </>
              )}
            </div>

            {form.attachments.length > 0 && (
              <ul className="mt-2.5 space-y-1.5">
                {form.attachments.map((file) => (
                  <li
                    key={file.id}
                    className="flex items-center gap-2 rounded-lg border border-[var(--pg-card-border)] bg-[var(--pg-preview-bg)] px-2.5 py-2 text-[12px]"
                  >
                    <input
                      type="checkbox"
                      checked={file.included !== false}
                      onChange={() => toggleAttachmentIncluded(file.id)}
                      title="Include extracted text in generated prompt"
                      className="h-3.5 w-3.5 shrink-0 cursor-pointer accent-indigo-600"
                    />
                    {file.kind === 'image' ? (
                      <ImageIcon size={14} className="shrink-0 text-[var(--pg-muted)]" />
                    ) : (
                      <FileText size={14} className="shrink-0 text-[var(--pg-muted)]" />
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium text-[var(--pg-ink)]" title={file.name}>
                        {file.name}
                      </div>
                      <div className="truncate text-[11px] text-[var(--pg-muted)]">
                        {formatBytes(file.size)}
                        {file.note ? ` · ${file.note}` : ''}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => removeAttachment(file.id)}
                      aria-label={`Remove ${file.name}`}
                      className="rounded p-1 text-[var(--pg-muted)] hover:text-red-500 cursor-pointer"
                    >
                      <X size={13} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* Output format */}
          <div>
            <label htmlFor="pg-output-format" className="mb-1.5 block text-[12.5px] font-semibold text-[var(--pg-ink-2)]">
              Output format
            </label>
            <div className="relative">
              <select
                id="pg-output-format"
                value={form.outputFormat}
                onChange={(e) => updateFormField('outputFormat', e.target.value)}
                className="pg-input h-9 w-full appearance-none pl-3 pr-8 text-[13px] cursor-pointer"
              >
                <option value="">Select an output format...</option>
                {OUTPUT_FORMAT_PRESETS.map((fmt) => (
                  <option key={fmt} value={fmt}>
                    {fmt}
                  </option>
                ))}
                <option value="__custom__">Custom...</option>
              </select>
              <ChevronDown
                size={14}
                className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-[var(--pg-muted)]"
              />
            </div>
            {form.outputFormat === '__custom__' && (
              <input
                type="text"
                value={form.customOutputFormat}
                onChange={(e) => updateFormField('customOutputFormat', e.target.value)}
                placeholder="e.g. Two-column comparison table + 3 bullet summary"
                className="pg-input mt-2 h-9 w-full px-3 text-[13px]"
              />
            )}
          </div>

          {/* Tone */}
          <div>
            <label htmlFor="pg-tone" className="mb-1.5 block text-[12.5px] font-semibold text-[var(--pg-ink-2)]">
              Tone
            </label>
            <div className="relative">
              <select
                id="pg-tone"
                value={form.tone}
                onChange={(e) => updateFormField('tone', e.target.value)}
                className="pg-input h-9 w-full appearance-none pl-3 pr-8 text-[13px] cursor-pointer"
              >
                {TONE_PRESETS.map((tone) => (
                  <option key={tone} value={tone}>
                    {tone}
                  </option>
                ))}
                <option value="None">None</option>
                <option value="__custom__">Custom...</option>
              </select>
              <ChevronDown
                size={14}
                className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-[var(--pg-muted)]"
              />
            </div>
            {form.tone === '__custom__' && (
              <input
                type="text"
                value={form.customTone}
                onChange={(e) => updateFormField('customTone', e.target.value)}
                placeholder="e.g. Executive & optimistic"
                className="pg-input mt-2 h-9 w-full px-3 text-[13px]"
              />
            )}
          </div>

          {/* Clear button */}
          <div className="pt-1">
            <button
              type="button"
              onClick={clearForm}
              className="pg-btn-secondary inline-flex h-8 items-center justify-center px-4 text-[12.5px] font-medium cursor-pointer"
            >
              Clear
            </button>
          </div>
        </section>

        {/* Right Card: Live Generated Prompt Preview & Actions */}
        <section className="pg-card p-5 lg:sticky lg:top-0">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-[14px] font-semibold text-[var(--pg-ink)]">
              {platformMeta.name} prompt
            </h2>
            <span className="text-[12px] tabular-nums text-[var(--pg-muted)]">
              {generatedPrompt.length.toLocaleString()}{' '}
              {generatedPrompt.length === 1 ? 'character' : 'characters'}
            </span>
          </div>

          {/* Prompt Output Preview Box */}
          <div
            className="pg-preview mt-3 min-h-[240px] max-h-[460px] overflow-y-auto p-3.5 font-mono text-[12.5px] leading-relaxed whitespace-pre-wrap break-words select-text"
            aria-live="polite"
            aria-label="Generated prompt preview"
          >
            {generatedPrompt || (
              <span className="font-sans text-[var(--pg-faint)]">
                Start filling in the fields on the left to generate a structured prompt.
              </span>
            )}
          </div>

          {/* Primary Actions Row 1: Copy prompt, format dropdown, Export prompt, Save to history */}
          <div className="mt-3.5 flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleCopy}
              disabled={!generatedPrompt}
              className="pg-btn-primary inline-flex h-9 items-center gap-1.5 px-4 text-[12.5px] font-medium cursor-pointer"
            >
              {copied ? <Check size={14} /> : null}
              <span>{copied ? 'Copied!' : 'Copy prompt'}</span>
            </button>

            <div className="relative">
              <select
                aria-label="Export file format"
                value={form.exportFormat || 'txt'}
                onChange={(e) => updateFormField('exportFormat', e.target.value)}
                className="pg-input h-9 appearance-none pl-2.5 pr-7 text-[12.5px] font-medium cursor-pointer"
              >
                {EXPORT_FORMATS.map((fmt) => (
                  <option key={fmt.id} value={fmt.id}>
                    {fmt.label}
                  </option>
                ))}
              </select>
              <ChevronDown
                size={13}
                className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-[var(--pg-muted)]"
              />
            </div>

            <button
              type="button"
              onClick={handleExport}
              disabled={!generatedPrompt}
              className="pg-btn-secondary inline-flex h-9 items-center justify-center px-3.5 text-[12.5px] font-medium cursor-pointer"
            >
              Export prompt
            </button>

            <button
              type="button"
              onClick={handleSaveHistory}
              disabled={!generatedPrompt || saving}
              className="pg-btn-secondary inline-flex h-9 items-center gap-1.5 px-3.5 text-[12.5px] font-medium cursor-pointer"
            >
              {savedFlash ? <Check size={13} /> : null}
              <span>{savedFlash ? 'Saved' : 'Save to history'}</span>
            </button>
          </div>

          {/* Secondary Actions Row 2: Save as template + Send to Chat */}
          <div className="mt-2.5 flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleOpenTemplateModal}
              disabled={saving}
              className="pg-btn-secondary inline-flex h-9 items-center justify-center px-3.5 text-[12.5px] font-medium cursor-pointer"
            >
              Save as template
            </button>

            <button
              type="button"
              onClick={handleSendToChat}
              disabled={!generatedPrompt}
              title="Insert this prompt into the Chanakya Chat composer"
              className="pg-btn-secondary inline-flex h-9 items-center gap-1.5 px-3.5 text-[12.5px] font-medium cursor-pointer"
            >
              <Send size={13} />
              <span>Send to Chat</span>
            </button>
          </div>

          {/* Inline Save as Template Drawer */}
          {showTemplateForm && (
            <form
              onSubmit={handleConfirmSaveTemplate}
              className="mt-4 space-y-2.5 rounded-xl border border-[var(--pg-card-border)] bg-[var(--pg-preview-bg)] p-3.5"
            >
              <div className="text-[12.5px] font-semibold text-[var(--pg-ink)]">
                Save current fields as a reusable template
              </div>
              <input
                type="text"
                required
                value={templateName}
                onChange={(e) => setTemplateName(e.target.value)}
                placeholder="Template name"
                className="pg-input h-9 w-full px-3 text-[12.5px]"
              />
              <input
                type="text"
                value={templateDescription}
                onChange={(e) => setTemplateDescription(e.target.value)}
                placeholder="Short description (optional)"
                className="pg-input h-9 w-full px-3 text-[12.5px]"
              />
              <div className="flex items-center gap-2 pt-1">
                <button
                  type="submit"
                  disabled={saving || !templateName.trim()}
                  className="pg-btn-primary h-8 px-3.5 text-[12px] font-medium cursor-pointer"
                >
                  Save template
                </button>
                <button
                  type="button"
                  onClick={() => setShowTemplateForm(false)}
                  className="pg-btn-secondary h-8 px-3 text-[12px] font-medium cursor-pointer"
                >
                  Cancel
                </button>
              </div>
            </form>
          )}
        </section>
      </div>
    </div>
  );
}
