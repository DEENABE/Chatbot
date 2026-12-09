import React, { Suspense, useState, useRef, useEffect } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
  ArrowUp,
  Camera,
  Crop,
  FileText,
  FileUp,
  FolderUp,
  Image as ImageIcon,
  Mic,
  Monitor,
  Plus,
  Square,
  Video,
  Wrench,
  X,
} from 'lucide-react';
import { useAppStore } from '../stores/useAppStore.js';
import { useNavStore } from '../stores/useNavStore.js';

const VoiceRecorder = React.lazy(() => import('../voice/VoiceRecorder.jsx'));
const ScreenRecorder = React.lazy(() => import('../screen/ScreenRecorder.jsx'));
import {
  ATTACHMENT_ACCEPT,
  MAX_ATTACHMENTS,
  formatBytes,
  validateAttachment,
} from '../utils/attachments.js';
import {
  extractFilesFromDataTransfer,
  getFileRelativePath,
  isHiddenFolderEntry,
} from '../utils/folderDrop.js';
import { extractClipboardFiles, isImageFile } from '../utils/clipboardFiles.js';

export default function InputArea({ variant = 'dock' }) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [showCameraPreview, setShowCameraPreview] = useState(false);
  const [showVoicePanel, setShowVoicePanel] = useState(false);
  // Desktop app: screen recorder drawer and the voice feed (microphone or system audio).
  const [showVideoPanel, setShowVideoPanel] = useState(false);
  const [audioSource, setAudioSource] = useState('mic');
  const [uploadError, setUploadError] = useState('');
  const [uploadNotice, setUploadNotice] = useState('');
  const [sendQueued, setSendQueued] = useState(false);
  const sendQueuedRef = useRef(false);

  const menuRef = useRef(null);
  const videoRef = useRef(null);
  const streamRef = useRef(null);
  const textareaRef = useRef(null);
  const fileInputRef = useRef(null);
  const folderInputRef = useRef(null);

  const isGenerating = useAppStore((state) => state.isGenerating);
  const sendMessage = useAppStore((state) => state.sendMessage);
  const stopGeneration = useAppStore((state) => state.stopGeneration);
  const stageAttachments = useAppStore((state) => state.stageAttachments);
  const pendingAttachments = useAppStore((state) => state.pendingAttachments);
  const removeAttachment = useAppStore((state) => state.removeAttachment);
  const consumeAttachments = useAppStore((state) => state.consumeAttachments);
  const inputText = useAppStore((state) => state.inputText);
  const setInputText = useAppStore((state) => state.setInputText);
  const transcriptWidth = useAppStore((state) => state.transcriptWidth);
  const pendingScreenCapture = useAppStore((state) => state.pendingScreenCapture);
  const setPendingScreenCapture = useAppStore((state) => state.setPendingScreenCapture);
  const setOcrScreenshot = useAppStore((state) => state.setOcrScreenshot);
  const clipboardToastText = useAppStore((state) => state.clipboardToastText);
  const showClipboardToast = useAppStore((state) => state.showClipboardToast);
  const autoRepairMode = useAppStore((state) => state.autoRepairMode);
  const toggleAutoRepair = useAppStore((state) => state.toggleAutoRepair);
  const bubbleAction = useAppStore((state) => state.bubbleAction);
  const setBubbleAction = useAppStore((state) => state.setBubbleAction);
  const setNavTab = useNavStore((state) => state.setTab);
  const isElectron = window.electronAPI !== undefined;

  // Quick actions from the floating bubble open the voice or screen-recorder drawer.
  useEffect(() => {
    if (bubbleAction === 'voice') {
      setShowVoicePanel(true);
      setShowVideoPanel(false);
      setBubbleAction(null);
    } else if (bubbleAction === 'record') {
      setShowVideoPanel(true);
      setShowVoicePanel(false);
      setBubbleAction(null);
    }
  }, [bubbleAction, setBubbleAction]);

  const handleCaptureScreen = async () => {
    setMenuOpen(false);
    if (!isElectron) return;
    try {
      const data = await window.electronAPI.captureScreen();
      setPendingScreenCapture(data);
    } catch (err) {
      console.error('Failed screen capture:', err);
    }
  };

  const handleCaptureOcr = async () => {
    setMenuOpen(false);
    if (!isElectron) return;
    try {
      const data = await window.electronAPI.captureScreen();
      if (data && data.image) setOcrScreenshot(data.image);
    } catch (err) {
      console.error('Failed OCR screen capture:', err);
    }
  };

  useEffect(() => {
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
      textareaRef.current.style.height = `${Math.min(150, textareaRef.current.scrollHeight)}px`;
    }
  }, [inputText]);

  // Imperatively ensure folder selection attributes are set on the DOM element across React/browser versions.
  useEffect(() => {
    const input = folderInputRef.current;
    if (!input) return;
    input.webkitdirectory = true;
    input.directory = true;
    input.setAttribute('webkitdirectory', '');
    input.setAttribute('directory', '');
    input.setAttribute('mozdirectory', '');
  }, []);

  useEffect(() => {
    if (!menuOpen) return undefined;
    const onDown = (event) => {
      if (menuRef.current && !menuRef.current.contains(event.target)) setMenuOpen(false);
    };
    const onKey = (event) => event.key === 'Escape' && setMenuOpen(false);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [menuOpen]);

  const startCamera = async () => {
    setMenuOpen(false);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { width: 480, height: 360 },
      });
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
      }
      setShowCameraPreview(true);
    } catch (err) {
      setUploadError('Camera access failed: ' + err.message);
    }
  };

  const stopCamera = () => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    }
    setShowCameraPreview(false);
  };

  const capturePhoto = () => {
    if (videoRef.current) {
      const canvas = document.createElement('canvas');
      canvas.width = 640;
      canvas.height = 480;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.drawImage(videoRef.current, 0, 0, canvas.width, canvas.height);
        const dataUrl = canvas.toDataURL('image/png');
        setPendingScreenCapture({ image: dataUrl, windows: [] });
      }
      stopCamera();
    }
  };

  const hasNewInput = !!inputText.trim() || !!pendingScreenCapture || pendingAttachments.length > 0;
  const showStop = isGenerating && !hasNewInput;
  const hasFailedUpload = pendingAttachments.some((entry) => entry.status === 'error');

  useEffect(() => {
    if (uploadError && !hasFailedUpload && !sendQueued) {
      const timer = setTimeout(() => setUploadError(''), 5500);
      return () => clearTimeout(timer);
    }
  }, [uploadError, hasFailedUpload, sendQueued]);

  useEffect(() => {
    if (uploadNotice) {
      const timer = setTimeout(() => setUploadNotice(''), 4500);
      return () => clearTimeout(timer);
    }
  }, [uploadNotice]);

  useEffect(() => {
    if (!hasFailedUpload) {
      setUploadError((current) => (/remove it and send again/i.test(current) ? '' : current));
    }
  }, [hasFailedUpload]);

  const waitForUploads = () =>
    new Promise((resolve) => {
      if (!useAppStore.getState().isUploadingAttachments) return resolve();
      const unsubscribe = useAppStore.subscribe((state) => {
        if (!state.isUploadingAttachments) {
          unsubscribe();
          resolve();
        }
      });
    });

  const handleSend = async () => {
    if (!hasNewInput && !isGenerating) return;
    if (isGenerating && !hasNewInput) {
      stopGeneration();
      return;
    }
    if (sendQueuedRef.current) return;
    if (useAppStore.getState().isUploadingAttachments) {
      sendQueuedRef.current = true;
      setSendQueued(true);
      setUploadError('');
      try {
        await waitForUploads();
      } finally {
        sendQueuedRef.current = false;
        setSendQueued(false);
      }
    }
    const fresh = useAppStore.getState();
    const failed = fresh.pendingAttachments.find((entry) => entry.status !== 'ready');
    if (failed) {
      setUploadError(
        `${failed.name}: ${failed.error || 'could not be uploaded'} — remove it and send again.`,
      );
      return;
    }
    setUploadError('');
    setUploadNotice('');
    const typed = fresh.inputText.trim();
    const screenCapture = fresh.pendingScreenCapture;
    if (!typed && !screenCapture && !fresh.pendingAttachments.length) return;
    const attachments = consumeAttachments();
    const onlyImages =
      attachments.length > 0 &&
      attachments.every((a) => a.mediaType === 'image' || a.kind === 'image');
    const content =
      typed ||
      (onlyImages
        ? 'Describe and analyze the attached image.'
        : attachments.length
          ? 'Summarize the attached documents.'
          : '');
    setInputText('');
    const capture = screenCapture ? { ...screenCapture } : undefined;
    setPendingScreenCapture(null);

    await sendMessage(content, capture, null, attachments);
  };

  const handleKeyDown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  const handleUploadFiles = async (fileList, { fromFolder = false, fromPaste = false } = {}) => {
    const all = Array.from(fileList || []);
    if (!all.length) return;
    setUploadError('');
    setUploadNotice('');

    const hasNestedPaths = fromFolder || all.some((file) => getFileRelativePath(file).includes('/'));

    if (hasNestedPaths) {
      const valid = [];
      let skipped = 0;
      for (const file of all) {
        if (isHiddenFolderEntry(file)) {
          skipped++;
          continue;
        }
        if (validateAttachment(file)) {
          skipped++;
          continue;
        }
        valid.push(file);
      }
      if (!valid.length) {
        setUploadError(
          'No supported document or image files were found inside that folder (supports PDF, Word, Excel, PowerPoint, CSV, TXT, RTF, JSON, Markdown, HTML, Images).',
        );
        return;
      }
      const firstRel = getFileRelativePath(valid[0]) || getFileRelativePath(all[0]);
      const folderName = firstRel.split('/')[0] || 'folder';
      const available = Math.max(0, MAX_ATTACHMENTS - useAppStore.getState().pendingAttachments.length);
      if (available <= 0) {
        setUploadError(`You already have ${MAX_ATTACHMENTS} files attached. Remove one or upload larger folders in Library.`);
        return;
      }
      const batch = valid.slice(0, available);
      const cappedCount = valid.length - batch.length;
      try {
        await stageAttachments(batch);
        const notes = [];
        if (skipped > 0) notes.push(`${skipped} unsupported skipped`);
        if (cappedCount > 0)
          notes.push(`${cappedCount} more not attached — chat limit is ${MAX_ATTACHMENTS}; use Library for larger folders`);
        setUploadNotice(
          `Attached ${batch.length} file${batch.length === 1 ? '' : 's'} from "${folderName}"${
            notes.length ? ` (${notes.join('; ')})` : ''
          }.`,
        );
      } catch (err) {
        setUploadError(err.message || 'Folder files could not be uploaded.');
      }
      return;
    }

    try {
      await stageAttachments(all);
      if (fromPaste) {
        const imgCount = all.filter((f) => isImageFile(f)).length;
        const label =
          imgCount === all.length
            ? `image${all.length === 1 ? '' : 's'}`
            : `file${all.length === 1 ? '' : 's'}`;
        setUploadNotice(`Pasted ${all.length} ${label} — ready to send.`);
      }
    } catch (err) {
      setUploadError(err.message || 'Files could not be uploaded.');
    }
  };

  const handleClipboardPaste = async (event) => {
    const { files, shouldPreventDefault } = extractClipboardFiles(event.clipboardData);
    if (!shouldPreventDefault || !files.length) return;
    event.preventDefault();
    await handleUploadFiles(files, { fromPaste: true });
    textareaRef.current?.focus();
  };

  // Allow Ctrl+V of screenshots/images/files anywhere on the chat screen (unless typing in another input).
  useEffect(() => {
    const onWindowPaste = (event) => {
      const target = event.target;
      if (target === textareaRef.current) return;
      if (
        target instanceof HTMLElement &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      const { files, shouldPreventDefault } = extractClipboardFiles(event.clipboardData);
      if (!shouldPreventDefault || !files.length) return;
      event.preventDefault();
      handleUploadFiles(files, { fromPaste: true });
      textareaRef.current?.focus();
    };
    window.addEventListener('paste', onWindowPaste);
    return () => window.removeEventListener('paste', onWindowPaste);
  }, []);

  const handleTranscriptionSuccess = (text) => {
    const current = useAppStore.getState().inputText || '';
    setInputText(current + (current && text ? ' ' : '') + text);
    setShowVoicePanel(false);
  };

  const isHero = variant === 'hero';
  const composerWidthClass =
    transcriptWidth === 'wide'
      ? isHero
        ? 'max-w-5xl'
        : 'max-w-[min(1400px,100%)] sm:px-4'
      : transcriptWidth === 'narrow'
        ? 'max-w-xl'
        : isHero
          ? 'max-w-[720px]'
          : 'max-w-[780px]';

  return (
    <div className={isHero ? 'w-full' : 'relative z-10 shrink-0 px-3 pb-3 pt-1 sm:px-5 sm:pb-4'}>
      <div className={`mx-auto flex w-full flex-col gap-2 transition-[max-width] duration-200 ease-out ${composerWidthClass}`}>
        {/* Hidden File & Folder Inputs */}
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept={ATTACHMENT_ACCEPT}
          onChange={(e) => {
            const picked = Array.from(e.target.files || []);
            e.target.value = '';
            handleUploadFiles(picked, { fromFolder: false });
          }}
          className="hidden"
        />
        <input
          ref={folderInputRef}
          type="file"
          webkitdirectory=""
          directory=""
          multiple
          onChange={(e) => {
            const picked = Array.from(e.target.files || []);
            e.target.value = '';
            handleUploadFiles(picked, { fromFolder: true });
          }}
          className="hidden"
        />

        {/* Desktop app: text copied anywhere on the PC can be explained in one click */}
        <AnimatePresence>
          {clipboardToastText && (
            <motion.div
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 10 }}
              className="app-popover flex items-center justify-between gap-3 rounded-2xl p-3 text-xs"
            >
              <div className="min-w-0 flex-1">
                <span className="block text-[9px] font-bold uppercase tracking-wider text-[var(--app-muted)]">
                  Clipboard Text Detected
                </span>
                <p className="mt-0.5 truncate text-[11px] text-[var(--app-ink-2)]">"{clipboardToastText}"</p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setInputText(`Explain this clipboard content:\n\n${clipboardToastText}`);
                    showClipboardToast(null);
                  }}
                  className="rounded-xl bg-[#4f6ef7] px-2.5 py-1 text-[10.5px] font-semibold keep-white shadow-md transition-all hover:brightness-110 cursor-pointer"
                >
                  Explain with AI
                </button>
                <button
                  type="button"
                  onClick={() => showClipboardToast(null)}
                  aria-label="Dismiss clipboard suggestion"
                  className="rounded-lg p-1 text-[var(--app-muted)] hover:bg-[var(--app-surface-hover)] hover:text-[var(--app-ink)] cursor-pointer"
                >
                  <X size={12} />
                </button>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Voice recorder / screen recorder drawers */}
        <AnimatePresence mode="wait">
          {showVoicePanel && (
            <motion.div
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: 'auto', opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              className="overflow-hidden"
            >
              {isElectron && (
                <div className="mb-1.5 flex justify-end">
                  <label className="app-pill inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[10.5px]">
                    <span className="text-[var(--app-muted)]">Listen to</span>
                    <select
                      value={audioSource}
                      onChange={(e) => setAudioSource(e.target.value)}
                      className="cursor-pointer bg-transparent font-semibold outline-none"
                      title="Choose Voice recording feed"
                    >
                      <option value="mic">Microphone</option>
                      <option value="system">System audio</option>
                    </select>
                  </label>
                </div>
              )}
              <Suspense fallback={null}>
                <VoiceRecorder audioSource={audioSource} onTranscription={handleTranscriptionSuccess} />
              </Suspense>
            </motion.div>
          )}

          {showVideoPanel && (
            <motion.div
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: 320, opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              style={{ maxHeight: '40vh' }}
              className="app-popover overflow-y-auto overflow-x-hidden rounded-2xl"
            >
              <Suspense fallback={null}>
                <ScreenRecorder onClose={() => setShowVideoPanel(false)} />
              </Suspense>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Main Floating Pill Composer */}
        <div
          onDragOver={(event) => {
            if (event.dataTransfer.types.includes('Files')) event.preventDefault();
          }}
          onDrop={async (event) => {
            if (!event.dataTransfer?.items?.length && !event.dataTransfer?.files?.length) return;
            event.preventDefault();
            const { files, hasDirectory } = await extractFilesFromDataTransfer(event.dataTransfer);
            if (!files.length) {
              setUploadError(
                hasDirectory
                  ? 'No files were found inside that folder.'
                  : 'No readable files were detected.',
              );
              return;
            }
            await handleUploadFiles(files, { fromFolder: hasDirectory });
          }}
          className="app-composer relative rounded-[26px] px-2.5 py-2 transition-all duration-200"
        >
          {/* Pending Attachments Tray */}
          {pendingAttachments.length > 0 && (
            <div
              className="mb-1.5 flex max-h-28 flex-wrap gap-1.5 overflow-y-auto px-1.5 pt-1"
              aria-live="polite"
            >
              {pendingAttachments.map((entry) => (
                <div
                  key={entry.clientId}
                  className="app-pill flex max-w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-xs"
                >
                  {entry.previewUrl ? (
                    <img
                      src={entry.previewUrl}
                      alt={entry.name}
                      className="h-9 w-9 shrink-0 rounded-lg object-cover border border-[var(--app-border)]"
                    />
                  ) : entry.mediaType === 'image' ||
                    /^image\//.test(entry.mimeType || '') ||
                    /\.(png|jpe?g|webp)$/i.test(entry.name) ? (
                    <ImageIcon size={14} className="shrink-0 text-[var(--app-accent)]" />
                  ) : (
                    <FileText size={14} className="shrink-0 text-[var(--app-accent)]" />
                  )}
                  <div className="min-w-0 max-w-[200px]">
                    <div className="truncate font-medium" title={entry.relativePath || entry.name}>
                      {entry.name}
                    </div>
                    <div
                      className={
                        entry.error
                          ? 'text-[10px] text-red-500'
                          : 'text-[10px] text-[var(--app-muted)] truncate'
                      }
                    >
                      {entry.error ||
                        (entry.status === 'ready'
                          ? `${entry.folder || (entry.relativePath?.includes('/') ? entry.relativePath.slice(0, entry.relativePath.lastIndexOf('/')) : '') ? `${entry.folder || entry.relativePath.slice(0, entry.relativePath.lastIndexOf('/'))} · ` : ''}${formatBytes(entry.size)} · Ready`
                          : entry.status === 'queued'
                            ? 'Waiting…'
                            : entry.progress >= 99
                              ? 'Reading…'
                              : `${entry.progress}%`)}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => removeAttachment(entry.clientId)}
                    aria-label={`Remove ${entry.name}`}
                    className="shrink-0 rounded-full p-0.5 text-[var(--app-muted)] hover:text-[var(--app-ink)] cursor-pointer"
                  >
                    <X size={12} />
                  </button>
                </div>
              ))}
            </div>
          )}

          {sendQueued && (
            <p role="status" className="px-3 py-1 text-xs text-[var(--app-muted)]">
              Uploading your files… message will send automatically once ready.
            </p>
          )}
          {uploadNotice && !uploadError && !sendQueued && (
            <p role="status" className="px-3 py-1 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
              {uploadNotice}
            </p>
          )}
          {uploadError && !sendQueued && (
            <p role="alert" className="px-3 py-1 text-[11px] text-red-500">
              {uploadError}
            </p>
          )}

          {/* Vision Capture Preview */}
          <AnimatePresence>
            {pendingScreenCapture && (
              <motion.div
                initial={{ opacity: 0, scale: 0.95, height: 0 }}
                animate={{ opacity: 1, scale: 1, height: 'auto' }}
                exit={{ opacity: 0, scale: 0.95, height: 0 }}
                className="px-2 pb-2"
              >
                <div className="relative inline-block">
                  <img
                    src={pendingScreenCapture.image}
                    alt="Image Preview"
                    className="h-16 w-28 rounded-xl object-cover border border-[var(--app-border)]"
                  />
                  <button
                    onClick={() => setPendingScreenCapture(null)}
                    type="button"
                    aria-label="Remove image preview"
                    className="absolute -right-2 -top-2 rounded-full bg-[#171c2b] p-1 keep-white shadow-md cursor-pointer"
                  >
                    <X size={10} />
                  </button>
                </div>
              </motion.div>
            )}
          </AnimatePresence>

          {/* Camera Viewfinder */}
          <AnimatePresence>
            {showCameraPreview && (
              <motion.div
                initial={{ opacity: 0, height: 0 }}
                animate={{ opacity: 1, height: 'auto' }}
                exit={{ opacity: 0, height: 0 }}
                className="px-2 pb-2 flex flex-col items-center gap-2"
              >
                <div className="relative overflow-hidden rounded-xl border border-[var(--app-border)] bg-black max-w-sm w-full shadow-lg">
                  <video
                    ref={videoRef}
                    autoPlay
                    playsInline
                    className="w-full h-auto max-h-40 object-cover transform -scale-x-100"
                  />
                  <div className="absolute bottom-2 left-2 right-2 flex justify-between gap-2">
                    <button
                      type="button"
                      onClick={capturePhoto}
                      className="rounded-lg bg-[#4f6ef7] px-3 py-1 text-[11px] font-semibold keep-white shadow-md cursor-pointer"
                    >
                      Snap Photo
                    </button>
                    <button
                      type="button"
                      onClick={stopCamera}
                      className="rounded-lg bg-zinc-800 px-3 py-1 text-[11px] font-semibold keep-white shadow-md cursor-pointer"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              </motion.div>
            )}
          </AnimatePresence>

          {/* Input Row: [+] File/Folder Menu + Textarea + Mode + Mic + Send/Stop */}
          <div className="flex items-end gap-2">
            {/* + Upload Trigger with File & Folder Popup Menu */}
            <div ref={menuRef} className="relative shrink-0">
              <button
                type="button"
                onClick={() => setMenuOpen((v) => !v)}
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                aria-label="Upload file or folder"
                title="Upload file or folder"
                className={`flex h-9 w-9 items-center justify-center rounded-full border transition-all cursor-pointer ${
                  menuOpen
                    ? 'bg-[var(--accent-indigo)] border-[var(--accent-indigo)] keep-white rotate-45 shadow-md'
                    : 'app-pill'
                }`}
              >
                <Plus size={17} />
              </button>

              <AnimatePresence>
                {menuOpen && (
                  <motion.div
                    role="menu"
                    aria-label="Upload options"
                    initial={{ opacity: 0, y: 8, scale: 0.96 }}
                    animate={{ opacity: 1, y: 0, scale: 1 }}
                    exit={{ opacity: 0, y: 8, scale: 0.96 }}
                    transition={{ duration: 0.14 }}
                    className="app-popover absolute bottom-full left-0 z-50 mb-2.5 w-60 rounded-2xl p-1.5"
                  >
                    <div className="px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider text-[var(--text-muted)]">
                      Add to chat
                    </div>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMenuOpen(false);
                        fileInputRef.current?.click();
                      }}
                      className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs hover:bg-[var(--bg-surface-hover)] transition-colors cursor-pointer"
                    >
                      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[var(--accent-indigo-soft)] text-[var(--accent-indigo)]">
                        <FileUp size={15} />
                      </span>
                      <div className="min-w-0">
                        <div className="font-semibold">Upload Files</div>
                        <div className="text-[10.5px] text-[var(--text-muted)]">
                          PDF, Word, Excel, PPT, Images
                        </div>
                      </div>
                    </button>

                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setMenuOpen(false);
                        folderInputRef.current?.click();
                      }}
                      className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs hover:bg-[var(--bg-surface-hover)] transition-colors cursor-pointer"
                    >
                      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[var(--accent-bronze-soft)] text-[var(--accent-bronze)]">
                        <FolderUp size={15} />
                      </span>
                      <div className="min-w-0">
                        <div className="font-semibold">Upload Folder</div>
                        <div className="text-[10.5px] text-[var(--text-muted)]">
                          Import all docs from a folder
                        </div>
                      </div>
                    </button>

                    <div className="my-1 border-t border-[var(--border-subtle)]" />

                    <button
                      type="button"
                      role="menuitem"
                      onClick={showCameraPreview ? stopCamera : startCamera}
                      className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs hover:bg-[var(--bg-surface-hover)] transition-colors cursor-pointer"
                    >
                      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[var(--status-success-soft)] text-[var(--status-success)]">
                        <Camera size={15} />
                      </span>
                      <div className="min-w-0">
                        <div className="font-semibold">Camera</div>
                        <div className="text-[10.5px] text-[var(--text-muted)]">
                          Capture a photo to attach
                        </div>
                      </div>
                    </button>

                    {isElectron && (
                      <>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={handleCaptureScreen}
                          className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs hover:bg-[var(--bg-surface-hover)] transition-colors cursor-pointer"
                        >
                          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[var(--status-info-soft)] text-[var(--status-info)]">
                            <Monitor size={15} />
                          </span>
                          <div className="min-w-0">
                            <div className="font-semibold">Snap Screen</div>
                            <div className="text-[10.5px] text-[var(--text-muted)]">
                              Capture the active desktop window
                            </div>
                          </div>
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={handleCaptureOcr}
                          className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs hover:bg-[var(--bg-surface-hover)] transition-colors cursor-pointer"
                        >
                          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[var(--status-warning-soft)] text-[var(--status-warning)]">
                            <Crop size={15} />
                          </span>
                          <div className="min-w-0">
                            <div className="font-semibold">Crop &amp; Markup</div>
                            <div className="text-[10.5px] text-[var(--text-muted)]">
                              Select part of the screen (OCR)
                            </div>
                          </div>
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            setMenuOpen(false);
                            setShowVideoPanel((open) => !open);
                            setShowVoicePanel(false);
                          }}
                          className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-xs hover:bg-[var(--bg-surface-hover)] transition-colors cursor-pointer"
                        >
                          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[var(--status-danger-soft)] text-[var(--status-danger)]">
                            <Video size={15} />
                          </span>
                          <div className="min-w-0">
                            <div className="font-semibold">{showVideoPanel ? 'Close Screen Recorder' : 'Record Screen'}</div>
                            <div className="text-[10.5px] text-[var(--text-muted)]">
                              Record a screen video to ask about
                            </div>
                          </div>
                        </button>
                      </>
                    )}
                  </motion.div>
                )}
              </AnimatePresence>
            </div>

            {/* Agent / Auto-Repair mode selector */}
            <button
              type="button"
              onClick={toggleAutoRepair}
              aria-pressed={autoRepairMode}
              title={
                autoRepairMode
                  ? 'Auto-Repair Agent ON — describe a PC problem and it will diagnose & fix automatically'
                  : 'Turn on Auto-Repair Agent (autonomous diagnose & fix)'
              }
              aria-label="Auto-Repair mode"
              className={`flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-full border transition-all cursor-pointer ${
                autoRepairMode
                  ? 'bg-[var(--accent-bronze)] border-[var(--accent-bronze)] keep-white px-3 text-[11px] font-semibold shadow-sm'
                  : 'app-pill px-2.5 text-[11px] font-medium'
              }`}
            >
              <Wrench size={14} />
              <span className="hidden sm:inline">{autoRepairMode ? 'Auto-Repair' : 'Agent'}</span>
            </button>

            {/* Textbox */}
            <textarea
              ref={textareaRef}
              value={inputText}
              onChange={(e) => setInputText(e.target.value)}
              onKeyDown={handleKeyDown}
              onPaste={handleClipboardPaste}
              rows={1}
              aria-label="Message input"
              placeholder={
                isGenerating
                  ? 'Chanakya is reasoning… type a new question and press Enter to interrupt'
                  : autoRepairMode
                    ? 'Describe the PC problem to auto-fix — e.g. "bluetooth is off, turn it on"'
                    : pendingAttachments.length === 1
                      ? 'Ask about this document…'
                      : pendingAttachments.length > 1
                        ? 'Ask about these documents…'
                        : 'Ask me anything...'
              }
              className="max-h-36 min-h-[36px] w-full flex-1 resize-none bg-transparent py-2 px-1 text-[13.75px] leading-5 text-[var(--text-primary)] placeholder:text-[var(--text-faint)] border-0 focus:ring-0"
            />

            {/* Voice Mic Button */}
            <button
              type="button"
              onClick={() => setShowVoicePanel((v) => !v)}
              aria-label={showVoicePanel ? 'Close voice input' : 'Voice input'}
              aria-pressed={showVoicePanel}
              title={showVoicePanel ? 'Close voice input' : 'Voice input'}
              className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full border transition-all cursor-pointer ${
                showVoicePanel
                  ? 'ch-btn-gradient border-transparent'
                  : 'app-pill'
              }`}
            >
              <Mic size={16} />
            </button>

            {/* Send / Stop Circular Button */}
            <button
              type="button"
              onClick={handleSend}
              aria-label={showStop ? 'Stop generation' : 'Send message'}
              title={showStop ? 'Stop generation' : 'Send message (Enter)'}
              disabled={!showStop && (hasFailedUpload || sendQueued || !hasNewInput)}
              className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full keep-white transition-all disabled:opacity-35 disabled:shadow-none disabled:cursor-not-allowed cursor-pointer ${
                showStop
                  ? 'bg-[var(--status-danger)] shadow-sm'
                  : 'ch-btn-gradient'
              }`}
            >
              {showStop ? (
                <Square size={12} fill="currentColor" />
              ) : (
                <ArrowUp size={17} strokeWidth={2.4} />
              )}
            </button>
          </div>
        </div>

        {!isHero && (
          <div className="flex items-center justify-between px-2 text-[10.5px] text-[var(--text-faint)] select-none [@media(max-height:640px)]:hidden">
            <span>Chanakya AI runs 100% locally. Rate answers to train local preferences.</span>
            <button
              type="button"
              onClick={() => setNavTab('coding')}
              className="hidden sm:inline font-medium text-[var(--text-muted)] hover:text-[var(--accent-indigo)] cursor-pointer"
            >
              Open Coding Agent →
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
