import React, { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { CircleStop, FileText, Image as ImageIcon, RotateCcw, Sparkles, ThumbsDown, ThumbsUp } from 'lucide-react';
import RichMessage from './RichMessage.jsx';
import GenerationStatus from './GenerationStatus.jsx';
import AnswerProvenance from './AnswerProvenance.jsx';
import { hasMarkdownTable } from './markdownTables.js';
import { useAppStore } from '../stores/useAppStore.js';
import { parseMetadata, formatBytes, toolStatus } from '../utils/attachments.js';
import { copyText, markdownToPlainText } from '../utils/clipboard.js';
import UserAvatar from '../components/UserAvatar.jsx';
import {
  AnswerToolbar,
  LiveTimestamp,
  QuestionActions,
  QuestionEditor,
  ReactionBadge,
  RegenerateBar,
  VersionSwitcher,
  isSaved,
} from './MessageActions.jsx';

export default function MessageList() {
  const activeChatId = useAppStore((state) => state.activeChatId);
  const messages = useAppStore((state) => state.activeMessages);
  const isGenerating = useAppStore((state) => state.isGenerating);
  const settings = useAppStore((state) => state.settings);
  const transcriptWidth = useAppStore((state) => state.transcriptWidth);
  const setInputText = useAppStore((state) => state.setInputText);
  const sendMessage = useAppStore((state) => state.sendMessage);
  const pendingRepairFeedback = useAppStore((state) => state.pendingRepairFeedback);
  const submitRepairFeedback = useAppStore((state) => state.submitRepairFeedback);

  const endRef = useRef(null);
  const scrollRef = useRef(null);
  const stickToBottomRef = useRef(true);
  const [selectionBox, setSelectionBox] = useState(null);
  const [editingId, setEditingId] = useState(null);

  // Track messages that were already present when switching to a conversation so
  // historical chats open immediately while newly generated answers play the typewriter animation.
  const preloadedIdsRef = useRef(new Set());
  const lastChatIdRef = useRef(null);
  if (lastChatIdRef.current !== activeChatId) {
    lastChatIdRef.current = activeChatId;
    preloadedIdsRef.current = new Set(
      !isGenerating ? messages.map((m) => m.id).filter(Boolean) : [],
    );
  }

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickToBottomRef.current = distanceFromBottom < 120;
  };

  useEffect(() => {
    if (stickToBottomRef.current) {
      endRef.current?.scrollIntoView({ behavior: isGenerating ? 'auto' : 'smooth', block: 'end' });
    }
  }, [messages, isGenerating]);

  useEffect(() => {
    const handleSelectionChange = () => {
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed || !selection.toString().trim()) {
        setSelectionBox(null);
        return;
      }
      const text = selection.toString().trim();
      if (text.length < 3) return;
      try {
        const range = selection.getRangeAt(0);
        const rect = range.getBoundingClientRect();
        setSelectionBox({
          x: rect.left + rect.width / 2,
          y: rect.top - 40,
          text,
        });
      } catch {
        // ignore bounds error
      }
    };

    document.addEventListener('selectionchange', handleSelectionChange);
    return () => document.removeEventListener('selectionchange', handleSelectionChange);
  }, []);

  const [speakingId, setSpeakingId] = useState(null);

  // Stop any active speech synthesis cleanly if the user navigates away or closes chat
  useEffect(
    () => () => {
      if (typeof window !== 'undefined' && window.speechSynthesis) {
        window.speechSynthesis.cancel();
      }
    },
    [],
  );

  const handleSpeak = (message) => {
    if (typeof window === 'undefined' || !window.speechSynthesis) return;
    // Toggle: clicking Speak again on the currently speaking message stops it immediately.
    if (speakingId === message.id) {
      window.speechSynthesis.cancel();
      setSpeakingId(null);
      return;
    }
    window.speechSynthesis.cancel();
    // Strip visual emojis from speech synthesis so TTS sounds natural instead of reading emoji names.
    const spokenText = markdownToPlainText(message.content || '')
      .replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
    if (!spokenText) {
      setSpeakingId(null);
      return;
    }
    const utterance = new SpeechSynthesisUtterance(spokenText);
    utterance.rate = 1.05;
    utterance.onend = () => {
      setSpeakingId((current) => (current === message.id ? null : current));
    };
    utterance.onerror = () => {
      setSpeakingId((current) => (current === message.id ? null : current));
    };
    setSpeakingId(message.id);
    window.speechSynthesis.speak(utterance);
  };

  const [copied, setCopied] = useState(null);
  const copiedTimer = useRef(null);
  useEffect(() => () => clearTimeout(copiedTimer.current), []);
  const handleCopy = async (message) => {
    const raw = message.role === 'user' ? message.content || '' : markdownToPlainText(message.content);
    const ok = await copyText(raw);
    clearTimeout(copiedTimer.current);
    setCopied(ok ? message.id : `${message.id}:failed`);
    copiedTimer.current = setTimeout(() => setCopied(null), 1600);
  };

  const accent = settings.accentColor || '#4f6ef7';
  const transcriptContainerClass =
    transcriptWidth === 'wide'
      ? 'max-w-[min(1440px,100%)] sm:px-4'
      : transcriptWidth === 'narrow'
        ? 'max-w-xl'
        : 'max-w-3xl';

  return (
    <div
      ref={scrollRef}
      onScroll={handleScroll}
      className="absolute inset-0 overflow-y-auto px-4 py-6 scrollbar-thin select-text"
    >
      {/* Floating Highlight Actions Toolbar */}
      <AnimatePresence>
        {selectionBox && (
          <motion.div
            initial={{ opacity: 0, y: 6, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 4, scale: 0.96 }}
            transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
            className="app-popover fixed z-50 flex items-center gap-1 rounded-xl p-1 -translate-x-1/2"
            style={{ top: selectionBox.y, left: selectionBox.x }}
          >
            <button
              type="button"
              onClick={() => {
                setInputText(`Explain this highlighted concept:\n\n"${selectionBox.text}"`);
                setSelectionBox(null);
                window.getSelection()?.removeAllRanges();
              }}
              className="rounded-lg px-2.5 py-1 text-[11px] font-semibold hover:bg-[var(--app-surface-hover)] active:scale-95 transition-all cursor-pointer"
            >
              Explain
            </button>
            <span className="h-3.5 w-px bg-[var(--app-border)]" />
            <button
              type="button"
              onClick={() => {
                setInputText(`Summarize this context:\n\n"${selectionBox.text}"`);
                setSelectionBox(null);
                window.getSelection()?.removeAllRanges();
              }}
              className="rounded-lg px-2.5 py-1 text-[11px] font-semibold hover:bg-[var(--app-surface-hover)] active:scale-95 transition-all cursor-pointer"
            >
              Summarize
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      <div className={`mx-auto w-full space-y-5 transition-[max-width] duration-200 ease-out ${transcriptContainerClass}`}>
        <AnimatePresence initial={false}>
          {messages.map((message, i) => {
            const isLast = i === messages.length - 1;
            const parsedSources = parseMetadata(message.sources);
            const attachments = parseMetadata(message.attachments);
            const wide =
              message.role === 'assistant' &&
              (transcriptWidth === 'wide' || hasMarkdownTable(message.content));
            const createdMs = message.createdAt ? new Date(message.createdAt).getTime() : 0;
            const isFreshTurn =
              createdMs > 0 && Date.now() - createdMs < 15_000 && !preloadedIdsRef.current.has(message.id);
            const animateResponse =
              message.role === 'assistant' &&
              !message.regenerating &&
              ((isGenerating && isLast) || (isLast && isFreshTurn));
            // Stable slot key prevents unmount/flicker when fetchHistory() replaces temp ID with saved DB ID.
            const rowKey =
              message.role === 'assistant' && isLast
                ? `assistant-live-slot-${i}`
                : message.id || `msg-${i}`;

            return (
              <motion.div
                key={rowKey}
                initial={{ opacity: 0, y: 12, scale: 0.99 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                transition={{ duration: 0.24, ease: [0.22, 1, 0.36, 1] }}
                className={`flex gap-3 ${message.role === 'user' ? 'justify-end' : 'justify-start'}`}
              >
                {/* Assistant Avatar */}
                {message.role === 'assistant' && (
                  <div
                    className={`mt-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-[#4f6ef7] via-[#6366f1] to-[#8b5cf6] keep-white shadow-sm shadow-indigo-500/25 ${
                      isGenerating && isLast ? 'ai-avatar-active' : ''
                    }`}
                  >
                    <Sparkles size={13} />
                  </div>
                )}

                {/* Message bubble + hover side actions (user) / live-time feedback bar */}
                <div
                  className={`group flex min-w-0 flex-col ${
                    message.role === 'user' ? 'items-end' : 'items-start'
                  } ${wide ? 'w-full max-w-full' : 'max-w-[85%]'} ${
                    message.regenerating ? 'opacity-40' : ''
                  }`}
                >
                  <div className={`flex max-w-full items-center gap-2 ${wide ? 'w-full' : ''}`}>
                    {/* Hover side actions on the left side of a user query bubble: Copy + Edit */}
                    {message.role === 'user' && editingId !== message.id && !isGenerating && (
                      <QuestionActions
                        message={message}
                        copied={copied}
                        onCopy={() => handleCopy(message)}
                        onEdit={() => setEditingId(message.id)}
                      />
                    )}

                    <div
                      className={`min-w-0 max-w-full ${wide ? 'w-full' : ''} rounded-2xl px-4 py-3 text-[13.5px] leading-6 relative transition-all ${
                        message.role === 'user'
                          ? 'app-user-bubble rounded-tr-sm'
                          : message.role === 'tool'
                            ? 'rounded-xl border border-emerald-500/20 bg-emerald-500/10 font-mono text-emerald-700 dark:text-emerald-400'
                            : `app-ai-bubble rounded-tl-sm ${isGenerating && isLast ? 'app-ai-bubble-streaming' : ''}`
                      }`}
                    >
                      {message.role === 'tool' ? (
                        <div className="space-y-1.5 text-[11px]">
                          <div className="flex items-center gap-1.5 border-b border-emerald-500/15 pb-1 opacity-80">
                            <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse" />
                            <span className="font-bold uppercase tracking-widest text-[9px]">
                              Assistant status
                            </span>
                          </div>
                          <div className="select-text whitespace-pre-wrap break-all leading-4">
                            {toolStatus(message)}
                          </div>
                        </div>
                      ) : message.role === 'assistant' ? (
                        <div className="space-y-2">
                          <AnswerProvenance
                            message={message}
                            isStreaming={isGenerating && isLast}
                          />
                          <div className="markdown select-text">
                            <RichMessage
                              content={message.content || ''}
                              accent={accent}
                              animate={animateResponse}
                              isStreaming={isGenerating && isLast}
                            />
                            {isGenerating && isLast && !message.content && <GenerationStatus />}
                            {isGenerating && isLast && message.content && (
                              <GenerationStatus hasContent />
                            )}
                          </div>

                          {message.stopped && !(isGenerating && isLast) && (() => {
                            const prevUser = messages
                              .slice(0, i)
                              .findLast((m) => m.role === 'user' && (m.content || m.attachments));
                            return (
                              <div
                                role="status"
                                className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-[12px] text-[var(--app-ink-2)] ${
                                  message.content?.trim() ? 'mt-3' : ''
                                }`}
                              >
                                <span className="inline-flex items-center gap-2 font-medium">
                                  <CircleStop size={14} className="shrink-0 text-amber-500" />
                                  <span>
                                    {message.content?.trim()
                                      ? 'Response stopped early.'
                                      : 'Response stopped before completion.'}
                                  </span>
                                </span>
                                {prevUser && !isGenerating && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      sendMessage(
                                        prevUser.content || '',
                                        null,
                                        null,
                                        parseMetadata(prevUser.attachments) || [],
                                        { reuseUserMessage: prevUser },
                                      )
                                    }
                                    className="inline-flex items-center gap-1 rounded-lg border border-[var(--app-border-strong)] bg-[var(--app-surface)] px-2.5 py-1 text-[11px] font-semibold text-[var(--app-ink)] hover:border-[var(--app-accent)] hover:text-[var(--app-accent)] active:scale-95 transition-all cursor-pointer"
                                  >
                                    <RotateCcw size={11} />
                                    Retry
                                  </button>
                                )}
                              </div>
                            );
                          })()}

                          {message.regenerating && (
                            <p className="text-[11px] italic text-[var(--app-muted)]" role="status">
                              Regenerating a new answer…
                            </p>
                          )}
                        </div>
                      ) : editingId === message.id ? (
                        <QuestionEditor message={message} onDone={() => setEditingId(null)} />
                      ) : (
                        <div className="select-text whitespace-pre-wrap break-words">
                          {message.content}
                        </div>
                      )}

                      {message.role === 'assistant' && <ReactionBadge message={message} />}

                      {attachments.length > 0 && (
                        <div className="mt-2.5 flex flex-wrap gap-2" aria-label="Message attachments">
                          {attachments.map((attachment) => (
                            <div
                              key={attachment.id}
                              className="flex max-w-full items-center gap-2 rounded-xl border border-white/25 bg-white/15 px-2.5 py-1.5 text-[11px]"
                            >
                              {attachment.mediaType === 'image' ||
                              /^image\//.test(attachment.mimeType || '') ? (
                                <ImageIcon size={13} className="shrink-0" />
                              ) : (
                                <FileText size={13} className="shrink-0" />
                              )}
                              <div className="min-w-0">
                                <div className="truncate font-semibold" title={attachment.name}>
                                  {attachment.name}
                                </div>
                                <div className="opacity-85 text-[10px]">
                                  {formatBytes(attachment.size)} · Attached
                                </div>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>

                  {/* User query real-time timestamp + version switcher */}
                  {message.role === 'user' && (
                    <div className="mt-1 flex items-center justify-end gap-2 px-1">
                      {copied === message.id && (
                        <span role="status" className="text-[10.5px] font-medium text-emerald-600 dark:text-emerald-400">
                          Copied
                        </span>
                      )}
                      <VersionSwitcher message={message} align="end" />
                      <LiveTimestamp timestamp={message.createdAt} />
                    </div>
                  )}

                  {/* Assistant version switcher */}
                  {message.role === 'assistant' && (
                    <VersionSwitcher message={message} align="start" />
                  )}

                  {/* Image 2 Footer: Always visible cleanly below every completed AI response:
                      [Copy] [ThumbsUp] [ThumbsDown]  22h ago  + live self-learning feedback */}
                  {message.role === 'assistant' &&
                    message.content &&
                    !message.regenerating &&
                    (!isGenerating || !isLast) && (
                      <AnswerToolbar
                        message={message}
                        isLast={isLast}
                        copied={copied}
                        isSpeaking={speakingId === message.id}
                        onCopy={() => handleCopy(message)}
                        onSpeak={() => handleSpeak(message)}
                      />
                    )}
                </div>

                {/* User Avatar */}
                {message.role === 'user' && (
                  <UserAvatar className="mt-1 h-7 w-7 rounded-full text-xs shrink-0" />
                )}
              </motion.div>
            );
          })}
        </AnimatePresence>

        {/* Subtle Regenerate button under the latest answer */}
        {!isGenerating &&
          messages.at(-1)?.role === 'assistant' &&
          messages.at(-1)?.content && <RegenerateBar message={messages.at(-1)} />}

        {/* Repair feedback — trains the model on what actually worked */}
        {pendingRepairFeedback && !isGenerating && (
          <motion.div
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            className="app-popover flex items-center justify-center gap-2 rounded-xl px-3 py-2"
          >
            <span className="text-[11px] text-[var(--app-muted)]">Did this fix the problem?</span>
            <button
              type="button"
              onClick={() => submitRepairFeedback(true)}
              className="flex items-center gap-1 rounded-lg border border-emerald-500/25 bg-emerald-500/10 px-2.5 py-1 text-[10.5px] font-semibold text-emerald-600 hover:bg-emerald-500/20 transition-colors cursor-pointer"
            >
              <ThumbsUp size={11} /> Worked
            </button>
            <button
              type="button"
              onClick={() => submitRepairFeedback(false)}
              className="flex items-center gap-1 rounded-lg border border-red-500/25 bg-red-500/10 px-2.5 py-1 text-[10.5px] font-semibold text-red-600 hover:bg-red-500/20 transition-colors cursor-pointer"
            >
              <ThumbsDown size={11} /> Didn't
            </button>
          </motion.div>
        )}

        <div ref={endRef} />
      </div>
    </div>
  );
}
