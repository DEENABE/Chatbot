import React, { useEffect, useRef, useState } from 'react';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  GitBranch,
  Pencil,
  RefreshCw,
  SmilePlus,
  Sparkles,
  StepForward,
  ThumbsDown,
  ThumbsUp,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { useAppStore } from '../stores/useAppStore.js';

// Messages saved on the server carry siblingIds; streaming bubbles have temporary ids.
export const isSaved = (message) => Array.isArray(message?.siblingIds);

const iconButton =
  'rounded-lg p-1 text-[var(--app-muted)] hover:bg-[var(--app-surface-hover)] hover:text-[var(--app-ink)] transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-default';

/** Formats an ISO timestamp into live relative time matching Image 2 ("Just now", "5m ago", "22h ago", "3d ago"). */
export function formatRelativeTime(timestamp, nowMs = Date.now()) {
  if (!timestamp) return 'Just now';
  const date = new Date(timestamp);
  const ms = date.getTime();
  if (Number.isNaN(ms)) return '';
  const diffSec = Math.max(0, Math.floor((nowMs - ms) / 1000));
  if (diffSec < 45) return 'Just now';
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return date.toLocaleDateString([], { day: 'numeric', month: 'short' });
}

/** Live-ticking relative timestamp hook (updates automatically every 30 seconds). */
export function useRelativeTime(timestamp) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!timestamp) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [timestamp]);
  return formatRelativeTime(timestamp, now);
}

/** Live-updating relative timestamp span ("Just now", "2m ago", "22h ago") with exact tooltip. */
export function LiveTimestamp({ timestamp, className = '' }) {
  const relative = useRelativeTime(timestamp);
  if (!relative) return null;
  const exact = timestamp ? new Date(timestamp).toLocaleString() : '';
  return (
    <span
      className={`select-none text-[11.5px] font-normal tabular-nums text-[var(--app-muted)] ${className}`}
      title={exact}
    >
      {relative}
    </span>
  );
}

/** ‹ 2 / 3 › between versions of an edited question or a regenerated answer. */
export function VersionSwitcher({ message, align = 'start' }) {
  const switchVersion = useAppStore((state) => state.switchMessageVersion);
  const busy = useAppStore((state) => state.isGenerating);
  if (!isSaved(message) || (message.siblingCount || 1) < 2) return null;
  const index = message.siblingIndex ?? 0;
  return (
    <div
      className={`mt-1 flex items-center gap-0.5 text-[10px] text-[var(--app-muted)] ${align === 'end' ? 'justify-end' : ''}`}
      aria-label="Message versions"
    >
      <button
        type="button"
        className={iconButton}
        onClick={() => switchVersion(message.id, -1)}
        disabled={busy || index === 0}
        aria-label="Previous version"
        title="Previous version"
      >
        <ChevronLeft size={12} />
      </button>
      <span className="tabular-nums">
        {index + 1} / {message.siblingCount}
      </span>
      <button
        type="button"
        className={iconButton}
        onClick={() => switchVersion(message.id, 1)}
        disabled={busy || index >= message.siblingCount - 1}
        aria-label="Next version"
        title="Next version"
      >
        <ChevronRight size={12} />
      </button>
    </div>
  );
}

/** Emoji offered as reactions (the server accepts exactly these). */
export const REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🎉', '🙏', '🔥'];

const FEEDBACK_REASONS = [
  'Not accurate',
  'Not helpful',
  'Too verbose',
  'Bad formatting',
  'Too brief',
  "Didn't follow my request",
];

/** Closes a popover when clicking outside it or pressing Escape. */
function useDismiss(open, onClose) {
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const onDown = (event) => {
      if (ref.current && !ref.current.contains(event.target)) onClose();
    };
    const onKey = (event) => event.key === 'Escape' && onClose();
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, onClose]);
  return ref;
}

