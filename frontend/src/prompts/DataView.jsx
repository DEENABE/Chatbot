import React, { useRef, useState } from 'react';
import { Download, RotateCcw, Upload } from 'lucide-react';
import * as apiService from '../services/api.js';
import { usePromptGeneratorStore } from '../stores/usePromptGeneratorStore.js';
import { getPlatform, triggerTextDownload } from './promptEngine.js';

function escapeCsvCell(value) {
  let str = String(value ?? '');
  if (str && !/^[+-]?\d+(?:[.,]\d+)?%?$/.test(str.trim()) && /^[\s]*[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  return `"${str.replace(/"/g, '""')}"`;
}

export default function DataView() {
  const stats = usePromptGeneratorStore((s) => s.stats);
  const history = usePromptGeneratorStore((s) => s.history);
  const importBackup = usePromptGeneratorStore((s) => s.importBackup);
  const resetDefaults = usePromptGeneratorStore((s) => s.resetDefaults);
  const saving = usePromptGeneratorStore((s) => s.saving);

  const fileInputRef = useRef(null);
  const [importMode, setImportMode] = useState('merge');
  const [importError, setImportError] = useState('');
  const [confirmReset, setConfirmReset] = useState(null); // null | 'defaults' | 'all'

  const handleExportJson = async () => {
    try {
      const response = await apiService.prompts.exportData();
      const stamp = new Date().toISOString().slice(0, 10);
      triggerTextDownload(
        JSON.stringify(response.data, null, 2),
        `prompt-generator-backup-${stamp}.json`,
        'application/json;charset=utf-8',
      );
    } catch (error) {
      setImportError(error?.response?.data?.error || error?.message || 'Export failed.');
    }
  };

  const handleExportHistoryCsv = () => {
    const headers = ['Created At', 'Platform', 'Category', 'Role', 'Tone', 'Characters', 'Prompt'];
    const rows = history.map((item) => [
      item.createdAt,
      getPlatform(item.platform).name,
      item.category,
      item.role,
      item.tone,
      item.charCount || item.generatedPrompt.length,
      item.generatedPrompt,
    ]);
    const csv = [headers, ...rows].map((row) => row.map(escapeCsvCell).join(',')).join('\n');
    const stamp = new Date().toISOString().slice(0, 10);
    triggerTextDownload(csv, `prompt-history-${stamp}.csv`, 'text/csv;charset=utf-8');
  };

  const handleExportHistoryMd = () => {
    const blocks = history.map((item, idx) => {
      const pName = getPlatform(item.platform).name;
      return [
        `## ${idx + 1}. ${pName}${item.category ? ` — ${item.category}` : ''}`,
        `_Saved: ${new Date(item.createdAt).toLocaleString()}_`,
        '',
        '```',
        item.generatedPrompt,
        '```',
      ].join('\n');
    });
    const stamp = new Date().toISOString().slice(0, 10);
    triggerTextDownload(
      `# Prompt History\n\n${blocks.join('\n\n---\n\n')}\n`,
      `prompt-history-${stamp}.md`,
      'text/markdown;charset=utf-8',
    );
  };

  const handleImportFile = async (event) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setImportError('');
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      await importBackup(parsed, importMode);
    } catch (error) {
      setImportError(error?.message || 'Could not parse JSON backup file.');
    }
  };

  return (
    <div className="mx-auto w-full max-w-5xl space-y-4">
      <div>
        <h1 className="text-[22px] font-bold tracking-tight text-[var(--pg-ink)]">Data</h1>
        <p className="mt-0.5 text-[13px] text-[var(--pg-muted)]">
          Export, import, or reset your local Prompt Generator library.
        </p>
      </div>

      {/* Summary */}
      <section className="pg-card p-5">
        <h2 className="text-[14px] font-semibold text-[var(--pg-ink)]">Local library summary</h2>
        <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div className="rounded-lg border border-[var(--pg-card-border)] bg-[var(--pg-preview-bg)] p-3">
            <div className="text-[20px] font-bold tabular-nums text-[var(--pg-ink)]">
              {stats?.promptsGenerated ?? 0}
            </div>
            <div className="text-[12px] text-[var(--pg-muted)]">Saved prompts in history</div>
          </div>
          <div className="rounded-lg border border-[var(--pg-card-border)] bg-[var(--pg-preview-bg)] p-3">
            <div className="text-[20px] font-bold tabular-nums text-[var(--pg-ink)]">
              {stats?.templatesCount ?? 0}
            </div>
            <div className="text-[12px] text-[var(--pg-muted)]">Prompt templates</div>
          </div>
          <div className="rounded-lg border border-[var(--pg-card-border)] bg-[var(--pg-preview-bg)] p-3">
            <div className="text-[20px] font-bold tabular-nums text-[var(--pg-ink)]">
              {stats?.categoriesCount ?? 0}
            </div>
            <div className="text-[12px] text-[var(--pg-muted)]">Categories</div>
          </div>
        </div>
      </section>

      {/* Export */}
      <section className="pg-card p-5 space-y-3">
        <div>
          <h2 className="text-[14px] font-semibold text-[var(--pg-ink)]">Export data</h2>
          <p className="mt-0.5 text-[12.5px] text-[var(--pg-muted)]">
            Download a full JSON backup of all categories, templates, and history, or export history separately.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={handleExportJson}
            className="pg-btn-primary inline-flex h-9 items-center gap-1.5 px-4 text-[12.5px] font-medium cursor-pointer"
          >
            <Download size={14} />
            <span>Export full backup (.json)</span>
          </button>
          <button
            type="button"
            disabled={history.length === 0}
            onClick={handleExportHistoryMd}
            className="pg-btn-secondary inline-flex h-9 items-center gap-1.5 px-3.5 text-[12.5px] font-medium cursor-pointer"
          >
            <Download size={13} />
            <span>Export history (.md)</span>
          </button>
          <button
            type="button"
            disabled={history.length === 0}
            onClick={handleExportHistoryCsv}
            className="pg-btn-secondary inline-flex h-9 items-center gap-1.5 px-3.5 text-[12.5px] font-medium cursor-pointer"
          >
            <Download size={13} />
            <span>Export history (.csv)</span>
          </button>
        </div>
      </section>

      {/* Import */}
      <section className="pg-card p-5 space-y-3">
        <div>
          <h2 className="text-[14px] font-semibold text-[var(--pg-ink)]">Import data</h2>
          <p className="mt-0.5 text-[12.5px] text-[var(--pg-muted)]">
            Import a previously exported JSON backup file into your Prompt Generator library.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-4 text-[12.5px] text-[var(--pg-ink-2)]">
          <label className="inline-flex items-center gap-2 cursor-pointer">
            <input
              type="radio"
              name="pg-import-mode"
              checked={importMode === 'merge'}
              onChange={() => setImportMode('merge')}
              className="accent-indigo-600"
            />
            <span>Merge with existing data</span>
          </label>
          <label className="inline-flex items-center gap-2 cursor-pointer">
            <input
              type="radio"
              name="pg-import-mode"
              checked={importMode === 'replace'}
              onChange={() => setImportMode('replace')}
              className="accent-indigo-600"
            />
            <span>Replace existing data</span>
          </label>
        </div>

        <div>
          <input
            ref={fileInputRef}
            type="file"
            accept=".json,application/json"
            onChange={handleImportFile}
            className="hidden"
          />
          <button
            type="button"
            disabled={saving}
            onClick={() => fileInputRef.current?.click()}
            className="pg-btn-secondary inline-flex h-9 items-center gap-1.5 px-4 text-[12.5px] font-medium cursor-pointer"
          >
            <Upload size={14} />
            <span>Choose JSON backup to import</span>
          </button>
        </div>

        {importError && <p className="text-[12px] text-red-500">{importError}</p>}
      </section>

      {/* Reset */}
      <section className="pg-card p-5 space-y-3">
        <div>
          <h2 className="text-[14px] font-semibold text-[var(--pg-ink)]">Reset defaults</h2>
          <p className="mt-0.5 text-[12.5px] text-[var(--pg-muted)]">
            Restore the starter 6 templates and 5 categories, or perform a complete reset including history.
          </p>
        </div>

        {confirmReset ? (
          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-[12.5px]">
            <span className="font-medium text-red-500">
              {confirmReset === 'all'
                ? 'This will replace your templates & categories with defaults and delete all saved history. Continue?'
                : 'This will restore the default templates & categories (your saved history stays intact). Continue?'}
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={saving}
                onClick={async () => {
                  await resetDefaults(confirmReset === 'all');
                  setConfirmReset(null);
                }}
                className="h-8 rounded-lg bg-red-600 px-3 text-[12px] font-medium text-white cursor-pointer"
              >
                Confirm reset
              </button>
              <button
                type="button"
                onClick={() => setConfirmReset(null)}
                className="pg-btn-secondary h-8 px-3 text-[12px] cursor-pointer"
              >
                Cancel
              </button>
            </div>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setConfirmReset('defaults')}
              className="pg-btn-secondary inline-flex h-9 items-center gap-1.5 px-3.5 text-[12.5px] font-medium cursor-pointer"
            >
              <RotateCcw size={13} />
              <span>Restore starter templates &amp; categories</span>
            </button>
            <button
              type="button"
              onClick={() => setConfirmReset('all')}
              className="pg-btn-secondary inline-flex h-9 items-center gap-1.5 px-3.5 text-[12.5px] font-medium hover:text-red-500 cursor-pointer"
            >
              <RotateCcw size={13} />
              <span>Reset everything (clear history)</span>
            </button>
          </div>
        )}
      </section>
    </div>
  );
}
