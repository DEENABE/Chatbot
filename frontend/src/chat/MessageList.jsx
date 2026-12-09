import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { ArrowDown, History, ThumbsDown, ThumbsUp } from 'lucide-react';
import { useAppStore } from '../stores/useAppStore.js';
import { parseMetadata } from '../utils/attachments.js';
import { copyText, markdownToPlainText } from '../utils/clipboard.js';
import MessageRow from './MessageRow.jsx';
import { RegenerateBar } from './MessageActions.jsx';

const INITIAL_WINDOW = 50;
const LOAD_MORE_STEP = 40;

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
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [selectionBox, setSelectionBox] = useState(null);
  const [editingId, setEditingId] = useState(null);
  const [visibleLimit, setVisibleLimit] = useState(INITIAL_WINDOW);

  // Track messages that were already present when switching chats.
  const preloadedIdsRef = useRef(new Set());
  const lastChatIdRef = useRef(null);
  if (lastChatIdRef.current !== activeChatId) {
    lastChatIdRef.current = activeChatId;
    preloadedIdsRef.current = new Set(
      !isGenerating ? messages.map((m) => m.id).filter(Boolean) : [],
    );
  }

  useEffect(() => {
    setVisibleLimit(INITIAL_WINDOW);
    setEditingId(null);
    stickToBottomRef.current = true;
    setShowScrollBottom(false);
  }, [activeChatId]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const isNearBottom = distanceFromBottom < 120;
    stickToBottomRef.current = isNearBottom;
    setShowScrollBottom(distanceFromBottom > 280);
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

  useEffect(
    () => () => {
      if (typeof window !== 'undefined' && window.speechSynthesis) {
        window.speechSynthesis.cancel();
      }
    },
    [],
  );

  const handleSpeak = useCallback(
    (message) => {
      if (typeof window === 'undefined' || !window.speechSynthesis) return;
      if (speakingId === message.id) {
        window.speechSynthesis.cancel();
        setSpeakingId(null);
        return;
      }
      window.speechSynthesis.cancel();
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
    },
    [speakingId],
  );

  const [copiedId, setCopiedId] = useState(null);
  const copiedTimer = useRef(null);
  useEffect(() => () => clearTimeout(copiedTimer.current), []);

  const handleCopy = useCallback(async (message) => {
    const raw = message.role === 'user' ? message.content || '' : markdownToPlainText(message.content);
    const ok = await copyText(raw);
    clearTimeout(copiedTimer.current);
    setCopiedId(ok ? message.id : `${message.id}:failed`);
    copiedTimer.current = setTimeout(() => setCopiedId(null), 1600);
  }, []);

  const handleRetryStopped = useCallback(
    (prevUser) => {
      sendMessage(
        prevUser.content || '',
        null,
        null,
        parseMetadata(prevUser.attachments) || [],
        { reuseUserMessage: prevUser },
      );
    },
    [sendMessage],
  );

  const handleDoneEdit = useCallback(() => setEditingId(null), []);

  const accent = settings.accentColor || '#6370d6';
  const transcriptContainerClass =
    transcriptWidth === 'wide'
      ? 'max-w-[min(1400px,100%)] sm:px-4'
      : transcriptWidth === 'narrow'
        ? 'max-w-xl'
        : 'max-w-[780px]';

  const startOffset = Math.max(0, messages.length - visibleLimit);
  const visibleMessages = useMemo(
    () => (startOffset > 0 ? messages.slice(startOffset) : messages),
    [messages, startOffset],
  );

  // Precompute the most recent user message before each assistant turn.
  const prevUsersByVisibleIndex = useMemo(() => {
    let lastUser = null;
    for (let j = 0; j < startOffset; j += 1) {
      const m = messages[j];
      if (m.role === 'user' && (m.content || m.attachments)) lastUser = m;
    }
    return visibleMessages.map((m) => {
      const ref = lastUser;
      if (m.role === 'user' && (m.content || m.attachments)) lastUser = m;
      return ref;
    });
  }, [messages, visibleMessages, startOffset]);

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
            transition={{ duration: 0.14 }}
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
              className="rounded-lg px-2.5 py-1 text-[11px] font-semibold hover:bg-[var(--bg-surface-hover)] active:scale-95 transition-all cursor-pointer"
            >
              Explain
            </button>
            <span className="h-3.5 w-px bg-[var(--border-subtle)]" />
            <button
              type="button"
              onClick={() => {
                setInputText(`Summarize this context:\n\n"${selectionBox.text}"`);
                setSelectionBox(null);
                window.getSelection()?.removeAllRanges();
              }}
              className="rounded-lg px-2.5 py-1 text-[11px] font-semibold hover:bg-[var(--bg-surface-hover)] active:scale-95 transition-all cursor-pointer"
            >
              Summarize
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      <div
        className={`mx-auto w-full space-y-6 transition-[max-width] duration-200 ease-out ${transcriptContainerClass}`}
      >
        {/* Windowed older-message loader for long histories */}
        {startOffset > 0 && (
          <div className="flex justify-center pb-1">
            <button
              type="button"
              onClick={() => setVisibleLimit((n) => n + LOAD_MORE_STEP)}
              className="app-pill inline-flex items-center gap-2 rounded-full px-3.5 py-1.5 text-[11.5px] font-medium cursor-pointer"
            >
              <History size={13} className="text-[var(--accent-bronze)]" />
              <span>Load earlier messages ({startOffset} hidden)</span>
            </button>
          </div>
        )}

        {visibleMessages.map((message, localIdx) => {
          const globalIdx = startOffset + localIdx;
          const isLast = globalIdx === messages.length - 1;
          const isStreamingTurn = isGenerating && isLast;
          const createdMs = message.createdAt ? new Date(message.createdAt).getTime() : 0;
          const isFreshTurn =
            createdMs > 0 &&
            Date.now() - createdMs < 15_000 &&
            !preloadedIdsRef.current.has(message.id);
          const animateResponse =
            message.role === 'assistant' &&
            !message.regenerating &&
            (isStreamingTurn || (isLast && isFreshTurn));
          const rowKey =
            message.role === 'assistant' && isLast
              ? `assistant-live-slot-${globalIdx}`
              : message.id || `msg-${globalIdx}`;

          return (
            <MessageRow
              key={rowKey}
              message={message}
              index={globalIdx}
              prevUser={prevUsersByVisibleIndex[localIdx]}
              isLast={isLast}
              isStreamingTurn={isStreamingTurn}
              isGenerating={isGenerating}
              isEditing={editingId === message.id}
              isCopied={copiedId === message.id}
              isSpeaking={speakingId === message.id}
              animateResponse={animateResponse}
              transcriptWidth={transcriptWidth}
              accent={accent}
              onCopy={handleCopy}
              onEdit={setEditingId}
              onDoneEdit={handleDoneEdit}
              onSpeak={handleSpeak}
              onRetryStopped={handleRetryStopped}
            />
          );
        })}

        {!isGenerating &&
          messages.at(-1)?.role === 'assistant' &&
          messages.at(-1)?.content && <RegenerateBar message={messages.at(-1)} />}

        {pendingRepairFeedback && !isGenerating && (
          <motion.div
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            className="app-popover flex items-center justify-center gap-2 rounded-xl px-3 py-2"
          >
            <span className="text-[11px] text-[var(--text-muted)]">Did this fix the problem?</span>
            <button
              type="button"
              onClick={() => submitRepairFeedback(true)}
              className="flex items-center gap-1 rounded-lg border border-emerald-500/25 bg-[var(--status-success-soft)] px-2.5 py-1 text-[10.5px] font-semibold text-[var(--status-success)] hover:brightness-110 transition-all cursor-pointer"
            >
              <ThumbsUp size={11} /> Worked
            </button>
            <button
              type="button"
              onClick={() => submitRepairFeedback(false)}
              className="flex items-center gap-1 rounded-lg border border-red-500/25 bg-[var(--status-danger-soft)] px-2.5 py-1 text-[10.5px] font-semibold text-[var(--status-danger)] hover:brightness-110 transition-all cursor-pointer"
            >
              <ThumbsDown size={11} /> Didn't
            </button>
          </motion.div>
        )}

        <div ref={endRef} />
      </div>

      {/* Scroll-to-bottom button when reading older turns */}
      <AnimatePresence>
        {showScrollBottom && (
          <motion.button
            type="button"
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 8 }}
            onClick={() => {
              stickToBottomRef.current = true;
              endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
            }}
            aria-label="Scroll to latest message"
            title="Scroll to latest message"
            className="app-popover sticky bottom-3 left-1/2 -translate-x-1/2 z-20 mx-auto flex h-8 w-8 items-center justify-center rounded-full shadow-md cursor-pointer"
          >
            <ArrowDown size={15} />
          </motion.button>
        )}
      </AnimatePresence>
    </div>
  );
}
