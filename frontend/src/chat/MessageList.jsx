import React, { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import {
  Bot,
  Check,
  Copy,
  Volume2,
  ThumbsUp,
  ThumbsDown,
  FileText,
  Image as ImageIcon,
} from 'lucide-react';
import RichMessage from './RichMessage.jsx';
import GenerationStatus from './GenerationStatus.jsx';
import { hasMarkdownTable } from './markdownTables.js';
import { useAppStore } from '../stores/useAppStore.js';
import { presets } from '../animations/presets.js';
import { parseMetadata, formatBytes, toolStatus } from '../utils/attachments.js';
import { copyText, markdownToPlainText } from '../utils/clipboard.js';
import UserAvatar from '../components/UserAvatar.jsx';
import {
  AnswerActions,
  QuestionActions,
  QuestionEditor,
  VersionSwitcher,
} from './MessageActions.jsx';

export default function MessageList() {
  const messages = useAppStore((state) => state.activeMessages);
  const isGenerating = useAppStore((state) => state.isGenerating);
  const settings = useAppStore((state) => state.settings);
  const setInputText = useAppStore((state) => state.setInputText);
  const pendingRepairFeedback = useAppStore((state) => state.pendingRepairFeedback);
  const submitRepairFeedback = useAppStore((state) => state.submitRepairFeedback);

  const endRef = useRef(null);
  const scrollRef = useRef(null);
  const stickToBottomRef = useRef(true);
  const [selectionBox, setSelectionBox] = useState(null);
  // The question being edited in place (CHAT-01), if any.
  const [editingId, setEditingId] = useState(null);

  // Track whether the user is near the bottom; only auto-scroll when they are,
  // so scrolling up to read history isn't yanked back down during streaming.
  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickToBottomRef.current = distanceFromBottom < 120;
  };

  // Auto-scroll on new messages or tokens (only while pinned to the bottom).
  useEffect(() => {
    if (stickToBottomRef.current) {
      endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    }
  }, [messages]);

  useEffect(() => {
    const handleSelectionChange = () => {
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed || !selection.toString().trim()) {
        setSelectionBox(null);
        return;
      }

      const text = selection.toString().trim();
      if (text.length < 3) return; // ignore short selections

      try {
        const range = selection.getRangeAt(0);
        const rect = range.getBoundingClientRect();

        // Position toolbar 40px above selection center
        setSelectionBox({
          x: rect.left + rect.width / 2,
          y: rect.top - 40,
          text,
        });
      } catch (err) {
        // ignore errors getting range bounds
      }
    };

    document.addEventListener('selectionchange', handleSelectionChange);
    return () => document.removeEventListener('selectionchange', handleSelectionChange);
  }, []);

  const handleSpeak = (text) => {
    if (!window.speechSynthesis) return;
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(text.replace(/\[Source \d+\]/g, ''));
    utterance.rate = 1.05;
    window.speechSynthesis.speak(utterance);
  };

  // Which message was just copied ('<id>' or '<id>:failed'), for a brief confirmation.
  const [copied, setCopied] = useState(null);
  const copiedTimer = useRef(null);
  useEffect(() => () => clearTimeout(copiedTimer.current), []);
  const handleCopy = async (message) => {
    const ok = await copyText(markdownToPlainText(message.content));
    clearTimeout(copiedTimer.current);
    setCopied(ok ? message.id : `${message.id}:failed`);
    copiedTimer.current = setTimeout(() => setCopied(null), 1600);
  };

  const accent = settings.accentColor || '#3b82f6';

  return (
    <div
      ref={scrollRef}
      onScroll={handleScroll}
      className="absolute inset-0 overflow-y-auto px-4 py-6 scrollbar-thin select-text"
    >
      {/* Floating Highlight Actions Toolbar */}
      {selectionBox && (
        <div
          className="fixed z-50 flex items-center gap-1.5 rounded-xl border border-white/5 bg-[#121214]/95 backdrop-blur-md p-1 shadow-2xl transition-all -translate-x-1/2"
          style={{
            top: selectionBox.y,
            left: selectionBox.x,
          }}
        >
          <button
            onClick={() => {
              setInputText(`Explain this highlighted concept:\n\n"${selectionBox.text}"`);
              setSelectionBox(null);
              window.getSelection()?.removeAllRanges();
            }}
            className="rounded-lg px-2.5 py-1 text-[10px] font-bold text-stone-300 hover:text-white hover:bg-white/5 transition-all cursor-pointer"
          >
            Explain
          </button>
          <hr className="h-3.5 border-l border-white/5" />
          <button
            onClick={() => {
              setInputText(`Summarize this context:\n\n"${selectionBox.text}"`);
              setSelectionBox(null);
              window.getSelection()?.removeAllRanges();
            }}
            className="rounded-lg px-2.5 py-1 text-[10px] font-bold text-stone-300 hover:text-white hover:bg-white/5 transition-all cursor-pointer"
          >
            Summarize
          </button>
        </div>
      )}

      <div className="mx-auto max-w-2xl space-y-5">
        <AnimatePresence initial={false}>
          {messages.map((message, i) => {
            const isLast = i === messages.length - 1;
            const parsedSources = parseMetadata(message.sources);
            const attachments = parseMetadata(message.attachments);
            // Tables need the full row width; plain replies keep the compact bubble.
            const wide = message.role === 'assistant' && hasMarkdownTable(message.content);

            return (
              <motion.div
                key={message.id}
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.3 }}
                className={`flex gap-3 ${message.role === 'user' ? 'justify-end' : 'justify-start'}`}
              >
                {/* Bot Avatar */}
                {message.role === 'assistant' && (
                  <div
                    className="mt-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border text-xs"
                    style={{
                      borderColor: `${accent}30`,
                      background: `linear-gradient(135deg, ${accent}20, transparent)`,
                      color: accent,
                    }}
                  >
                    <Bot size={14} />
                  </div>
                )}

                {/* Message Bubble */}
                <div
                  className={`group min-w-0 ${wide ? 'w-full max-w-full' : 'max-w-[85%]'} rounded-2xl p-3 text-xs leading-5 relative transition-all ${
                    message.role === 'user'
                      ? 'rounded-tr-none text-white'
                      : message.role === 'tool'
                        ? 'rounded-lg text-emerald-400 border border-emerald-500/10 font-mono shadow-inner shadow-black/80'
                        : 'rounded-tl-none text-stone-200 border border-white/[0.04]'
                  }`}
                  style={{
                    background:
                      message.role === 'user'
                        ? `linear-gradient(135deg, ${accent}30, ${accent}10)`
                        : message.role === 'tool'
                          ? 'rgba(6, 78, 59, 0.05)'
                          : 'rgba(255, 255, 255, 0.02)',
                    borderColor:
                      message.role === 'user'
                        ? `${accent}25`
                        : message.role === 'tool'
                          ? 'rgba(16, 185, 129, 0.15)'
                          : undefined,
                  }}
                >
                  {message.role === 'tool' ? (
                    <div className="space-y-1.5 text-[10px]">
                      <div className="flex items-center gap-1.5 border-b border-emerald-500/10 pb-1 opacity-70">
                        <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 animate-pulse" />
                        <span className="font-extrabold uppercase tracking-widest text-[8px]">
                          Assistant status
                        </span>
                      </div>
                      <div className="select-text whitespace-pre-wrap break-all leading-4">
                        {toolStatus(message)}
                      </div>
                    </div>
                  ) : message.role === 'assistant' ? (
                    <div className="space-y-2">
                      <div className="markdown prose prose-invert select-text">
                        <RichMessage content={message.content || ''} accent={accent} />
                        {isGenerating && isLast && !message.content && <GenerationStatus />}
                        {isGenerating && isLast && (
                          <motion.span
                            animate={{ opacity: [0, 1, 0] }}
                            transition={{ duration: 0.8, repeat: Infinity }}
                            className="inline-block h-3.5 w-1.5 ml-1 align-middle"
                            style={{ backgroundColor: accent }}
                          />
                        )}
                        {/* While text streams: "Generating…", then "Almost done…" on a long answer. */}
                        {isGenerating && isLast && message.content && <GenerationStatus hasContent />}
                      </div>

                      {/* Action buttons */}
                      {message.content && (!isGenerating || !isLast) && (
                        <div
                          className={`flex items-center gap-1.5 group-hover:opacity-100 transition-opacity mt-2 ${copied?.startsWith(message.id) ? 'opacity-100' : 'opacity-0'}`}
                        >
                          <button
                            onClick={() => handleCopy(message)}
                            className="rounded-lg p-1 text-stone-500 hover:bg-white/5 hover:text-white transition-colors cursor-pointer"
                            title="Copy text"
                            aria-label={copied === message.id ? 'Copied' : 'Copy text'}
                          >
                            {copied === message.id ? (
                              <Check size={12} className="text-emerald-400" />
                            ) : (
                              <Copy size={12} />
                            )}
                          </button>
                          <button
                            onClick={() => handleSpeak(message.content)}
                            className="rounded-lg p-1 text-stone-500 hover:bg-white/5 hover:text-white transition-colors cursor-pointer"
                            title="Speak response"
                          >
                            <Volume2 size={12} />
                          </button>
                          <AnswerActions message={message} isLast={isLast} />
                          {copied?.startsWith(message.id) && (
                            <span
                              role="status"
                              className={`text-[10px] ${copied === message.id ? 'text-emerald-400' : 'text-red-300'}`}
                            >
                              {copied === message.id ? 'Copied' : 'Copy failed'}
                            </span>
                          )}
                        </div>
                      )}

                      {/* Sources are shown only when the answer came from the person's own knowledge files on request.
                          Normal chat and attachment answers (which already name their file) show none. */}
                      {parsedSources && parsedSources.some((src) => src.scope === 'knowledge') && (
                        <details className="mt-2 border-t border-white/[0.04] pt-2">
                          <summary className="cursor-pointer select-none text-[9px] font-semibold uppercase tracking-wider text-stone-600 hover:text-stone-400">
                            Sources (
                            {parsedSources.filter((src) => src.scope === 'knowledge').length})
                          </summary>
                          <div className="mt-1 flex flex-wrap gap-1">
                            {parsedSources
                              .filter((src) => src.scope === 'knowledge')
                              .map((src, sIdx) => (
                                <span
                                  key={sIdx}
                                  className="rounded-full border border-white/[0.05] bg-white/[0.03] px-2 py-0.5 text-[9px] text-stone-400"
                                  title={src.filename}
                                >
                                  {src.filename} ·{' '}
                                  {src.page
                                    ? `Page ${src.page}`
                                    : typeof src.chunk === 'string'
                                      ? src.chunk
                                      : `Chunk ${src.chunk}`}
                                </span>
                              ))}
                          </div>
                        </details>
                      )}
                    </div>
                  ) : editingId === message.id ? (
                    <QuestionEditor message={message} onDone={() => setEditingId(null)} />
                  ) : (
                    <div className="select-text whitespace-pre-wrap break-words">
                      {message.content}
                    </div>
                  )}
                  {message.role !== 'tool' && (
                    <VersionSwitcher
                      message={message}
                      align={message.role === 'user' ? 'end' : 'start'}
                    />
                  )}
                  {message.role === 'user' && editingId !== message.id && !isGenerating && (
                    <QuestionActions message={message} onEdit={() => setEditingId(message.id)} />
                  )}
                  {attachments.length > 0 && (
                    <div className="mt-2 flex flex-wrap gap-2" aria-label="Message attachments">
                      {attachments.map((attachment) => (
                        <div
                          key={attachment.id}
                          className="flex max-w-full items-center gap-2 rounded-lg border border-white/10 bg-black/10 px-2 py-1.5 text-[10px]"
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
                            <div className="text-stone-400">
                              {formatBytes(attachment.size)} · Attached to this message
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* User Avatar */}
                {message.role === 'user' && (
                  <UserAvatar className="mt-1 h-7 w-7 rounded-lg text-xs" />
                )}
              </motion.div>
            );
          })}
        </AnimatePresence>

        {/* Repair feedback — trains the model on what actually worked */}
        {pendingRepairFeedback && !isGenerating && (
          <motion.div
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            className="flex items-center justify-center gap-2 rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2"
          >
            <span className="text-[11px] text-stone-400">Did this fix the problem?</span>
            <button
              onClick={() => submitRepairFeedback(true)}
              className="flex items-center gap-1 rounded-lg border border-emerald-500/20 bg-emerald-500/10 px-2.5 py-1 text-[10px] font-semibold text-emerald-400 hover:bg-emerald-500/20 transition-colors cursor-pointer"
            >
              <ThumbsUp size={11} /> Worked
            </button>
            <button
              onClick={() => submitRepairFeedback(false)}
              className="flex items-center gap-1 rounded-lg border border-red-500/20 bg-red-500/10 px-2.5 py-1 text-[10px] font-semibold text-red-400 hover:bg-red-500/20 transition-colors cursor-pointer"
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
