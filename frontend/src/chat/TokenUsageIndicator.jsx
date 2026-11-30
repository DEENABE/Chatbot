import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { Activity, Gauge, RotateCcw, Sparkles, Zap } from 'lucide-react';
import { useAppStore } from '../stores/useAppStore.js';
import { shortModelName } from './ModelPicker.jsx';

const formatNum = (n) => Math.max(0, Math.round(Number(n) || 0)).toLocaleString();
const formatCompact = (n) => {
  const value = Math.max(0, Math.round(Number(n) || 0));
  if (value >= 10000) return `${(value / 1000).toFixed(1)}k`;
  if (value >= 1000) return `${(value / 1000).toFixed(1)}k`;
  return String(value);
};

/**
 * Claude-inspired live token usage & remaining context ring indicator.
 * Animates in real time as the user types, stages documents, and streams model output,
 * and opens an interactive breakdown popover on click.
 */
export default function TokenUsageIndicator() {
  const activeChatId = useAppStore((state) => state.activeChatId);
  const activeMessages = useAppStore((state) => state.activeMessages);
  const inputText = useAppStore((state) => state.inputText);
  const pendingAttachments = useAppStore((state) => state.pendingAttachments);
  const isGenerating = useAppStore((state) => state.isGenerating);
  const tokenUsageByChat = useAppStore((state) => state.tokenUsageByChat);
  const sessionTokensTotal = useAppStore((state) => state.sessionTokensTotal);
  const modelPreferences = useAppStore((state) => state.modelPreferences);
  const models = useAppStore((state) => state.models);
  const selectedModelId = useAppStore((state) => state.selectedModelId);
  const metrics = useAppStore((state) => state.metrics);
  const createChat = useAppStore((state) => state.createChat);

  const [open, setOpen] = useState(false);
  const rootRef = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    const close = (event) => {
      if (
        event.type === 'keydown' ? event.key === 'Escape' : !rootRef.current?.contains(event.target)
      ) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', close);
    };
  }, [open]);

  const stats = useMemo(() => {
    const serverUsage = activeChatId ? tokenUsageByChat[activeChatId] : null;
    const activeModelId =
      serverUsage?.model || modelPreferences?.generalModel || selectedModelId || '';
    const activeModelObj = models.find((m) => m.id === activeModelId);
    const prefLimit = Number(modelPreferences?.contextWindow) || 8192;
    const modelMax = Number(activeModelObj?.contextWindow) || 0;
    const fallbackLimit =
      prefLimit === 32768 && modelMax > 0 ? Math.min(32768, modelMax) : prefLimit;
    const contextLimit = Math.max(2048, Number(serverUsage?.contextLimit) || fallbackLimit);

    // Estimate existing conversation tokens when backend hasn't sent a final report for this chat yet
    const estimatedHistory = activeMessages.reduce((sum, msg) => {
      if (!msg?.content) return sum;
      return sum + Math.ceil(String(msg.content).length / 3.8) + 12;
    }, 0);

    const promptTokens = serverUsage
      ? Number(serverUsage.promptTokens) || 0
      : estimatedHistory;
    const completionTokens = serverUsage
      ? Number(serverUsage.completionTokens) || 0
      : 0;

    // Live draft & staged attachments contribute immediately as you type or attach files
    const draftTokens = inputText ? Math.ceil(inputText.length / 3.8) : 0;
    const attachmentTokens = (pendingAttachments || []).reduce((sum, item) => {
      if (item.status === 'error') return sum;
      const kb = Math.max(1, Math.round((item.size || 2048) / 1024));
      return sum + Math.min(1200, Math.max(120, Math.round(kb * 18)));
    }, 0);

    const baseUsed = serverUsage
      ? Number(serverUsage.totalTokens) || promptTokens + completionTokens
      : estimatedHistory;
    const usedTokens = Math.min(contextLimit, baseUsed + draftTokens + attachmentTokens);
    const remainingTokens = Math.max(0, contextLimit - usedTokens);
    const usedPct = Math.min(100, Math.round((usedTokens / contextLimit) * 100));
    const remainingPct = Math.max(0, 100 - usedPct);

    const isLive = Boolean(isGenerating || serverUsage?.isLive);
    const tokensPerSec = isLive
      ? metrics.tokensPerSec || serverUsage?.tokensPerSec || 0
      : serverUsage?.tokensPerSec || 0;

    return {
      contextLimit,
      promptTokens,
      completionTokens,
      draftTokens: draftTokens + attachmentTokens,
      usedTokens,
      remainingTokens,
      usedPct,
      remainingPct,
      isLive,
      tokensPerSec,
      modelName: activeModelId ? shortModelName(activeModelId) : 'Auto',
    };
  }, [
    activeChatId,
    activeMessages,
    inputText,
    pendingAttachments,
    isGenerating,
    tokenUsageByChat,
    modelPreferences,
    models,
    selectedModelId,
    metrics.tokensPerSec,
  ]);

  // Color shifts smoothly like Claude's usage ring: indigo/emerald -> amber -> rose
  const ringColor =
    stats.usedPct >= 85 ? '#f43f5e' : stats.usedPct >= 60 ? '#f59e0b' : '#4f6ef7';

  // Compact ring math (20x20, r=7.5)
  const smR = 7.5;
  const smCirc = 2 * Math.PI * smR;
  const smOffset = smCirc * (1 - stats.usedPct / 100);

  // Popover large ring math (64x64, r=26)
  const lgR = 26;
  const lgCirc = 2 * Math.PI * lgR;
  const lgOffset = lgCirc * (1 - stats.usedPct / 100);

  const promptBarPct = Math.min(100, (stats.promptTokens / stats.contextLimit) * 100);
  const outputBarPct = Math.min(
    100 - promptBarPct,
    (stats.completionTokens / stats.contextLimit) * 100,
  );
  const draftBarPct = Math.min(
    100 - promptBarPct - outputBarPct,
    (stats.draftTokens / stats.contextLimit) * 100,
  );

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`Token context usage: ${stats.remainingPct}% remaining (${formatNum(stats.remainingTokens)} tokens left)`}
        title={`${formatNum(stats.remainingTokens)} tokens remaining of ${formatNum(stats.contextLimit)}`}
        className="app-pill flex h-9 items-center gap-2 rounded-full px-2.5 text-xs font-medium cursor-pointer"
      >
        <span className="relative flex h-5 w-5 items-center justify-center">
          <svg className="h-5 w-5 -rotate-90" viewBox="0 0 20 20" aria-hidden="true">
            <circle
              cx="10"
              cy="10"
              r={smR}
              fill="none"
              stroke="currentColor"
              strokeOpacity="0.16"
              strokeWidth="2.4"
            />
            <circle
              cx="10"
              cy="10"
              r={smR}
              fill="none"
              stroke={ringColor}
              strokeWidth="2.4"
              strokeLinecap="round"
              strokeDasharray={smCirc}
              strokeDashoffset={smOffset}
              style={{ transition: 'stroke-dashoffset 0.35s ease, stroke 0.3s ease' }}
            />
          </svg>
          {stats.isLive && (
            <span
              className="absolute h-1.5 w-1.5 rounded-full bg-emerald-400 animate-ping"
              aria-hidden="true"
            />
          )}
        </span>

        <span className="hidden tabular-nums text-[11.5px] font-semibold sm:inline">
          {stats.isLive && stats.tokensPerSec > 0
            ? `${stats.tokensPerSec} t/s`
            : `${stats.remainingPct}% left`}
        </span>
      </button>

      <AnimatePresence>
        {open && (
          <motion.div
            role="dialog"
            aria-label="Live token usage"
            initial={{ opacity: 0, y: 6, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 6, scale: 0.98 }}
            transition={{ duration: 0.14 }}
            className="app-popover absolute right-0 top-full z-50 mt-2 w-80 max-w-[calc(100vw-1.5rem)] rounded-2xl p-4"
          >
            {/* Header */}
            <div className="flex items-center justify-between gap-2 pb-3 border-b border-[var(--app-border)]">
              <div className="flex items-center gap-1.5">
                <Gauge size={14} style={{ color: ringColor }} />
                <span className="text-xs font-semibold">Context &amp; Token Usage</span>
              </div>
              {stats.isLive ? (
                <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-500">
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse" />
                  LIVE
                </span>
              ) : (
                <span className="rounded-full bg-[var(--app-surface-soft)] px-2 py-0.5 text-[10px] font-medium text-[var(--app-muted)]">
                  {stats.modelName}
                </span>
              )}
            </div>

            {/* Claude-style circular gauge + remaining readout */}
            <div className="mt-3.5 flex items-center gap-4">
              <div className="relative flex h-16 w-16 shrink-0 items-center justify-center">
                <svg className="h-16 w-16 -rotate-90" viewBox="0 0 64 64" aria-hidden="true">
                  <circle
                    cx="32"
                    cy="32"
                    r={lgR}
                    fill="none"
                    stroke="currentColor"
                    strokeOpacity="0.12"
                    strokeWidth="5"
                  />
                  <circle
                    cx="32"
                    cy="32"
                    r={lgR}
                    fill="none"
                    stroke={ringColor}
                    strokeWidth="5"
                    strokeLinecap="round"
                    strokeDasharray={lgCirc}
                    strokeDashoffset={lgOffset}
                    style={{ transition: 'stroke-dashoffset 0.35s ease, stroke 0.3s ease' }}
                  />
                </svg>
                <div className="absolute inset-0 flex flex-col items-center justify-center">
                  <span className="text-sm font-bold tabular-nums leading-none">
                    {stats.remainingPct}%
                  </span>
                  <span className="mt-0.5 text-[9px] uppercase tracking-wider text-[var(--app-muted)]">
                    left
                  </span>
                </div>
              </div>

              <div className="min-w-0 flex-1">
                <div className="text-[11px] font-medium text-[var(--app-muted)]">
                  Remaining context
                </div>
                <div className="mt-0.5 text-lg font-bold tabular-nums leading-tight">
                  {formatNum(stats.remainingTokens)}
                  <span className="ml-1 text-[11px] font-normal text-[var(--app-muted)]">
                    tokens
                  </span>
                </div>
                <div className="mt-1 text-[11px] text-[var(--app-muted)] tabular-nums">
                  {formatNum(stats.usedTokens)} / {formatNum(stats.contextLimit)} used (
                  {stats.usedPct}%)
                </div>
              </div>
            </div>

            {/* Segmented live progress bar */}
            <div className="mt-3.5">
              <div className="flex h-2 w-full overflow-hidden rounded-full bg-[var(--app-surface-soft)]">
                <div
                  className="h-full bg-[#4f6ef7] transition-all duration-300"
                  style={{ width: `${promptBarPct}%` }}
                  title={`Prompt & History: ${formatNum(stats.promptTokens)} tokens`}
                />
                <div
                  className="h-full bg-[#8b5cf6] transition-all duration-300"
                  style={{ width: `${outputBarPct}%` }}
                  title={`AI Output: ${formatNum(stats.completionTokens)} tokens`}
                />
                <div
                  className="h-full bg-[#38bdf8] transition-all duration-300"
                  style={{ width: `${draftBarPct}%` }}
                  title={`Draft & Attachments: ${formatNum(stats.draftTokens)} tokens`}
                />
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-[var(--app-muted)]">
                <span className="inline-flex items-center gap-1">
                  <span className="h-2 w-2 rounded-full bg-[#4f6ef7]" />
                  Prompt ({formatCompact(stats.promptTokens)})
                </span>
                <span className="inline-flex items-center gap-1">
                  <span className="h-2 w-2 rounded-full bg-[#8b5cf6]" />
                  Output ({formatCompact(stats.completionTokens)})
                </span>
                {stats.draftTokens > 0 && (
                  <span className="inline-flex items-center gap-1">
                    <span className="h-2 w-2 rounded-full bg-[#38bdf8]" />
                    Draft ({formatCompact(stats.draftTokens)})
                  </span>
                )}
              </div>
            </div>

            {/* Live action telemetry cards */}
            <div className="mt-3.5 grid grid-cols-2 gap-2">
              <div className="rounded-xl border border-[var(--app-border)] bg-[var(--app-surface-soft)] px-2.5 py-2">
                <div className="flex items-center gap-1 text-[10px] text-[var(--app-muted)]">
                  <Zap size={11} className="text-amber-500" />
                  Live Speed
                </div>
                <div className="mt-0.5 text-xs font-semibold tabular-nums">
                  {stats.tokensPerSec > 0 ? `${stats.tokensPerSec} tok/s` : 'Idle'}
                </div>
              </div>
              <div className="rounded-xl border border-[var(--app-border)] bg-[var(--app-surface-soft)] px-2.5 py-2">
                <div className="flex items-center gap-1 text-[10px] text-[var(--app-muted)]">
                  <Activity size={11} className="text-indigo-500" />
                  Session Total
                </div>
                <div className="mt-0.5 text-xs font-semibold tabular-nums">
                  {formatNum(Math.max(sessionTokensTotal, stats.usedTokens))} tok
                </div>
              </div>
            </div>

            {/* Context high warning / quick reset */}
            <div className="mt-3 flex items-center justify-between gap-2 pt-2.5 border-t border-[var(--app-border)]">
              <span className="flex items-center gap-1 text-[10.5px] text-[var(--app-muted)]">
                <Sparkles size={11} className="text-[var(--app-accent)]" />
                {stats.usedPct >= 75
                  ? 'Context is getting full'
                  : 'Updates live as you chat'}
              </span>
              <button
                type="button"
                onClick={() => {
                  setOpen(false);
                  createChat();
                }}
                className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-semibold text-[var(--app-accent)] hover:bg-[var(--app-surface-hover)] transition-colors cursor-pointer"
              >
                <RotateCcw size={11} />
                New chat
              </button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
