import React, { useState } from 'react';
import {
  ChevronLeft,
  ChevronRight,
  GitBranch,
  Pencil,
  RefreshCw,
  StepForward,
  ThumbsDown,
  ThumbsUp,
} from 'lucide-react';
import { useAppStore } from '../stores/useAppStore.js';

// CHAT-01 / CHAT-03 controls. They only appear on messages the server has saved (those carry
// siblingIds); a reply still streaming has a temporary id the server doesn't know yet.
export const isSaved = (message) => Array.isArray(message?.siblingIds);

const iconButton =
  'rounded-lg p-1 text-stone-500 hover:bg-white/5 hover:text-white transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-default';

/** ‹ 2 / 3 › between versions of an edited question or a regenerated answer. */
export function VersionSwitcher({ message, align = 'start' }) {
  const switchVersion = useAppStore((state) => state.switchMessageVersion);
  const busy = useAppStore((state) => state.isGenerating);
  if (!isSaved(message) || (message.siblingCount || 1) < 2) return null;
  const index = message.siblingIndex ?? 0;
  return (
    <div
      className={`flex items-center gap-0.5 text-[10px] text-stone-500 ${align === 'end' ? 'justify-end' : ''}`}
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

/** Regenerate, rate, branch and (on the last answer) continue. */
export function AnswerActions({ message, isLast }) {
  const regenerate = useAppStore((state) => state.regenerateMessage);
  const rate = useAppStore((state) => state.rateMessage);
  const branch = useAppStore((state) => state.branchFromMessage);
  const continueAnswer = useAppStore((state) => state.continueAnswer);
  const busy = useAppStore((state) => state.isGenerating);
  if (!isSaved(message)) return null;
  return (
    <>
      <button
        type="button"
        className={iconButton}
        onClick={() => regenerate(message.id)}
        disabled={busy}
        title="Regenerate (keeps this answer as a version)"
        aria-label="Regenerate answer"
      >
        <RefreshCw size={12} />
      </button>
      <button
        type="button"
        className={`${iconButton} ${message.feedback === 'up' ? 'text-emerald-400' : ''}`}
        onClick={() => rate(message.id, 'up')}
        aria-pressed={message.feedback === 'up'}
        title="Good answer"
        aria-label="Good answer"
      >
        <ThumbsUp size={12} />
      </button>
      <button
        type="button"
        className={`${iconButton} ${message.feedback === 'down' ? 'text-red-300' : ''}`}
        onClick={() => rate(message.id, 'down')}
        aria-pressed={message.feedback === 'down'}
        title="Bad answer"
        aria-label="Bad answer"
      >
        <ThumbsDown size={12} />
      </button>
      <button
        type="button"
        className={iconButton}
        onClick={() => branch(message.id)}
        disabled={busy}
        title="Branch: open a new chat from here (this chat stays as it is)"
        aria-label="Branch into a new chat from here"
      >
        <GitBranch size={12} />
      </button>
      {isLast && (
        <button
          type="button"
          className={iconButton}
          onClick={() => continueAnswer()}
          disabled={busy}
          title="Continue a cut-off answer"
          aria-label="Continue the answer"
        >
          <StepForward size={12} />
        </button>
      )}
    </>
  );
}

/** Edit (asks the edited question as a new version) and branch, under a question bubble. */
export function QuestionActions({ message, onEdit }) {
  const branch = useAppStore((state) => state.branchFromMessage);
  const busy = useAppStore((state) => state.isGenerating);
  if (!isSaved(message)) return null;
  return (
    <div className="mt-1 flex items-center justify-end gap-1 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
      <button
        type="button"
        className={iconButton}
        onClick={onEdit}
        disabled={busy}
        title="Edit (the original stays as a version)"
        aria-label="Edit question"
      >
        <Pencil size={12} />
      </button>
      <button
        type="button"
        className={iconButton}
        onClick={() => branch(message.id)}
        disabled={busy}
        title="Branch: open a new chat from here (this chat stays as it is)"
        aria-label="Branch into a new chat from here"
      >
        <GitBranch size={12} />
      </button>
    </div>
  );
}

/** Inline editor that replaces a question bubble's text while editing. */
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
        className="w-full min-w-[16rem] resize-y rounded-lg border border-white/15 bg-black/30 p-2 text-xs text-white outline-none focus:border-white/30"
      />
      {error && <p className="text-[10px] text-red-300">{error}</p>}
      <div className="flex justify-end gap-2 text-[11px]">
        <button
          type="button"
          onClick={onDone}
          className="rounded-md px-2 py-1 text-stone-400 hover:text-white"
        >
          Cancel
        </button>
        <button
          type="submit"
          className="rounded-md bg-white/10 px-2 py-1 text-white hover:bg-white/15"
        >
          Send edit
        </button>
      </div>
    </form>
  );
}
