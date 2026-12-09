import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  CheckCircle2,
  Database,
  FileSpreadsheet,
  FileText,
  Folder,
  FolderUp,
  Layers,
  Presentation,
  Search,
  Trash2,
  UploadCloud,
  X,
} from 'lucide-react';
import { useAppStore } from '../stores/useAppStore.js';
import { warnAboutSkippedUploads } from '../utils/uploadFeedback.js';
import { extractFilesFromDataTransfer, isHiddenFolderEntry } from '../utils/folderDrop.js';
import { formatBytes } from '../utils/attachments.js';
import cosmicFolder3d from '../assets/cosmic_folder_3d.jpg';

function getDocType(name = '') {
  const ext = String(name).split('.').pop()?.toLowerCase() || '';
  if (ext === 'pdf') return 'pdf';
  if (['doc', 'docx', 'rtf', 'odt'].includes(ext)) return 'word';
  if (['xls', 'xlsx', 'xlsm', 'csv', 'tsv'].includes(ext)) return 'excel';
  if (['ppt', 'pptx'].includes(ext)) return 'ppt';
  return 'other';
}

const FILE_BADGE_META = {
  pdf: {
    label: 'PDF',
    icon: FileText,
    cls: 'bg-rose-500/15 text-rose-400 border-rose-400/30',
  },
  word: {
    label: 'Word',
    icon: FileText,
    cls: 'bg-blue-500/15 text-blue-400 border-blue-400/30',
  },
  excel: {
    label: 'Excel',
    icon: FileSpreadsheet,
    cls: 'bg-emerald-500/15 text-emerald-400 border-emerald-400/30',
  },
  ppt: {
    label: 'Slides',
    icon: Presentation,
    cls: 'bg-amber-500/15 text-amber-400 border-amber-400/30',
  },
  other: {
    label: 'Doc',
    icon: FileText,
    cls: 'bg-indigo-500/15 text-indigo-300 border-indigo-400/30',
  },
};

function formatRelativeTime(iso) {
  if (!iso) return 'Indexed locally';
  const ts = new Date(iso).getTime();
  if (Number.isNaN(ts)) return 'Indexed locally';
  const diffMin = Math.max(1, Math.round((Date.now() - ts) / 60_000));
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.round(diffHr / 24);
  if (diffDay < 30) return `${diffDay}d ago`;
  return new Date(ts).toLocaleDateString();
}

/**
 * Cosmic Knowledge Library (RAG) Panel:
 * - 4 KPI cards (Total Docs, Chunks, Indexed %, Storage Size)
 * - Category filter tabs (All Documents, PDF, Word, Excel, Others) + Search & Sort
 * - Color-coded file list with Indexed status badges + 3D holographic folder dropzone
 */
