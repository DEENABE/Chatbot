import React, { Suspense, useEffect, useRef } from 'react';
import { useAppStore } from '../stores/useAppStore.js';
import Welcome from './Welcome.jsx';
import MessageList from './MessageList.jsx';
import { FileText, Folder, Trash2, UploadCloud } from 'lucide-react';
import { warnAboutSkippedUploads } from '../utils/uploadFeedback.js';
import { extractFilesFromDataTransfer, isHiddenFolderEntry } from '../utils/folderDrop.js';

const MemoryPanel = React.lazy(() => import('../memory/MemoryPanel.jsx'));
const SystemMonitor = React.lazy(() => import('../dashboard/SystemMonitor.jsx'));
const AppPermissionsPanel = React.lazy(() => import('../apps/AppPermissionsPanel.jsx'));
const TranslatorPanel = React.lazy(() => import('../translator/TranslatorPanel.jsx'));
const WorkspacePanel = React.lazy(() => import('../workspace/WorkspacePanel.jsx'));

export default function ChatArea({ activeTab }) {
  const activeChatId = useAppStore((state) => state.activeChatId);
  const activeMessages = useAppStore((state) => state.activeMessages);
  const sendMessage = useAppStore((state) => state.sendMessage);

  const documents = useAppStore((state) => state.documents);
  const isUploadingDocs = useAppStore((state) => state.isUploadingDocs);
  const uploadProgress = useAppStore((state) => state.uploadProgress);
  const uploadIndexing = useAppStore((state) => state.uploadIndexing);
  const fetchDocuments = useAppStore((state) => state.fetchDocuments);
  const uploadDocuments = useAppStore((state) => state.uploadDocuments);
  const deleteDocument = useAppStore((state) => state.deleteDocument);
  const settings = useAppStore((state) => state.settings);

  const libraryFolderRef = useRef(null);

  useEffect(() => {
    if (activeTab === 'documents') {
      fetchDocuments();
    }
  }, [activeTab, fetchDocuments]);

  useEffect(() => {
    const input = libraryFolderRef.current;
    if (!input) return;
    input.webkitdirectory = true;
    input.directory = true;
    input.setAttribute('webkitdirectory', '');
    input.setAttribute('directory', '');
    input.setAttribute('mozdirectory', '');
  }, [activeTab]);

  // Handle document & folder drag & drop (recursively traverses dropped folders)
  const handleDragOver = (e) => {
    e.preventDefault();
  };

  const handleDrop = async (e) => {
    e.preventDefault();
    const { files } = await extractFilesFromDataTransfer(e.dataTransfer);
    const usable = files.filter((file) => !isHiddenFolderEntry(file));
    if (usable.length) {
      const result = await uploadDocuments(usable);
      warnAboutSkippedUploads(result);
    }
  };

  const handleFileChange = async (e) => {
    const picked = Array.from(e.target.files || []).filter((file) => !isHiddenFolderEntry(file));
    e.target.value = '';
    if (picked.length) {
      const result = await uploadDocuments(picked);
      warnAboutSkippedUploads(result);
    }
  };

  const accent = settings.accentColor || '#3b82f6';

  if (activeTab === 'documents') {
    return (
      <div
        onDragOver={handleDragOver}
        onDrop={handleDrop}
        className="w-full h-full flex flex-col p-4 overflow-y-auto select-none"
      >
        <div className="mx-auto max-w-2xl w-full flex-1 flex flex-col space-y-4">
          <div>
            <h2 className="text-sm font-bold text-stone-200">Local Knowledge Base</h2>
            <p className="text-[10px] text-stone-500 mt-0.5">
              Upload Excel, CSV, PDF, Word, PowerPoint, text files, ZIP/RAR archives or a whole
              folder, then ask questions in chat — e.g. "Ravi details enna?" or "Chennai la ethana
              per irukaanga?". Spreadsheet rows are indexed exactly.
            </p>
          </div>

          {/* Drag & Drop Area */}
          <label className="border border-dashed border-white/[0.08] bg-[#09090a]/30 rounded-2xl p-6 flex flex-col items-center justify-center cursor-pointer hover:bg-white/[0.02] hover:border-white/15 transition-all text-center">
            <input type="file" multiple onChange={handleFileChange} className="hidden" />
            <UploadCloud size={28} className="mb-2" style={{ color: accent }} />
            <span className="text-xs font-semibold text-stone-300">
              Drag & Drop files or folders here, or click to browse
            </span>
            <span className="text-[9px] text-stone-600 mt-1">
              Supports PDF, DOCX, PPTX, XLSX, CSV, TXT, MD, JSON, HTML up to 100MB · ZIP/RAR up to
              512MB
            </span>
          </label>

          {/* Folder upload — every supported file inside is indexed */}
          <label
            className="flex items-center justify-center gap-2 rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2 text-xs font-semibold text-stone-300 cursor-pointer hover:bg-white/[0.04] transition-all"
            title="Index every supported file in a folder"
          >
            <input
              ref={libraryFolderRef}
              type="file"
              webkitdirectory=""
              directory=""
              multiple
              onChange={handleFileChange}
              className="hidden"
            />
            <UploadCloud size={14} style={{ color: accent }} />
            Upload a whole folder
          </label>

          {/* Uploading progress */}
          {isUploadingDocs && (
            <div className="border border-white/[0.05] bg-white/[0.02] rounded-xl p-3.5 space-y-1.5 animate-pulse">
              <div className="flex justify-between text-[10px] font-semibold text-stone-400">
                <span>
                  {uploadProgress < 100
                    ? 'Uploading documents...'
                    : uploadIndexing?.total
                      ? `Indexing ${Math.min(uploadIndexing.completed, uploadIndexing.total)}/${uploadIndexing.total} files...`
                      : 'Indexing rows & text (large files take a moment)...'}
                </span>
                <span>{uploadProgress}%</span>
              </div>
              <div className="w-full h-1 bg-white/5 rounded-full overflow-hidden">
                <div
                  className="h-full transition-all duration-300"
                  style={{
                    width: `${uploadProgress}%`,
                    backgroundColor: accent,
                  }}
                />
              </div>
            </div>
          )}

          {/* Documents catalog list */}
          <div className="flex-1 flex flex-col min-h-0 space-y-2">
            <h3 className="text-[10px] font-bold uppercase tracking-wider text-stone-600 mb-1">
              Indexed Files ({documents.length})
            </h3>
            {documents.length === 0 ? (
              <div className="flex-1 flex flex-col items-center justify-center border border-white/[0.04] bg-[#121214]/25 rounded-2xl p-8 text-center">
                <FileText size={24} className="text-stone-700 mb-2" />
                <div className="text-xs font-medium text-stone-500">No documents indexed</div>
                <div className="text-[10px] text-stone-600 mt-0.5">
                  Upload a document to unlock private semantic RAG queries.
                </div>
              </div>
            ) : (
              <div className="space-y-1.5 overflow-y-auto max-h-[320px] pr-1">
                {documents.map((doc) => (
                  <div
                    key={doc.id}
                    className="flex items-center justify-between border border-white/[0.04] bg-white/[0.01] rounded-xl p-2.5 hover:bg-white/[0.02] transition-colors"
                  >
                    <div className="flex items-center gap-2 overflow-hidden mr-2">
                      <FileText size={15} style={{ color: accent }} className="shrink-0" />
                      <div className="min-w-0">
                        <div
                          className="truncate text-xs font-semibold text-stone-300"
                          title={doc.relativePath || doc.name}
                        >
                          {doc.name}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 text-[9px] text-stone-600 mt-0.5">
                          {doc.folder && (
                            <span className="inline-flex items-center gap-0.5 text-indigo-400/90">
                              <Folder size={9} />
                              {doc.folder}
                            </span>
                          )}
                          <span>
                            {doc.size ? `${Math.round(doc.size / 1024)} KB` : 'Size N/A'} ·{' '}
                            {doc.chunks || '0'} chunks
                            {doc.rows
                              ? ` · ${doc.rows} rows${doc.sheets > 1 ? ` in ${doc.sheets} sheets` : ''}`
                              : ''}
                          </span>
                        </div>
                      </div>
                    </div>
                    <button
                      onClick={() => deleteDocument(doc.id)}
                      className="rounded-lg p-1.5 text-stone-600 hover:bg-red-500/10 hover:text-red-400 transition-all cursor-pointer"
                      title="Remove document index"
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  if (activeTab === 'memories') {
    return (
      <Suspense fallback={null}>
        <MemoryPanel />
      </Suspense>
    );
  }

  if (activeTab === 'workspace') {
    return (
      <Suspense fallback={null}>
        <WorkspacePanel />
      </Suspense>
    );
  }

  if (activeTab === 'apps') {
    return (
      <Suspense fallback={null}>
        <AppPermissionsPanel />
      </Suspense>
    );
  }

  if (activeTab === 'diagnostics') {
    return (
      <Suspense fallback={null}>
        <SystemMonitor />
      </Suspense>
    );
  }

  if (activeTab === 'translator') {
    return (
      <Suspense fallback={null}>
        <TranslatorPanel />
      </Suspense>
    );
  }

  // Fallback to chat messaging list
  return activeChatId || activeMessages.length > 0 ? (
    <MessageList />
  ) : (
    <Welcome onPrompt={(promptText) => sendMessage(promptText)} />
  );
}
