import React from 'react';
import { usePromptGeneratorStore } from '../stores/usePromptGeneratorStore.js';
import PlatformPills from './PlatformPills.jsx';
import { PLATFORMS, compactPromptPreview, getPlatform } from './promptEngine.js';

/**
 * Dashboard view matching Reference Image 2:
 * - 3 KPI stat cards (Prompts generated, Templates, Categories)
 * - Choose platform card with 6 platform pills + "Open generator" button
 * - Usage by platform horizontal bar chart
 * - Recent prompts list with platform badges
 */
export default function DashboardView() {
  const platform = usePromptGeneratorStore((s) => s.platform);
  const setPlatform = usePromptGeneratorStore((s) => s.setPlatform);
  const openGeneratorWithPlatform = usePromptGeneratorStore((s) => s.openGeneratorWithPlatform);
  const setSection = usePromptGeneratorStore((s) => s.setSection);
  const loadItemIntoGenerator = usePromptGeneratorStore((s) => s.loadItemIntoGenerator);
  const stats = usePromptGeneratorStore((s) => s.stats);
  const history = usePromptGeneratorStore((s) => s.history);

  const usageByPlatform = stats?.usageByPlatform || {};
  const maxUsage = Math.max(
    1,
    ...PLATFORMS.map((p) => Number(usageByPlatform[p.id]) || 0),
  );
  const recentPrompts = history.slice(0, 6);

  return (
    <div className="mx-auto w-full max-w-5xl space-y-4">
      {/* Header */}
      <div>
        <h1 className="text-[22px] font-bold tracking-tight text-[var(--pg-ink)]">Dashboard</h1>
        <p className="mt-0.5 text-[13px] text-[var(--pg-muted)]">
          Welcome. Pick a platform and start building prompts.
        </p>
      </div>

      {/* Top 3 Stat Cards */}
      <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-3">
        <button
          type="button"
          onClick={() => setSection('history')}
          className="pg-card p-4 text-left transition-transform hover:-translate-y-0.5 cursor-pointer"
        >
          <div className="text-[26px] font-bold leading-tight tabular-nums text-[var(--pg-ink)]">
            {stats?.promptsGenerated ?? 0}
          </div>
          <div className="mt-1 text-[12px] text-[var(--pg-muted)]">Prompts generated</div>
        </button>

        <button
          type="button"
          onClick={() => setSection('templates')}
          className="pg-card p-4 text-left transition-transform hover:-translate-y-0.5 cursor-pointer"
        >
          <div className="text-[26px] font-bold leading-tight tabular-nums text-[var(--pg-ink)]">
            {stats?.templatesCount ?? 0}
          </div>
          <div className="mt-1 text-[12px] text-[var(--pg-muted)]">Templates</div>
        </button>

        <button
          type="button"
          onClick={() => setSection('categories')}
          className="pg-card p-4 text-left transition-transform hover:-translate-y-0.5 cursor-pointer"
        >
          <div className="text-[26px] font-bold leading-tight tabular-nums text-[var(--pg-ink)]">
            {stats?.categoriesCount ?? 0}
          </div>
          <div className="mt-1 text-[12px] text-[var(--pg-muted)]">Categories</div>
        </button>
      </div>

      {/* Choose platform Card */}
      <section className="pg-card p-5">
        <h2 className="text-[14px] font-semibold text-[var(--pg-ink)]">Choose platform</h2>
        <p className="mt-1 text-[12.5px] text-[var(--pg-muted)]">
          Each platform gets a prompt structure that suits it.
        </p>

        <div className="mt-3.5">
          <PlatformPills selectedId={platform} onSelect={setPlatform} />
        </div>

        <div className="mt-4">
          <button
            type="button"
            onClick={() => openGeneratorWithPlatform(platform)}
            className="pg-btn-primary inline-flex h-9 items-center justify-center px-4 text-[13px] font-medium cursor-pointer"
          >
            Open generator
          </button>
        </div>
      </section>

      {/* Usage by platform Card */}
      <section className="pg-card p-5">
        <h2 className="text-[14px] font-semibold text-[var(--pg-ink)]">Usage by platform</h2>

        <div className="mt-3 divide-y divide-dashed divide-[var(--pg-row-divider)]">
          {PLATFORMS.map((item) => {
            const count = Number(usageByPlatform[item.id]) || 0;
            const percent = count > 0 ? Math.max(4, Math.round((count / maxUsage) * 100)) : 0;
            return (
              <div
                key={item.id}
                className="flex items-center gap-4 py-2.5 text-[12.5px]"
              >
                <div className="w-36 shrink-0 font-medium text-[var(--pg-ink-2)] sm:w-44">
                  {item.name}
                </div>
                <div className="relative flex min-w-0 flex-1 items-center">
                  <div
                    className="h-1.5 rounded-full transition-all duration-300"
                    style={{
                      width: count > 0 ? `${percent}%` : '8px',
                      backgroundColor: 'var(--pg-bar-fill)',
                    }}
                    title={`${item.name}: ${count}`}
                  />
                </div>
                <div className="w-10 shrink-0 text-right font-medium tabular-nums text-[var(--pg-muted)]">
                  {count}
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* Recent prompts Card */}
      <section className="pg-card p-5">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-[14px] font-semibold text-[var(--pg-ink)]">Recent prompts</h2>
          {history.length > 0 && (
            <button
              type="button"
              onClick={() => setSection('history')}
              className="text-[12px] font-medium text-[var(--pg-muted)] hover:text-[var(--pg-ink)] cursor-pointer"
            >
              View all
            </button>
          )}
        </div>

        {recentPrompts.length === 0 ? (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-dashed border-[var(--pg-card-border)] px-3.5 py-4 text-[12.5px] text-[var(--pg-muted)]">
            <span>No prompts saved yet. Generate a prompt and click &ldquo;Save to history&rdquo;.</span>
            <button
              type="button"
              onClick={() => openGeneratorWithPlatform(platform)}
              className="pg-btn-secondary px-3 py-1.5 text-[12px] font-medium cursor-pointer"
            >
              Create first prompt
            </button>
          </div>
        ) : (
          <div className="mt-2.5 divide-y divide-[var(--pg-row-divider)]">
            {recentPrompts.map((entry) => {
              const pMeta = getPlatform(entry.platform);
              return (
                <button
                  key={entry.id}
                  type="button"
                  onClick={() => loadItemIntoGenerator(entry)}
                  title="Click to load this prompt into the generator"
                  className="flex w-full items-center justify-between gap-3 py-2.5 text-left transition-colors hover:opacity-80 cursor-pointer"
                >
                  <span className="min-w-0 flex-1 truncate text-[12.5px] text-[var(--pg-ink-2)]">
                    {compactPromptPreview(entry.generatedPrompt, 120)}
                  </span>
                  <span className="shrink-0 rounded-md border border-[var(--pg-pill-border)] bg-[var(--pg-pill-bg)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--pg-muted)]">
                    {pMeta.name}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
