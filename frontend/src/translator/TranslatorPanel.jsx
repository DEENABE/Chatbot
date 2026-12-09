import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeftRight,
  Check,
  CheckCircle2,
  Copy,
  Download,
  Eraser,
  FileJson,
  FileSpreadsheet,
  FileText,
  FileUp,
  Languages,
  Loader2,
  Presentation,
  RefreshCw,
  Sparkles,
  UploadCloud,
  X,
} from 'lucide-react';
import { useAppStore } from '../stores/useAppStore.js';
import { useNavStore } from '../stores/useNavStore.js';
import { useTranslatorStore } from '../stores/useTranslatorStore.js';
import { fileAgent, translate as translateApi } from '../services/api.js';
import { copyText } from '../utils/clipboard.js';
import { formatBytes } from '../utils/attachments.js';
import { extractFilesFromDataTransfer, isHiddenFolderEntry } from '../utils/folderDrop.js';
import { extractClipboardFiles, isImageFile } from '../utils/clipboardFiles.js';
import RichMessage from '../chat/RichMessage.jsx';
import cosmicGlobe3d from '../assets/cosmic_globe_3d.jpg';

const LANGUAGES = [
  { code: 'eng_Latn', label: 'English', native: 'English' },
  { code: 'hin_Deva', label: 'Hindi', native: 'हिन्दी' },
  { code: 'tam_Taml', label: 'Tamil', native: 'தமிழ்' },
  { code: 'kan_Knda', label: 'Kannada', native: 'ಕನ್ನಡ' },
  { code: 'tel_Telu', label: 'Telugu', native: 'తెలుగు' },
  { code: 'mal_Mlym', label: 'Malayalam', native: 'മലയാളം' },
];

const AUTO_SOURCE = { code: 'auto', label: 'Auto Detect', native: 'Detect automatically' };
const SOURCE_LANGUAGES = [AUTO_SOURCE, ...LANGUAGES];

const DOC_UPLOAD_ACCEPT =
  '.pdf,.docx,.doc,.xlsx,.xlsm,.xls,.csv,.tsv,.pptx,.ppt,.txt,.md,.rtf,.html,.htm,.xml,.json,.jsonl,.ndjson,.yaml,.yml,.log';

const OUTPUT_FORMATS = [
  { id: 'auto', label: 'Auto (Recommended)' },
  { id: 'docx', label: 'Word Document (.docx)' },
  { id: 'pdf', label: 'PDF Document (.pdf)' },
  { id: 'xlsx', label: 'Excel Workbook (.xlsx)' },
  { id: 'pptx', label: 'PowerPoint (.pptx)' },
  { id: 'md', label: 'Markdown (.md)' },
  { id: 'txt', label: 'Plain Text (.txt)' },
  { id: 'html', label: 'Web Page (.html)' },
  { id: 'csv', label: 'CSV Table (.csv)' },
  { id: 'json', label: 'JSON Data (.json)' },
];

const TEXT_EXPORT_FORMATS = [
  { id: 'docx', label: 'Word (.docx)' },
  { id: 'pdf', label: 'PDF (.pdf)' },
  { id: 'txt', label: 'Text (.txt)' },
  { id: 'md', label: 'Markdown (.md)' },
];

const MAX_TEXT_CHARS = 20_000;

const FORMAT_META = {
  pdf: { icon: FileText, label: 'PDF Document', color: '#ef4444' },
  docx: { icon: FileText, label: 'Word Document', color: '#3b82f6' },
  xlsx: { icon: FileSpreadsheet, label: 'Excel Workbook', color: '#10b981' },
  csv: { icon: FileSpreadsheet, label: 'CSV Table', color: '#10b981' },
  pptx: { icon: Presentation, label: 'PowerPoint Deck', color: '#f97316' },
  json: { icon: FileJson, label: 'JSON Data', color: '#eab308' },
  md: { icon: FileText, label: 'Markdown File', color: '#6366f1' },
  txt: { icon: FileText, label: 'Text File', color: '#64748b' },
  html: { icon: FileText, label: 'HTML Document', color: '#8b5cf6' },
};

function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

async function downloadOutputById(id, fallbackName) {
  const response = await fileAgent.download(id);
  const disposition = response.headers?.['content-disposition'] || '';
  const encoded = disposition.match(/filename\*=UTF-8''([^;]+)/i);
  const name = encoded ? decodeURIComponent(encoded[1]) : fallbackName;
  triggerBlobDownload(response.data, name);
}

