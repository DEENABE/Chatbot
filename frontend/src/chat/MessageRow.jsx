import React, { useMemo } from 'react';
import { CircleStop, FileText, Image as ImageIcon, RotateCcw, Sparkles } from 'lucide-react';
import RichMessage from './RichMessage.jsx';
import GenerationStatus from './GenerationStatus.jsx';
import AnswerProvenance from './AnswerProvenance.jsx';
import ToolActivityCard from './ToolActivityCard.jsx';
import { hasMarkdownTable } from './markdownTables.js';
import { parseMetadata, formatBytes } from '../utils/attachments.js';
import UserAvatar from '../components/UserAvatar.jsx';
import {
  AnswerToolbar,
  LiveTimestamp,
  QuestionActions,
  QuestionEditor,
  ReactionBadge,
  VersionSwitcher,
} from './MessageActions.jsx';

function MessageRowInner({
  message,
  index,
  prevUser,
  isLast,
  isStreamingTurn,
  isGenerating,
  isEditing,
  isCopied,
  isSpeaking,
  animateResponse,
  transcriptWidth,
  accent,
  onCopy,
  onEdit,
  onDoneEdit,
  onSpeak,
  onRetryStopped,
}) {
  const attachments = useMemo(() => parseMetadata(message.attachments), [message.attachments]);
  const wide =
    message.role === 'assistant' &&
    (transcriptWidth === 'wide' || hasMarkdownTable(message.content));

  if (message.role === 'tool') {
    return (
      <div className="flex justify-start pl-10">
        <ToolActivityCard message={message} />
      </div>
    );
  }

  return (
    <div
      className={`flex gap-3.5 ${!isLast ? 'ch-message-virtualized' : ''} ${
        message.role === 'user' ? 'justify-end' : 'justify-start'
      }`}
    >
      {/* Assistant Emblem */}
      {message.role === 'assistant' && (
        <div
          className={`ch-brand-mark mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-[9px] ${
            isStreamingTurn ? 'ai-avatar-active' : ''
          }`}
        >
          <Sparkles size={13} />
        </div>
      )}

      {/* Message Content Column */}
      <div
        className={`group flex min-w-0 flex-col ${
          message.role === 'user' ? 'items-end' : 'items-start'
        } ${wide ? 'w-full max-w-full' : message.role === 'user' ? 'max-w-[78%]' : 'w-full max-w-full'} ${
          message.regenerating ? 'opacity-40' : ''
        }`}
      >
        <div
          className={`flex max-w-full items-center gap-2 ${
            message.role === 'assistant' ? 'w-full' : ''
          }`}
        >
          {/* Hover side actions on the left of a user query bubble */}
          {message.role === 'user' && !isEditing && !isGenerating && (
            <QuestionActions
              message={message}
              copied={isCopied ? message.id : null}
              onCopy={() => onCopy(message)}
              onEdit={() => onEdit(message.id)}
            />
          )}

          <div
            className={`min-w-0 max-w-full ${
              message.role === 'assistant' ? 'w-full' : ''
            } rounded-[var(--radius-lg)] px-4 py-3.5 text-[14px] leading-6 relative transition-all ${
              message.role === 'user'
                ? 'app-user-bubble rounded-tr-sm'
                : `app-ai-bubble rounded-tl-sm ${isStreamingTurn ? 'app-ai-bubble-streaming' : ''}`
            }`}
          >
            {message.role === 'assistant' ? (
              <div className="space-y-2.5">
                <AnswerProvenance
                  message={message}
                  isStreaming={isStreamingTurn}
                />

                <div className="markdown select-text">
                  <RichMessage
                    content={message.content || ''}
                    accent={accent}
                    animate={animateResponse}
                    isStreaming={isStreamingTurn}
                  />
                  {isStreamingTurn && !message.content && <GenerationStatus />}
                  {isStreamingTurn && message.content && <GenerationStatus hasContent />}
                </div>

                {message.stopped && !isStreamingTurn && (
                  <div
                    role="status"
                    className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/25 bg-[var(--status-warning-soft)] px-3 py-2 text-[12px] text-[var(--text-primary)] ${
                      message.content?.trim() ? 'mt-3' : ''
                    }`}
                  >
                    <span className="inline-flex items-center gap-2 font-medium">
                      <CircleStop size={14} className="shrink-0 text-[var(--status-warning)]" />
                      <span>
                        {message.content?.trim()
                          ? 'Response stopped early.'
                          : 'Response stopped before completion.'}
                      </span>
                    </span>
                    {prevUser && !isGenerating && (
                      <button
                        type="button"
                        onClick={() => onRetryStopped(prevUser)}
                        className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-default)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-semibold text-[var(--text-primary)] hover:border-[var(--accent-indigo)] hover:text-[var(--accent-indigo)] active:scale-95 transition-all cursor-pointer"
                      >
                        <RotateCcw size={11} />
                        Retry
                      </button>
                    )}
                  </div>
                )}

                {message.regenerating && (
                  <p className="text-[11px] italic text-[var(--text-muted)]" role="status">
                    Regenerating a new answer…
                  </p>
                )}
              </div>
            ) : isEditing ? (
              <QuestionEditor message={message} onDone={onDoneEdit} />
            ) : (
              <div className="select-text whitespace-pre-wrap break-words text-[13.75px] leading-relaxed">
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

        {/* User timestamp + version switcher */}
        {message.role === 'user' && (
          <div className="mt-1 flex items-center justify-end gap-2 px-1">
            {isCopied && (
              <span
                role="status"
                className="text-[10.5px] font-medium text-[var(--status-success)]"
              >
                Copied
              </span>
            )}
            <VersionSwitcher message={message} align="end" />
            <LiveTimestamp timestamp={message.createdAt} />
          </div>
        )}

        {/* Assistant version switcher */}
        {message.role === 'assistant' && <VersionSwitcher message={message} align="start" />}

        {/* Answer toolbar */}
        {message.role === 'assistant' &&
          message.content &&
          !message.regenerating &&
          !isStreamingTurn && (
            <AnswerToolbar
              message={message}
              isLast={isLast}
              copied={isCopied ? message.id : null}
              isSpeaking={isSpeaking}
              onCopy={() => onCopy(message)}
              onSpeak={() => onSpeak(message)}
            />
          )}
      </div>

      {/* User Avatar */}
      {message.role === 'user' && (
        <UserAvatar className="mt-0.5 h-7 w-7 rounded-full text-xs shrink-0" />
      )}
    </div>
  );
}

const MessageRow = React.memo(MessageRowInner, (prev, next) => {
  return (
    prev.message === next.message &&
    prev.index === next.index &&
    prev.prevUser === next.prevUser &&
    prev.isLast === next.isLast &&
    prev.isStreamingTurn === next.isStreamingTurn &&
    prev.isGenerating === next.isGenerating &&
    prev.isEditing === next.isEditing &&
    prev.isCopied === next.isCopied &&
    prev.isSpeaking === next.isSpeaking &&
    prev.animateResponse === next.animateResponse &&
    prev.transcriptWidth === next.transcriptWidth &&
    prev.accent === next.accent
  );
});

export default MessageRow;