export default function DocumentsPanel() {
  const documents = useAppStore((state) => state.documents);
  const isUploadingDocs = useAppStore((state) => state.isUploadingDocs);
  const uploadProgress = useAppStore((state) => state.uploadProgress);
  const uploadIndexing = useAppStore((state) => state.uploadIndexing);
  const fetchDocuments = useAppStore((state) => state.fetchDocuments);
  const uploadDocuments = useAppStore((state) => state.uploadDocuments);
  const deleteDocument = useAppStore((state) => state.deleteDocument);

  const fileInputRef = useRef(null);
  const libraryFolderRef = useRef(null);
  const [uploadError, setUploadError] = useState('');
  const [query, setQuery] = useState('');
  const [typeFilter, setTypeFilter] = useState('all');
  const [sortBy, setSortBy] = useState('newest');
  const [isDragging, setIsDragging] = useState(false);

  useEffect(() => {
    setUploadError('');
    fetchDocuments();
  }, [fetchDocuments]);

  useEffect(() => {
    const input = libraryFolderRef.current;
    if (!input) return;
    input.webkitdirectory = true;
    input.directory = true;
    input.setAttribute('webkitdirectory', '');
    input.setAttribute('directory', '');
    input.setAttribute('mozdirectory', '');
  }, []);

  const runUpload = async (files) => {
    setUploadError('');
    try {
      const result = await uploadDocuments(files);
      if (result) warnAboutSkippedUploads(result);
    } catch (err) {
      const detail =
        err?.response?.data?.error ||
        (err?.isAxiosError && (!err.response || err.response.status >= 500)
          ? 'Upload failed — cannot reach the local server. Make sure the backend is running and try again.'
          : err?.message || 'Upload failed. Please try again.');
      setUploadError(detail);
    }
  };

  const handleDragOver = (e) => {
    e.preventDefault();
    setIsDragging(true);
  };

  const handleDragLeave = () => setIsDragging(false);

  const handleDrop = async (e) => {
    e.preventDefault();
    setIsDragging(false);
    const { files } = await extractFilesFromDataTransfer(e.dataTransfer);
    const usable = files.filter((file) => !isHiddenFolderEntry(file));
    if (usable.length) {
      await runUpload(usable);
    }
  };

  const handleFileChange = async (e) => {
    const picked = Array.from(e.target.files || []).filter((file) => !isHiddenFolderEntry(file));
    e.target.value = '';
    if (picked.length) {
      await runUpload(picked);
    }
  };

  const stats = useMemo(() => {
    let totalBytes = 0;
    let totalChunks = 0;
    let indexedCount = 0;
    const byType = { pdf: 0, word: 0, excel: 0, other: 0 };

    for (const doc of documents) {
      totalBytes += Number(doc.size) || 0;
      const chunks = Number(doc.chunks) || 0;
      totalChunks += chunks;
      if (chunks > 0 || doc.rows > 0 || doc.status !== 'failed') indexedCount += 1;
      const t = getDocType(doc.name);
      if (t === 'pdf' || t === 'word' || t === 'excel') byType[t] += 1;
      else byType.other += 1;
    }

    const indexedPct = documents.length > 0 ? Math.round((indexedCount / documents.length) * 100) : 100;
    return {
      total: documents.length,
      totalBytes,
      totalChunks,
      indexedCount,
      indexedPct,
      byType,
    };
  }, [documents]);

  const filteredDocs = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = documents.filter((doc) => {
      if (typeFilter !== 'all') {
        const t = getDocType(doc.name);
        if (typeFilter === 'other') {
          if (t === 'pdf' || t === 'word' || t === 'excel') return false;
        } else if (t !== typeFilter) {
          return false;
        }
      }
      if (!q) return true;
      return `${doc.name || ''} ${doc.relativePath || ''} ${doc.folder || ''}`
        .toLowerCase()
        .includes(q);
    });

    const sorted = [...list];
    sorted.sort((a, b) => {
      if (sortBy === 'name') return (a.name || '').localeCompare(b.name || '');
      if (sortBy === 'size') return (Number(b.size) || 0) - (Number(a.size) || 0);
      const ta = new Date(a.createdAt || a.uploadedAt || 0).getTime();
      const tb = new Date(b.createdAt || b.uploadedAt || 0).getTime();
      return sortBy === 'oldest' ? ta - tb : tb - ta;
    });
    return sorted;
  }, [documents, query, typeFilter, sortBy]);

  const filterTabs = [
    { id: 'all', label: 'All Documents', count: stats.total },
    { id: 'pdf', label: 'PDF', count: stats.byType.pdf },
    { id: 'word', label: 'Word', count: stats.byType.word },
    { id: 'excel', label: 'Excel', count: stats.byType.excel },
    { id: 'other', label: 'Others', count: stats.byType.other },
  ];

  return (
    <div
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className="h-full w-full overflow-y-auto px-4 py-5 sm:px-6 select-none"
    >
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-5 pb-8">
        {/* Header + Primary Upload Buttons */}
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="text-xl font-bold tracking-tight text-[var(--text-primary)]">
              Knowledge Library
            </h1>
            <p className="mt-0.5 text-xs text-[var(--text-muted)]">
              Upload &amp; manage your documents for intelligent 100% local RAG search across every chat.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={fileInputRef}
              type="file"
              multiple
              onChange={handleFileChange}
              className="hidden"
            />
            <input
              ref={libraryFolderRef}
              type="file"
              webkitdirectory=""
              directory=""
              multiple
              onChange={handleFileChange}
              className="hidden"
            />
            <button
              type="button"
              onClick={() => libraryFolderRef.current?.click()}
              className="app-pill inline-flex h-9 items-center gap-1.5 rounded-full px-3.5 text-xs font-semibold cursor-pointer"
            >
              <FolderUp size={14} />
              <span>Upload Folder</span>
            </button>
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="ch-btn-gradient inline-flex h-9 items-center gap-1.5 rounded-full px-4 text-xs font-semibold cursor-pointer"
            >
              <UploadCloud size={14} />
              <span>Upload Documents</span>
            </button>
          </div>
        </div>

        {/* 4 Cosmic Glass KPI Cards */}
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <div className="ch-cosmic-card flex items-center gap-3 rounded-2xl p-4">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-blue-400/30 bg-blue-500/15 text-blue-400">
              <FileText size={18} />
            </span>
            <div>
              <div className="text-[11px] font-medium text-[var(--text-muted)]">Total Docs</div>
              <div className="text-xl font-extrabold tabular-nums text-[var(--text-primary)]">
                {stats.total}
              </div>
            </div>
          </div>

          <div className="ch-cosmic-card flex items-center gap-3 rounded-2xl p-4">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-violet-400/30 bg-violet-500/15 text-violet-400">
              <Layers size={18} />
            </span>
            <div>
              <div className="text-[11px] font-medium text-[var(--text-muted)]">Chunks</div>
              <div className="text-xl font-extrabold tabular-nums text-[var(--text-primary)]">
                {stats.totalChunks.toLocaleString()}
              </div>
            </div>
          </div>

          <div className="ch-cosmic-card flex items-center gap-3 rounded-2xl p-4">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-emerald-400/30 bg-emerald-500/15 text-emerald-400">
              <CheckCircle2 size={18} />
            </span>
            <div>
              <div className="text-[11px] font-medium text-[var(--text-muted)]">Indexed</div>
              <div className="flex items-baseline gap-1.5">
                <span className="text-xl font-extrabold tabular-nums text-[var(--text-primary)]">
                  {stats.indexedCount}
                </span>
                <span className="text-[10.5px] font-semibold text-emerald-400">
                  ({stats.indexedPct}%)
                </span>
              </div>
            </div>
          </div>

          <div className="ch-cosmic-card flex items-center gap-3 rounded-2xl p-4">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-amber-400/30 bg-amber-500/15 text-amber-400">
              <Database size={18} />
            </span>
            <div>
              <div className="text-[11px] font-medium text-[var(--text-muted)]">Size</div>
              <div className="text-xl font-extrabold tabular-nums text-[var(--text-primary)]">
                {stats.totalBytes > 0 ? formatBytes(stats.totalBytes) : '0 B'}
              </div>
            </div>
          </div>
        </div>

        {/* Indexing Progress Bar */}
        {isUploadingDocs && (
          <div className="ch-cosmic-card space-y-2 rounded-2xl p-4">
            <div className="flex justify-between text-xs font-semibold text-[var(--text-secondary)]">
              <span>
                {uploadProgress < 100
                  ? 'Uploading documents…'
                  : uploadIndexing?.total
                    ? `Indexing ${Math.min(uploadIndexing.completed, uploadIndexing.total)}/${uploadIndexing.total} files…`
                    : 'Indexing rows & semantic chunks…'}
              </span>
              <span className="tabular-nums text-[var(--accent-indigo-hover)]">{uploadProgress}%</span>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-[var(--bg-surface-subtle)]">
              <div
                className="h-full rounded-full transition-all duration-300"
                style={{
                  width: `${uploadProgress}%`,
                  background: 'var(--accent-gradient)',
                }}
              />
            </div>
          </div>
        )}

        {/* Upload Error */}
        {uploadError && (
          <div
            role="alert"
            className="flex items-start justify-between gap-2 rounded-2xl border border-red-500/30 bg-red-500/10 px-4 py-3 text-xs text-red-400"
          >
            <span>{uploadError}</span>
            <button
              type="button"
              onClick={() => setUploadError('')}
              aria-label="Dismiss upload error"
              className="shrink-0 rounded p-0.5 hover:bg-red-500/15 cursor-pointer"
            >
              <X size={14} />
            </button>
          </div>
        )}

        {/* Filter Tabs + Search & Sort */}
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-1.5" role="tablist" aria-label="Document types">
            {filterTabs.map((item) => {
              const active = typeFilter === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setTypeFilter(item.id)}
                  className={`inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-semibold transition-all cursor-pointer ${
                    active ? 'ch-btn-gradient' : 'app-pill'
                  }`}
                >
                  <span>{item.label}</span>
                  <span
                    className={`rounded-full px-1.5 text-[10px] tabular-nums ${
                      active ? 'bg-white/20 text-white' : 'text-[var(--text-muted)]'
                    }`}
                  >
                    {item.count}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <div className="relative min-w-[200px] flex-1">
              <Search
                size={14}
                className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-[var(--text-muted)]"
              />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search documents..."
                aria-label="Search documents"
                className="ch-cosmic-input h-9 w-full rounded-full pl-9 pr-8 text-xs"
              />
              {query && (
                <button
                  type="button"
                  onClick={() => setQuery('')}
                  aria-label="Clear search"
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  <X size={13} />
                </button>
              )}
            </div>

            <select
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value)}
              aria-label="Sort documents"
              className="ch-cosmic-input h-9 rounded-full px-3.5 text-xs font-medium cursor-pointer"
            >
              <option value="newest">Newest First</option>
              <option value="oldest">Oldest First</option>
              <option value="name">Name (A–Z)</option>
              <option value="size">Largest First</option>
            </select>
          </div>
        </div>

        {/* Main Split: Document Rows + 3D Holographic Folder Dropzone */}
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
          <div className="space-y-2 lg:col-span-8">
            {documents.length === 0 ? (
              <div className="ch-cosmic-card flex flex-col items-center justify-center rounded-2xl p-10 text-center">
                <FileText size={28} className="mb-2.5 text-[var(--accent-indigo-hover)] opacity-75" />
                <div className="text-sm font-bold text-[var(--text-primary)]">
                  No documents indexed yet
                </div>
                <p className="mt-1 max-w-sm text-xs text-[var(--text-muted)]">
                  Upload PDF, Word, Excel, PowerPoint, or entire folders to unlock private local RAG across all conversations.
                </p>
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="ch-btn-gradient mt-4 inline-flex items-center gap-1.5 rounded-full px-4 py-2 text-xs font-semibold cursor-pointer"
                >
                  <UploadCloud size={14} />
                  Upload Your First Document
                </button>
              </div>
            ) : filteredDocs.length === 0 ? (
              <div className="ch-cosmic-card flex flex-col items-center justify-center rounded-2xl p-8 text-center">
                <Search size={24} className="mb-2 text-[var(--text-muted)]" />
                <div className="text-sm font-semibold text-[var(--text-primary)]">
                  No matching documents
                </div>
                <p className="mt-1 text-xs text-[var(--text-muted)]">
                  Try a different filename, folder, or type filter.
                </p>
              </div>
            ) : (
              filteredDocs.map((doc) => {
                const docType = getDocType(doc.name);
                const meta = FILE_BADGE_META[docType] || FILE_BADGE_META.other;
                const Icon = meta.icon;
                return (
                  <div
                    key={doc.id}
                    className="ch-cosmic-card ch-cosmic-card-interactive flex items-center justify-between gap-3 rounded-2xl p-3.5"
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      <span
                        className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border ${meta.cls}`}
                      >
                        <Icon size={18} />
                      </span>
                      <div className="min-w-0">
                        <div
                          className="truncate text-[13px] font-bold text-[var(--text-primary)]"
                          title={doc.relativePath || doc.name}
                        >
                          {doc.name}
                        </div>
                        <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                          {doc.folder && (
                            <span className="inline-flex items-center gap-1 font-medium text-amber-400">
                              <Folder size={10.5} />
                              {doc.folder}
                            </span>
                          )}
                          <span>{formatRelativeTime(doc.createdAt || doc.uploadedAt)}</span>
                          <span>&bull;</span>
                          <span>{doc.size ? formatBytes(doc.size) : 'Size N/A'}</span>
                          <span>&bull;</span>
                          <span>
                            {doc.chunks || 0} chunks
                            {doc.rows
                              ? ` · ${doc.rows} rows${doc.sheets > 1 ? ` (${doc.sheets} sheets)` : ''}`
                              : ''}
                          </span>
                        </div>
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                      <span className="hidden sm:inline-flex items-center gap-1 rounded-full border border-emerald-400/30 bg-emerald-500/15 px-2.5 py-0.5 text-[10.5px] font-semibold text-emerald-400">
                        <CheckCircle2 size={11} />
                        Indexed
                      </span>
                      <button
                        type="button"
                        onClick={() => deleteDocument(doc.id)}
                        className="rounded-xl p-1.5 text-[var(--text-muted)] hover:bg-red-500/15 hover:text-[var(--status-danger)] transition-colors cursor-pointer"
                        title="Remove document index"
                        aria-label={`Remove ${doc.name}`}
                      >
                        <Trash2 size={15} />
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>

          {/* Right Column: 3D Holographic Folder Dropzone */}
          <div className="lg:col-span-4">
            <div
              onClick={() => fileInputRef.current?.click()}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  fileInputRef.current?.click();
                }
              }}
              className={`ch-cosmic-card flex flex-col items-center justify-center rounded-2xl border-2 border-dashed p-5 text-center transition-all cursor-pointer ${
                isDragging
                  ? 'border-[var(--accent-indigo-hover)] bg-[var(--accent-indigo-soft)] scale-[1.01]'
                  : 'border-[var(--border-default)] hover:border-[var(--border-strong)]'
              }`}
            >
              <img
                src={cosmicFolder3d}
                alt="3D Knowledge Library Folder"
                draggable={false}
                className="ch-artwork-blend mb-3 h-40 w-40 object-contain"
              />
              <div className="text-xs font-bold text-[var(--text-primary)]">
                Drag &amp; Drop Files or Folders
              </div>
              <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-muted)]">
                PDF, DOCX, PPTX, XLSX, CSV, TXT, MD, JSON, HTML (up to 100MB) &bull; ZIP/RAR (up to 512MB)
              </p>
              <span className="mt-3 inline-flex items-center gap-1.5 rounded-full bg-[var(--accent-indigo-soft)] px-3.5 py-1.5 text-[11px] font-semibold text-[var(--accent-indigo-hover)]">
                <UploadCloud size={13} />
                Browse Files
              </span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