export default function TranslatorPanel() {
  const settings = useAppStore((state) => state.settings);
  const accent = settings.accentColor || '#4f6ef7';

  // Persistent Zustand state — survives switching to Chat/Library/Projects/Settings
  const engineStatus = useTranslatorStore((s) => s.engineStatus);
  const checkingStatus = useTranslatorStore((s) => s.checkingStatus);
  const fetchStatus = useTranslatorStore((s) => s.fetchStatus);

  const mode = useTranslatorStore((s) => s.mode);
  const setMode = useTranslatorStore((s) => s.setMode);
  const sourceLanguage = useTranslatorStore((s) => s.sourceLanguage);
  const setSourceLanguage = useTranslatorStore((s) => s.setSourceLanguage);
  const targetLanguage = useTranslatorStore((s) => s.targetLanguage);
  const setTargetLanguage = useTranslatorStore((s) => s.setTargetLanguage);
  const swapLanguages = useTranslatorStore((s) => s.swapLanguages);

  const text = useTranslatorStore((s) => s.text);
  const setText = useTranslatorStore((s) => s.setText);
  const translation = useTranslatorStore((s) => s.translation);
  const textMeta = useTranslatorStore((s) => s.textMeta);
  const textError = useTranslatorStore((s) => s.textError);
  const setTextError = useTranslatorStore((s) => s.setTextError);
  const isTranslatingText = useTranslatorStore((s) => s.isTranslatingText);
  const clearText = useTranslatorStore((s) => s.clearText);
  const translateText = useTranslatorStore((s) => s.translateText);

  const selectedFile = useTranslatorStore((s) => s.selectedFile);
  const selectFile = useTranslatorStore((s) => s.selectFile);
  const clearFile = useTranslatorStore((s) => s.clearFile);
  const outputFormat = useTranslatorStore((s) => s.outputFormat);
  const setOutputFormat = useTranslatorStore((s) => s.setOutputFormat);
  const isTranslatingDoc = useTranslatorStore((s) => s.isTranslatingDoc);
  const docProgress = useTranslatorStore((s) => s.docProgress);
  const docResult = useTranslatorStore((s) => s.docResult);
  const docOutputs = useTranslatorStore((s) => s.docOutputs);
  const appendDocOutputs = useTranslatorStore((s) => s.appendDocOutputs);
  const docError = useTranslatorStore((s) => s.docError);
  const setDocError = useTranslatorStore((s) => s.setDocError);
  const previewMode = useTranslatorStore((s) => s.previewMode);
  const setPreviewMode = useTranslatorStore((s) => s.setPreviewMode);
  const translateDocument = useTranslatorStore((s) => s.translateDocument);
  const cancelDocumentTranslation = useTranslatorStore((s) => s.cancelDocumentTranslation);
  const markDocResultSeen = useTranslatorStore((s) => s.markDocResultSeen);

  // Ephemeral UI-only states (drag hover, copied indicator, active download spinner)
  const [isDragging, setIsDragging] = useState(false);
  const [copiedText, setCopiedText] = useState(false);
  const [copiedDoc, setCopiedDoc] = useState(false);
  const [exportingTextFmt, setExportingTextFmt] = useState('');
  const [downloadingId, setDownloadingId] = useState('');
  const [exportingDocFmt, setExportingDocFmt] = useState('');
  const docInputRef = useRef(null);

  useEffect(() => {
    markDocResultSeen();
    if (!engineStatus) fetchStatus();
  }, [markDocResultSeen, engineStatus, fetchStatus]);

  useEffect(() => {
    if (engineStatus?.indictrans?.status !== 'loading') return undefined;
    const timer = setTimeout(fetchStatus, 8000);
    return () => clearTimeout(timer);
  }, [engineStatus, fetchStatus]);

  const trimmedText = text.trim();
  const overTextLimit = text.length > MAX_TEXT_CHARS;
  const canTranslateText = trimmedText.length > 0 && !overTextLimit && !isTranslatingText;

  const handleTranslateText = () => {
    setCopiedText(false);
    translateText(MAX_TEXT_CHARS);
  };

  const handleExportTextDoc = async (format) => {
    if (!translation || exportingTextFmt) return;
    setExportingTextFmt(format);
    setTextError('');
    try {
      const { data } = await translateApi.exportDocument({
        title: `Translated Document (${LANGUAGES.find((l) => l.code === targetLanguage)?.label || targetLanguage})`,
        translatedText: translation,
        format,
        targetLanguage,
        sourceFileName: 'translated-text',
      });
      const first = data?.outputs?.[0];
      if (first) {
        await downloadOutputById(first.id, first.name);
      }
    } catch (err) {
      setTextError(err?.response?.data?.error || err?.message || 'Could not generate document.');
    } finally {
      setExportingTextFmt('');
    }
  };

  const handleDocDrop = async (event) => {
    event.preventDefault();
    setIsDragging(false);
    if (isTranslatingDoc) return;
    const { files } = await extractFilesFromDataTransfer(event.dataTransfer);
    const usable = files.filter((f) => !isHiddenFolderEntry(f) && f.size > 0);
    if (!usable.length) {
      setDocError('No readable document was found in the dropped item.');
      return;
    }
    selectFile(usable[0]);
  };

  const handleTranslatorPaste = (event) => {
    if (isTranslatingDoc) return;
    const { files, shouldPreventDefault } = extractClipboardFiles(event.clipboardData);
    if (!shouldPreventDefault || !files.length) return;
    const docFile = files.find((f) => !isHiddenFolderEntry(f) && !isImageFile(f) && f.size > 0);
    if (!docFile) return;
    event.preventDefault();
    setMode('document');
    selectFile(docFile);
  };

  const handleTranslateDocument = () => {
    setCopiedDoc(false);
    translateDocument({
      isOnTranslatorTab: () => useNavStore.getState().tab === 'translator',
    });
  };

  const handleDownloadOutput = async (out) => {
    if (!out?.id || downloadingId) return;
    setDownloadingId(out.id);
    setDocError('');
    try {
      await downloadOutputById(out.id, out.name);
    } catch (err) {
      setDocError(err?.response?.data?.error || err?.message || 'Download failed.');
    } finally {
      setDownloadingId('');
    }
  };

  const handleExportExtraFormat = async (format) => {
    if (!docResult || exportingDocFmt) return;
    const existing = docOutputs.find((item) => item.format === format);
    if (existing) {
      await handleDownloadOutput(existing);
      return;
    }
    setExportingDocFmt(format);
    setDocError('');
    try {
      const { data } = await translateApi.exportDocument({
        title: docResult.title,
        translatedText: docResult.translatedMarkdown || docResult.translatedText,
        blocks: docResult.blocks,
        sheets: docResult.sheets,
        format,
        targetLanguage: docResult.targetLanguage,
        sourceFileName: docResult.fileName,
      });
      const newFiles = data?.outputs || [];
      if (newFiles.length) {
        appendDocOutputs(newFiles);
        await downloadOutputById(newFiles[0].id, newFiles[0].name);
      }
    } catch (err) {
      setDocError(
        err?.response?.data?.error || err?.message || `Could not export ${format.toUpperCase()}.`,
      );
    } finally {
      setExportingDocFmt('');
    }
  };

  const engineBadge = () => {
    if (!engineStatus) {
      return { dot: 'bg-stone-400', label: checkingStatus ? 'Checking engine…' : 'Local Engine' };
    }
    const hwGpu = engineStatus.hardware?.adapterDetected;
    const hwMode = engineStatus.hardware?.acceleration?.mode;
    const hwLabel = hwMode === 'gpu' ? 'GPU' : hwMode === 'mixed' ? 'GPU + CPU' : hwGpu ? 'Auto GPU' : 'CPU';
    if (engineStatus.indictrans?.ready) {
      const rawDev = String(engineStatus.indictrans.device || 'cpu').toLowerCase();
      const devLabel =
        rawDev === 'cuda' || rawDev === 'mps'
          ? `GPU${engineStatus.indictrans.gpuName ? ` · ${engineStatus.indictrans.gpuName}` : ''}`
          : 'CPU';
      return { dot: 'bg-emerald-500', label: `IndicTrans2 · ${devLabel}` };
    }
    if (engineStatus.indictrans?.status === 'loading') {
      return {
        dot: 'bg-amber-400 animate-pulse',
        label: `IndicTrans2 Loading… (Ollama ${hwLabel})`,
      };
    }
    if (engineStatus.ollamaFallback) {
      return { dot: 'bg-indigo-500', label: `Local Ollama · ${hwLabel}` };
    }
    return { dot: 'bg-red-500', label: 'Translator Offline' };
  };

  const badge = engineBadge();
  const selectClasses =
    'ch-cosmic-input w-full appearance-none rounded-xl px-3 py-2 text-xs font-semibold ' +
    'cursor-pointer transition-colors disabled:opacity-50';

  const quickExportFormats = docResult?.sheets?.length
    ? ['xlsx', 'docx', 'pdf', 'csv', 'txt']
    : ['docx', 'pdf', 'pptx', 'txt', 'md', 'html'];

  return (
    <div
      onPaste={handleTranslatorPaste}
      className="h-full w-full overflow-y-auto px-4 py-5 sm:px-6 select-none"
    >
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-4 pb-8">
        {/* Header + Engine Status */}
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="flex items-center gap-2.5 text-xl font-bold tracking-tight text-[var(--text-primary)]">
              <span className="ch-brand-mark flex h-9 w-9 items-center justify-center rounded-xl">
                <Languages size={17} />
              </span>
              Translator
            </h1>
            <p className="mt-1 text-xs text-[var(--text-muted)]">
              Translate text or upload documents (PDF, Word, Excel, PowerPoint, CSV, TXT, MD, HTML) — 100% locally with IndicTrans2 &amp; Ollama.
            </p>
          </div>

          <div className="flex items-center gap-1.5">
            <span className="app-pill inline-flex items-center gap-2 rounded-full px-3 py-1.5 text-[11px] font-medium">
              <span className={`h-2 w-2 rounded-full ${badge.dot}`} />
              <span>{badge.label}</span>
            </span>
            <button
              type="button"
              onClick={fetchStatus}
              disabled={checkingStatus}
              title="Refresh translation engine status"
              aria-label="Refresh engine status"
              className="app-pill flex h-8 w-8 items-center justify-center rounded-full cursor-pointer disabled:opacity-50"
            >
              <RefreshCw size={13} className={checkingStatus ? 'animate-spin' : ''} />
            </button>
          </div>
        </div>

        {/* Mode Tabs: Document Translator vs Text Translator */}
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setMode('text')}
            className={`inline-flex items-center gap-2 rounded-full px-4 py-2 text-xs font-semibold cursor-pointer transition-all ${
              mode === 'text' ? 'ch-btn-gradient' : 'app-pill'
            }`}
          >
            <Languages size={14} />
            Text Translation
          </button>
          <button
            type="button"
            onClick={() => setMode('document')}
            className={`inline-flex items-center gap-2 rounded-full px-4 py-2 text-xs font-semibold cursor-pointer transition-all ${
              mode === 'document' ? 'ch-btn-gradient' : 'app-pill'
            }`}
          >
            <FileUp size={14} />
            Document Translation + Generate Doc
            {isTranslatingDoc && (
              <span className="h-2 w-2 animate-pulse rounded-full bg-emerald-400" />
            )}
          </button>
        </div>

        {/* Language Selector Bar */}
        <div className="ch-cosmic-card rounded-2xl p-4">
          <div className="flex flex-col gap-2.5 sm:flex-row sm:items-end">
            <div className="flex-1">
              <label
                htmlFor="translator-source"
                className="mb-1 block text-[10.5px] font-bold uppercase tracking-wider text-[var(--app-muted)]"
              >
                From
              </label>
              <select
                id="translator-source"
                value={sourceLanguage}
                onChange={(e) => setSourceLanguage(e.target.value)}
                disabled={isTranslatingText || isTranslatingDoc}
                className={selectClasses}
              >
                {SOURCE_LANGUAGES.map((lang) => (
                  <option key={lang.code} value={lang.code}>
                    {lang.label} · {lang.native}
                  </option>
                ))}
              </select>
            </div>

            <button
              type="button"
              onClick={swapLanguages}
              disabled={isTranslatingText || isTranslatingDoc || sourceLanguage === 'auto'}
              aria-label="Swap source and target languages"
              title={
                sourceLanguage === 'auto'
                  ? 'Select a specific source language to swap'
                  : 'Swap languages'
              }
              className="app-pill flex h-9 w-9 shrink-0 items-center justify-center self-center rounded-xl sm:self-end disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
            >
              <ArrowLeftRight size={14} />
            </button>

            <div className="flex-1">
              <label
                htmlFor="translator-target"
                className="mb-1 block text-[10.5px] font-bold uppercase tracking-wider text-[var(--app-muted)]"
              >
                To
              </label>
              <select
                id="translator-target"
                value={targetLanguage}
                onChange={(e) => setTargetLanguage(e.target.value)}
                disabled={isTranslatingText || isTranslatingDoc}
                className={selectClasses}
              >
                {LANGUAGES.map((lang) => (
                  <option key={lang.code} value={lang.code}>
                    {lang.label} · {lang.native}
                  </option>
                ))}
              </select>
            </div>

            {mode === 'document' && (
              <div className="flex-1">
                <label
                  htmlFor="translator-output-format"
                  className="mb-1 block text-[10.5px] font-bold uppercase tracking-wider text-[var(--app-muted)]"
                >
                  Generate Document As
                </label>
                <select
                  id="translator-output-format"
                  value={outputFormat}
                  onChange={(e) => setOutputFormat(e.target.value)}
                  disabled={isTranslatingDoc}
                  className={selectClasses}
                >
                  {OUTPUT_FORMATS.map((fmt) => (
                    <option key={fmt.id} value={fmt.id}>
                      {fmt.label}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>
        </div>

        {/* ==================== DOCUMENT TRANSLATOR MODE ==================== */}
        {mode === 'document' && (
          <div className="flex flex-col gap-4">
            {/* Upload / Drag-and-Drop Card */}
            <div
              onDragOver={(e) => {
                e.preventDefault();
                if (!isTranslatingDoc) setIsDragging(true);
              }}
              onDragLeave={() => setIsDragging(false)}
              onDrop={handleDocDrop}
              className={`rounded-2xl border-2 border-dashed p-6 text-center transition-all ${
                isDragging
                  ? 'border-[var(--app-accent)] bg-[var(--app-accent)]/10'
                  : 'border-[var(--app-border-strong)] bg-[var(--app-surface)] hover:border-[var(--app-accent)]/60'
              }`}
            >
              <input
                ref={docInputRef}
                type="file"
                accept={DOC_UPLOAD_ACCEPT}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = '';
                  if (file) selectFile(file);
                }}
                className="hidden"
              />

              {!selectedFile ? (
                <button
                  type="button"
                  onClick={() => docInputRef.current?.click()}
                  className="mx-auto flex flex-col items-center gap-2 cursor-pointer"
                >
                  <span
                    className="flex h-12 w-12 items-center justify-center rounded-2xl"
                    style={{ background: `${accent}1a`, color: accent }}
                  >
                    <UploadCloud size={24} />
                  </span>
                  <div className="text-sm font-semibold text-[var(--app-ink)]">
                    Drop any document here, or click to upload
                  </div>
                  <div className="text-[11px] text-[var(--app-muted)] max-w-lg">
                    Supports PDF (including scanned OCR), Word (.docx/.doc), Excel (.xlsx/.xls), PowerPoint (.pptx/.ppt), CSV, TSV, TXT, Markdown, RTF, HTML, XML, JSON &amp; YAML
                  </div>
                </button>
              ) : (
                <div className="flex flex-col items-center justify-between gap-3 sm:flex-row">
                  <div className="flex min-w-0 items-center gap-3 text-left">
                    <span
                      className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl"
                      style={{ background: `${accent}1a`, color: accent }}
                    >
                      <FileText size={20} />
                    </span>
                    <div className="min-w-0">
                      <div className="truncate text-sm font-semibold text-[var(--app-ink)]">
                        {selectedFile.name}
                      </div>
                      <div className="text-[11px] text-[var(--app-muted)]">
                        {formatBytes(selectedFile.size)} ·{' '}
                        {isTranslatingDoc
                          ? 'Translating in progress (safe to switch tabs)…'
                          : `Ready to translate & generate ${outputFormat === 'auto' ? 'matching document' : outputFormat.toUpperCase()}`}
                      </div>
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-2">
                    <button
                      type="button"
                      onClick={() => docInputRef.current?.click()}
                      disabled={isTranslatingDoc}
                      className="app-pill rounded-xl px-3 py-2 text-xs font-semibold cursor-pointer disabled:opacity-40"
                    >
                      Change file
                    </button>
                    <button
                      type="button"
                      onClick={clearFile}
                      disabled={isTranslatingDoc}
                      aria-label="Remove selected file"
                      className="app-pill flex h-8 w-8 items-center justify-center rounded-xl cursor-pointer disabled:opacity-40"
                    >
                      <X size={14} />
                    </button>
                    {isTranslatingDoc ? (
                      <button
                        type="button"
                        onClick={cancelDocumentTranslation}
                        className="inline-flex items-center gap-1.5 rounded-xl bg-red-500/90 px-4 py-2 text-xs font-bold keep-white shadow-sm hover:bg-red-500 cursor-pointer"
                      >
                        <X size={13} />
                        Cancel
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={handleTranslateDocument}
                        className="inline-flex items-center gap-1.5 rounded-xl px-4 py-2 text-xs font-bold keep-white shadow-md hover:brightness-110 transition-all cursor-pointer"
                        style={{ background: `linear-gradient(135deg, ${accent}, #6366f1)` }}
                      >
                        <Sparkles size={13} />
                        Translate &amp; Generate Doc
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* Live Progress Bar */}
            {isTranslatingDoc && docProgress && (
              <div className="glass-card rounded-2xl border border-[var(--app-border)] p-4 space-y-2">
                <div className="flex items-center justify-between text-xs">
                  <span className="flex items-center gap-2 font-semibold text-[var(--app-ink)]">
                    <Loader2 size={14} className="animate-spin text-[var(--app-accent)]" />
                    {docProgress.text}
                  </span>
                  <span className="font-mono text-[11px] font-semibold text-[var(--app-muted)]">
                    {docProgress.percent}%
                  </span>
                </div>
                <div className="h-2 w-full overflow-hidden rounded-full bg-[var(--app-surface-soft)]">
                  <div
                    className="h-full rounded-full transition-all duration-300"
                    style={{
                      width: `${Math.max(5, Math.min(100, docProgress.percent))}%`,
                      background: `linear-gradient(90deg, ${accent}, #6366f1)`,
                    }}
                  />
                </div>
              </div>
            )}

            {/* Document Error */}
            {docError && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-2xl border border-red-500/30 bg-red-500/10 p-3.5 text-xs text-red-600 dark:text-red-300"
              >
                <AlertCircle size={15} className="mt-0.5 shrink-0" />
                <span>{docError}</span>
              </div>
            )}

            {/* Document Result: Generated Downloadable Files + Translated Response Preview */}
            {docResult && (
              <div className="flex flex-col gap-4">
                <div className="glass-card rounded-2xl border border-[var(--app-border-strong)] p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-xs font-bold text-[var(--app-ink)]">
                      <CheckCircle2 size={16} className="text-emerald-500" />
                      Generated Translated Document{docOutputs.length > 1 ? 's' : ''}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--app-muted)]">
                      <span className="app-pill rounded-full px-2.5 py-0.5 font-medium">
                        {docResult.sourceLanguageLabel} → {docResult.targetLanguageLabel}
                      </span>
                      <span className="app-pill rounded-full px-2.5 py-0.5 font-medium">
                        {docResult.engine === 'indictrans2' || docResult.engine === 'indictrans2+qwen'
                          ? 'IndicTrans2'
                          : docResult.engine === 'ollama'
                            ? 'Local Ollama'
                            : 'Preserved'}
                      </span>
                      <span className="app-pill rounded-full px-2.5 py-0.5 font-mono">
                        {docResult.stats?.translatedChars?.toLocaleString() || 0} chars
                      </span>
                    </div>
                  </div>

                  {/* Downloadable File Cards */}
                  <div className="grid gap-2 sm:grid-cols-2">
                    {docOutputs.map((out) => {
                      const meta = FORMAT_META[out.format] || FORMAT_META.txt;
                      const Icon = meta.icon;
                      const busy = downloadingId === out.id;
                      return (
                        <button
                          key={out.id}
                          type="button"
                          onClick={() => handleDownloadOutput(out)}
                          disabled={Boolean(downloadingId)}
                          className="app-pill group flex items-center gap-3 rounded-xl px-3.5 py-3 text-left cursor-pointer disabled:opacity-60"
                        >
                          <span
                            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl"
                            style={{ backgroundColor: `${meta.color}1c`, color: meta.color }}
                          >
                            <Icon size={18} />
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="truncate text-xs font-semibold text-[var(--app-ink)]">
                              {out.name}
                            </div>
                            <div className="text-[10.5px] text-[var(--app-muted)]">
                              {meta.label} · {formatBytes(out.size)}
                            </div>
                          </div>
                          <span className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[var(--app-accent)] px-2.5 py-1.5 text-[11px] font-semibold keep-white shadow-sm group-hover:brightness-110">
                            {busy ? <Loader2 size={12} className="animate-spin" /> : <Download size={12} />}
                            {busy ? 'Saving…' : 'Download'}
                          </span>
                        </button>
                      );
                    })}
                  </div>

                  {/* 1-Click Export in Additional Formats */}
                  <div className="flex flex-wrap items-center gap-1.5 border-t border-[var(--app-border)] pt-2.5">
                    <span className="mr-1 text-[11px] font-medium text-[var(--app-muted)]">
                      Also download as:
                    </span>
                    {quickExportFormats.map((fmt) => {
                      const already = docOutputs.some((o) => o.format === fmt);
                      const busy = exportingDocFmt === fmt;
                      return (
                        <button
                          key={fmt}
                          type="button"
                          onClick={() => handleExportExtraFormat(fmt)}
                          disabled={Boolean(exportingDocFmt)}
                          className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-semibold cursor-pointer transition-all disabled:opacity-50 ${
                            already ? 'app-pill-active text-[var(--app-accent)]' : 'app-pill'
                          }`}
                        >
                          {busy ? (
                            <Loader2 size={11} className="animate-spin" />
                          ) : (
                            <Download size={11} />
                          )}
                          .{fmt.toUpperCase()}
                        </button>
                      );
                    })}
                  </div>

                  {docResult.warnings?.length > 0 && (
                    <div className="rounded-xl border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-700 dark:text-amber-300 space-y-1">
                      {docResult.warnings.map((w, i) => (
                        <div key={i}>• {w}</div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Translated Response Preview */}
                <div className="glass-card rounded-2xl border border-[var(--app-border)] p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--app-border)] pb-2.5">
                    <h3 className="text-xs font-bold uppercase tracking-wider text-[var(--app-muted)]">
                      Translated Response Preview
                    </h3>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => setPreviewMode('formatted')}
                        className={`rounded-full px-2.5 py-1 text-[11px] font-semibold cursor-pointer ${
                          previewMode === 'formatted' ? 'app-pill-active' : 'app-pill'
                        }`}
                      >
                        Formatted
                      </button>
                      <button
                        type="button"
                        onClick={() => setPreviewMode('plain')}
                        className={`rounded-full px-2.5 py-1 text-[11px] font-semibold cursor-pointer ${
                          previewMode === 'plain' ? 'app-pill-active' : 'app-pill'
                        }`}
                      >
                        Plain Text
                      </button>
                      <button
                        type="button"
                        onClick={async () => {
                          const ok = await copyText(
                            docResult.translatedText || docResult.translatedMarkdown || '',
                          );
                          if (ok) {
                            setCopiedDoc(true);
                            setTimeout(() => setCopiedDoc(false), 1800);
                          }
                        }}
                        className="app-pill inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-semibold cursor-pointer"
                      >
                        {copiedDoc ? (
                          <>
                            <Check size={11} className="text-emerald-500" />
                            Copied
                          </>
                        ) : (
                          <>
                            <Copy size={11} />
                            Copy
                          </>
                        )}
                      </button>
                    </div>
                  </div>

                  <div className="max-h-[420px] overflow-y-auto pr-1 text-[13px] leading-relaxed text-[var(--app-ink)] select-text">
                    {previewMode === 'formatted' ? (
                      <RichMessage
                        content={docResult.translatedMarkdown || docResult.translatedText || ''}
                        accent={accent}
                        animate={false}
                      />
                    ) : (
                      <pre className="whitespace-pre-wrap font-sans text-[13px] leading-relaxed">
                        {docResult.translatedText || docResult.translatedMarkdown || ''}
                      </pre>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        {/* ==================== TEXT TRANSLATOR MODE ==================== */}
        {mode === 'text' && (
          <div className="flex flex-col gap-4">
            <div className="grid gap-4 lg:grid-cols-12">
              <div className="grid gap-3 md:grid-cols-2 lg:col-span-9">
                <div className="ch-cosmic-card flex flex-col rounded-2xl p-4 space-y-2.5">
                  <div className="flex items-center justify-between">
                    <label
                      htmlFor="translator-input"
                      className="text-[10.5px] font-bold uppercase tracking-wider text-[var(--text-muted)]"
                    >
                      Source Text
                    </label>
                    <span
                      className={`font-mono text-[10.5px] ${
                        overTextLimit ? 'font-bold text-red-400' : 'text-[var(--text-muted)]'
                      }`}
                    >
                      {text.length.toLocaleString()} / {MAX_TEXT_CHARS.toLocaleString()}
                    </span>
                  </div>
                  <textarea
                    id="translator-input"
                    value={text}
                    onChange={(e) => setText(e.target.value)}
                    onKeyDown={(e) => {
                      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                        e.preventDefault();
                        handleTranslateText();
                      }
                    }}
                    rows={8}
                    placeholder="Enter text to translate… (Ctrl+Enter to translate)"
                    className="ch-cosmic-input w-full flex-1 resize-y rounded-xl p-3 text-xs leading-relaxed select-text"
                  />
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => setMode('document')}
                      className="app-pill inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-semibold cursor-pointer"
                    >
                      <UploadCloud size={13} />
                      Upload File
                    </button>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          clearText();
                          setCopiedText(false);
                        }}
                        disabled={isTranslatingText || (!text && !translation && !textError)}
                        className="app-pill inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-semibold disabled:opacity-40 cursor-pointer"
                      >
                        <Eraser size={12} />
                        Clear
                      </button>
                      <button
                        type="button"
                        onClick={handleTranslateText}
                        disabled={!canTranslateText}
                        className="ch-btn-gradient inline-flex items-center gap-1.5 rounded-full px-4 py-1.5 text-xs font-bold cursor-pointer"
                      >
                        {isTranslatingText ? (
                          <>
                            <Loader2 size={12} className="animate-spin" />
                            Translating…
                          </>
                        ) : (
                          <>
                            <Languages size={12} />
                            Translate
                          </>
                        )}
                      </button>
                    </div>
                  </div>
                </div>

                <div className="ch-cosmic-card flex flex-col rounded-2xl p-4 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[10.5px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
                      Translation Response
                    </span>
                    {translation && (
                      <button
                        type="button"
                        onClick={async () => {
                          const ok = await copyText(translation);
                          if (ok) {
                            setCopiedText(true);
                            setTimeout(() => setCopiedText(false), 1600);
                          }
                        }}
                        className="app-pill inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-semibold cursor-pointer"
                      >
                        {copiedText ? (
                          <>
                            <Check size={11} className="text-emerald-400" />
                            Copied
                          </>
                        ) : (
                          <>
                            <Copy size={11} />
                            Copy
                          </>
                        )}
                      </button>
                    )}
                  </div>

                  <div
                    aria-live="polite"
                    className="ch-cosmic-input min-h-[192px] flex-1 rounded-xl p-3 text-xs leading-relaxed whitespace-pre-wrap select-text overflow-y-auto"
                  >
                    {isTranslatingText ? (
                      <div className="flex h-full min-h-[168px] items-center justify-center gap-2 text-[var(--text-muted)]">
                        <Loader2 size={15} className="animate-spin text-[var(--accent-indigo-hover)]" />
                        <span>Translating locally…</span>
                      </div>
                    ) : translation ? (
                      translation
                    ) : (
                      <div className="flex h-full min-h-[168px] flex-col items-center justify-center text-center text-[var(--text-faint)]">
                        <Languages size={24} className="mb-1.5 opacity-60" />
                        <span className="text-xs font-medium">Translated text will appear here…</span>
                        <span className="mt-0.5 text-[11px]">
                          Enter text on the left and click Translate.
                        </span>
                      </div>
                    )}
                  </div>

                  {translation && (
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[11px] font-medium text-[var(--text-muted)]">
                          Export:
                        </span>
                        {TEXT_EXPORT_FORMATS.map((fmt) => (
                          <button
                            key={fmt.id}
                            type="button"
                            onClick={() => handleExportTextDoc(fmt.id)}
                            disabled={Boolean(exportingTextFmt)}
                            className="app-pill inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-semibold cursor-pointer disabled:opacity-50"
                          >
                            {exportingTextFmt === fmt.id ? (
                              <Loader2 size={11} className="animate-spin" />
                            ) : (
                              <Download size={11} />
                            )}
                            {fmt.label}
                          </button>
                        ))}
                      </div>
                      {textMeta?.engine && (
                        <span className="text-[10px] text-[var(--text-faint)]">
                          via{' '}
                          {textMeta.engine === 'indictrans2'
                            ? 'IndicTrans2'
                            : textMeta.engine === 'ollama'
                              ? 'Local Ollama'
                              : textMeta.engine}
                        </span>
                      )}
                    </div>
                  )}
                </div>
              </div>

              {/* Right Column: 3D Cosmic Multilingual Globe Visual */}
              <div className="hidden lg:flex lg:col-span-3 flex-col items-center justify-center ch-cosmic-card rounded-2xl p-4 text-center">
                <img
                  src={cosmicGlobe3d}
                  alt="Offline Multi-Language Translator Globe"
                  draggable={false}
                  className="ch-artwork-blend h-44 w-44 object-contain"
                />
                <div className="mt-2 text-xs font-bold text-[var(--text-primary)]">
                  6 Indian &amp; Global Scripts
                </div>
                <p className="mt-0.5 text-[10.5px] leading-snug text-[var(--text-muted)]">
                  English, Hindi, Tamil, Kannada, Telugu &amp; Malayalam — 100% offline.
                </p>
              </div>
            </div>

            {textError && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-2xl border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-600 dark:text-red-300"
              >
                <AlertCircle size={15} className="mt-0.5 shrink-0" />
                <span>{textError}</span>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