/** The person's emoji reaction, pinned to the answer's lower corner; clicking removes it. */
export function ReactionBadge({ message }) {
  const react = useAppStore((state) => state.reactToMessage);
  if (!message?.reaction) return null;
  return (
    <button
      type="button"
      onClick={() => react(message.id, message.reaction)}
      className="app-popover absolute -bottom-3 right-3 flex h-6 min-w-6 items-center justify-center rounded-full px-1.5 text-[13px] leading-none transition-transform hover:scale-110 cursor-pointer"
      title="Remove your reaction"
      aria-label={`Your reaction ${message.reaction}. Remove it`}
    >
      {message.reaction}
    </button>
  );
}

/**
 * Response footer directly underneath every AI answer, matching Image 2:
 *   [Copy]  [ThumbsUp]  [ThumbsDown]   22h ago
 * Live relative time updates every 30s, and 👍 / 👎 feed the backend self-learning loop
 * so Chanakya adapts and improves future answers automatically.
 */
export function AnswerToolbar({ message, isLast, copied, isSpeaking = false, onCopy, onSpeak }) {
  const regenerate = useAppStore((state) => state.regenerateMessage);
  const rate = useAppStore((state) => state.rateMessage);
  const react = useAppStore((state) => state.reactToMessage);
  const branch = useAppStore((state) => state.branchFromMessage);
  const continueAnswer = useAppStore((state) => state.continueAnswer);
  const busy = useAppStore((state) => state.isGenerating);

  const [picker, setPicker] = useState(false);
  const [reasonOpen, setReasonOpen] = useState(false);
  const [reasons, setReasons] = useState([]);
  const [note, setNote] = useState('');
  const [learnedToast, setLearnedToast] = useState('');
  const toastTimer = useRef(null);
  useEffect(() => () => clearTimeout(toastTimer.current), []);

  const pickerRef = useDismiss(picker, () => setPicker(false));
  const saved = isSaved(message);
  const copyState = copied === message.id ? 'ok' : copied === `${message.id}:failed` ? 'failed' : '';
  const relativeTime = useRelativeTime(message.createdAt);
  const exactTime = message.createdAt ? new Date(message.createdAt).toLocaleString() : '';

  const showToast = (text) => {
    if (!text) return;
    setLearnedToast(text);
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setLearnedToast(''), 3800);
  };

  const thumbsUp = async () => {
    setReasonOpen(false);
    const wasUp = message.feedback === 'up';
    const result = await rate(message.id, 'up');
    if (result && !wasUp) {
      showToast(result.learnedSummary || 'AI learned: reinforced this response style');
    }
  };

  const thumbsDown = async () => {
    if (message.feedback === 'down') {
      setReasonOpen(false);
      await rate(message.id, 'down');
      return;
    }
    const result = await rate(message.id, 'down');
    setReasons([]);
    setNote('');
    setReasonOpen(true);
    if (result?.learnedSummary) {
      showToast(result.learnedSummary);
    }
  };

  const sendReason = async (event) => {
    event.preventDefault();
    const comment = [reasons.join(', '), note.trim()].filter(Boolean).join(' — ');
    setReasonOpen(false);
    if (!comment) return;
    const result = await rate(message.id, 'down', comment);
    if (result) {
      showToast(result.learnedSummary || 'AI learned from your feedback for next time');
    }
  };

  const primaryBtn =
    'flex h-7 w-7 items-center justify-center rounded-lg text-[var(--app-muted)] transition-colors hover:bg-[var(--app-surface-hover)] hover:text-[var(--app-ink)] cursor-pointer disabled:opacity-40 disabled:cursor-default';

  return (
    <div className="mt-1.5 w-full">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {/* Image 2 core row: [Copy] [ThumbsUp] [ThumbsDown]  22h ago */}
        <div className="flex flex-wrap items-center gap-1">
          <button
            type="button"
            className={primaryBtn}
            onClick={onCopy}
            title="Copy response"
            aria-label={copyState === 'ok' ? 'Copied' : 'Copy response'}
          >
            {copyState === 'ok' ? (
              <Check size={15} className="text-emerald-500" />
            ) : (
              <Copy size={15} />
            )}
          </button>

          {saved && (
            <>
              <button
                type="button"
                className={primaryBtn}
                onClick={thumbsUp}
                aria-pressed={message.feedback === 'up'}
                title="Good answer — AI will learn and keep this style"
                aria-label="Good answer"
                style={
                  message.feedback === 'up'
                    ? { color: '#10b981', background: 'rgba(16, 185, 129, 0.12)' }
                    : undefined
                }
              >
                <ThumbsUp size={15} />
              </button>
              <button
                type="button"
                className={primaryBtn}
                onClick={thumbsDown}
                aria-pressed={message.feedback === 'down'}
                aria-expanded={reasonOpen}
                title="Needs improvement — teach AI how to answer better next time"
                aria-label="Bad answer"
                style={
                  message.feedback === 'down'
                    ? { color: '#f43f5e', background: 'rgba(244, 63, 94, 0.12)' }
                    : undefined
                }
              >
                <ThumbsDown size={15} />
              </button>
            </>
          )}

          {/* Live ticking relative timestamp (e.g., "Just now", "5m ago", "22h ago") */}
          {relativeTime && (
            <span
              className="ml-1.5 select-none text-[12px] font-normal tabular-nums text-[var(--app-muted)]"
              title={exactTime}
            >
              {relativeTime}
            </span>
          )}

          {/* Live confirmation badge (Copy or AI Self-Learning feedback) */}
          {copyState === 'failed' && (
            <span role="status" className="ml-2 text-[11px] font-medium text-red-500">
              Copy failed
            </span>
          )}
          {learnedToast && (
            <span
              role="status"
              className="ml-2 inline-flex items-center gap-1 rounded-full bg-emerald-500/12 px-2 py-0.5 text-[10.5px] font-medium text-emerald-600 dark:text-emerald-400"
            >
              <Sparkles size={10} />
              {learnedToast}
            </span>
          )}
        </div>

        {/* Quiet secondary actions (stay visible while speaking so 1-click stop is always ready) */}
        <div
          className={`flex items-center gap-0.5 transition-opacity ${
            isSpeaking
              ? 'opacity-100'
              : 'opacity-0 group-hover:opacity-100 focus-within:opacity-100'
          }`}
        >
          <button
            type="button"
            className={primaryBtn}
            onClick={onSpeak}
            aria-pressed={isSpeaking}
            title={isSpeaking ? 'Stop speaking' : 'Read aloud'}
            aria-label={isSpeaking ? 'Stop speaking' : 'Read aloud'}
            style={
              isSpeaking
                ? { color: '#ef4444', background: 'rgba(239, 68, 68, 0.14)' }
                : undefined
            }
          >
            {isSpeaking ? <VolumeX size={14} className="animate-pulse" /> : <Volume2 size={14} />}
          </button>

          {saved && (
            <div className="relative" ref={pickerRef}>
              <button
                type="button"
                className={primaryBtn}
                onClick={() => setPicker((open) => !open)}
                aria-haspopup="true"
                aria-expanded={picker}
                title="React with an emoji"
                aria-label="React with an emoji"
              >
                <SmilePlus size={14} />
              </button>
              {picker && (
                <div
                  role="menu"
                  aria-label="Reactions"
                  className="app-popover absolute bottom-9 right-0 z-30 flex gap-0.5 rounded-xl p-1"
                >
                  {REACTIONS.map((emoji) => (
                    <button
                      key={emoji}
                      type="button"
                      role="menuitemradio"
                      aria-checked={message.reaction === emoji}
                      onClick={() => {
                        setPicker(false);
                        react(message.id, emoji);
                      }}
                      className={`flex h-7 w-7 items-center justify-center rounded-lg text-sm transition-transform hover:scale-125 hover:bg-[var(--app-surface-hover)] cursor-pointer ${
                        message.reaction === emoji ? 'bg-[var(--app-surface-hover)]' : ''
                      }`}
                      aria-label={`React ${emoji}`}
                    >
                      {emoji}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          <button
            type="button"
            className={primaryBtn}
            onClick={() => regenerate(message.id)}
            disabled={busy}
            title="Regenerate response (keeps this version)"
            aria-label="Regenerate answer"
          >
            <RefreshCw size={13} />
          </button>

          {saved && (
            <button
              type="button"
              className={primaryBtn}
              onClick={() => branch(message.id)}
              disabled={busy}
              title="Branch into a new chat from here"
              aria-label="Branch into a new chat from here"
            >
              <GitBranch size={13} />
            </button>
          )}

          {saved && isLast && (
            <button
              type="button"
              className={primaryBtn}
              onClick={() => continueAnswer()}
              disabled={busy}
              title="Continue answer"
              aria-label="Continue answer"
            >
              <StepForward size={13} />
            </button>
          )}
        </div>
      </div>

      {/* Live Self-Learning Feedback Form when user clicks Thumbs Down */}
      {reasonOpen && (
        <form
          onSubmit={sendReason}
          className="app-popover mt-2.5 space-y-2.5 rounded-2xl p-3"
          aria-label="Teach AI how to improve next time"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 text-[11.5px] font-semibold">
              <Sparkles size={12} className="text-[var(--app-accent)]" />
              Help AI learn for next time
            </span>
            <button
              type="button"
              onClick={() => setReasonOpen(false)}
              className="rounded-md p-0.5 text-[var(--app-muted)] hover:text-[var(--app-ink)] cursor-pointer"
              aria-label="Close"
            >
              <X size={13} />
            </button>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {FEEDBACK_REASONS.map((reason) => {
              const on = reasons.includes(reason);
              return (
                <button
                  key={reason}
                  type="button"
                  aria-pressed={on}
                  onClick={() =>
                    setReasons((list) =>
                      on ? list.filter((r) => r !== reason) : [...list, reason],
                    )
                  }
                  className={`rounded-full border px-2.5 py-1 text-[10.5px] font-medium transition-colors cursor-pointer ${
                    on
                      ? 'border-rose-500/40 bg-rose-500/12 text-rose-600 dark:text-rose-300'
                      : 'border-[var(--app-border)] bg-[var(--app-surface-soft)] text-[var(--app-ink-2)] hover:border-[var(--app-border-strong)]'
                  }`}
                >
                  {reason}
                </button>
              );
            })}
          </div>
          <label className="sr-only" htmlFor={`feedback-${message.id}`}>
            Tell AI what to do better next time
          </label>
          <textarea
            id={`feedback-${message.id}`}
            value={note}
            onChange={(event) => setNote(event.target.value.slice(0, 600))}
            rows={2}
            placeholder="Tell AI what to do better next time (e.g. 'Use shorter bullet points' or 'Include examples')..."
            className="w-full resize-none rounded-xl border border-[var(--app-border)] bg-[var(--app-surface-soft)] p-2 text-[11.5px] text-[var(--app-ink)] placeholder:text-[var(--app-faint)] focus:border-[var(--app-accent)]"
          />
          <div className="flex items-center justify-between gap-2 text-[11px]">
            <span className="text-[10px] text-[var(--app-muted)]">
              Saved locally to adapt your future answers
            </span>
            <div className="flex gap-1.5">
              <button
                type="button"
                onClick={() => setReasonOpen(false)}
                className="rounded-lg px-2.5 py-1 text-[var(--app-muted)] hover:text-[var(--app-ink)] cursor-pointer"
              >
                Skip
              </button>
              <button
                type="submit"
                disabled={!reasons.length && !note.trim()}
                className="rounded-lg bg-[#4f6ef7] px-3 py-1 font-semibold keep-white hover:brightness-110 disabled:opacity-40 cursor-pointer"
              >
                Teach AI
              </button>
            </div>
          </div>
        </form>
      )}
    </div>
  );
}

/** "Regenerate response", subtle pill under the latest answer. */
export function RegenerateBar({ message }) {
  const regenerate = useAppStore((state) => state.regenerateMessage);
  const busy = useAppStore((state) => state.isGenerating);
  if (!isSaved(message) || busy) return null;
  return (
    <div className="flex justify-center pt-1">
      <button
        type="button"
        onClick={() => regenerate(message.id)}
        className="app-pill group/regen flex items-center gap-2 rounded-full px-4 py-1.5 text-[11.5px] font-medium cursor-pointer"
        title="Ask again; this answer stays as a version you can switch back to"
      >
        <RefreshCw
          size={13}
          className="text-[var(--app-accent)] transition-transform duration-500 group-hover/regen:rotate-180"
        />
        Regenerate response
      </button>
    </div>
  );
}

/**
 * Floating side hover actions beside a user query bubble: Copy + Edit (+ Branch).
 * Appears smoothly on hover / focus-within on the left side of the user's message.
 */
export function QuestionActions({ message, onEdit, onCopy, copied }) {
  const branch = useAppStore((state) => state.branchFromMessage);
  const busy = useAppStore((state) => state.isGenerating);
  const saved = isSaved(message);
  const isCopied = copied === message.id;

  const sideBtn =
    'flex h-7 w-7 items-center justify-center rounded-lg text-[var(--app-muted)] transition-colors hover:bg-[var(--app-surface-hover)] hover:text-[var(--app-ink)] cursor-pointer disabled:opacity-40 disabled:cursor-default';

  return (
    <div
      className={`flex shrink-0 items-center gap-0.5 self-center rounded-xl border border-[var(--app-border)] bg-[var(--app-surface)] px-1 py-0.5 shadow-sm transition-opacity ${
        isCopied ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 focus-within:opacity-100'
      }`}
    >
      <button
        type="button"
        className={sideBtn}
        onClick={onCopy}
        title={isCopied ? 'Copied' : 'Copy prompt'}
        aria-label={isCopied ? 'Copied' : 'Copy prompt'}
      >
        {isCopied ? <Check size={13} className="text-emerald-500" /> : <Copy size={13} />}
      </button>
      {saved && (
        <>
          <button
            type="button"
            className={sideBtn}
            onClick={onEdit}
            disabled={busy}
            title="Edit prompt (keeps original as a version)"
            aria-label="Edit prompt"
          >
            <Pencil size={13} />
          </button>
          <button
            type="button"
            className={sideBtn}
            onClick={() => branch(message.id)}
            disabled={busy}
            title="Branch into a new chat from here"
            aria-label="Branch into a new chat from here"
          >
            <GitBranch size={13} />
          </button>
        </>
      )}
    </div>
  );
}

/** Inline editor for a user question bubble. */
export function QuestionEditor({ message, onDone }) {
  const editMessage = useAppStore((state) => state.editMessage);
  const [text, setText] = useState(message.content || '');
  const [error, setError] = useState('');
  const submit = (event) => {
    event.preventDefault();
    if (!text.trim()) {
      setError('Enter a question first.');
      return;
    }
    onDone();
    editMessage(message.id, text);
  };
  return (
    <form onSubmit={submit} className="space-y-2">
      <label className="sr-only" htmlFor={`edit-${message.id}`}>
        Edit question
      </label>
      <textarea
        id={`edit-${message.id}`}
        value={text}
        onChange={(event) => {
          setText(event.target.value);
          setError('');
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') onDone();
          if (event.key === 'Enter' && !event.shiftKey) submit(event);
        }}
        rows={Math.min(8, Math.max(2, text.split('\n').length))}
        autoFocus
        className="w-full min-w-[16rem] resize-y rounded-xl border border-white/25 bg-black/20 p-2 text-xs text-white outline-none focus:border-white/50"
      />
      {error && <p className="text-[10px] text-amber-200">{error}</p>}
      <div className="flex justify-end gap-2 text-[11px]">
        <button
          type="button"
          onClick={onDone}
          className="rounded-lg px-2.5 py-1 text-white/80 hover:text-white cursor-pointer"
        >
          Cancel
        </button>
        <button
          type="submit"
          className="rounded-lg bg-white/20 px-2.5 py-1 font-semibold text-white hover:bg-white/30 cursor-pointer"
        >
          Send edit
        </button>
      </div>
    </form>
  );
}
