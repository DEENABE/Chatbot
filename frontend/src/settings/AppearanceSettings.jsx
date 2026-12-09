import React from 'react';
import { Check, ShieldAlert, ToggleLeft, ToggleRight } from 'lucide-react';
import { useAppStore } from '../stores/useAppStore.js';

const ACCENT_COLORS = [
  { name: 'Cosmic Indigo', value: '#6366f1' },
  { name: 'Electric Violet', value: '#8b5cf6' },
  { name: 'Sky Blue', value: '#3b82f6' },
  { name: 'Emerald', value: '#10b981' },
  { name: 'Royal Gold', value: '#f59e0b' },
];

function ToggleRow({ title, description, checked, onChange, accent }) {
  return (
    <div className="flex items-center justify-between gap-3 text-xs">
      <div>
        <div className="font-semibold text-[var(--text-primary)]">{title}</div>
        <div className="text-[11px] text-[var(--text-muted)]">{description}</div>
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={title}
        onClick={onChange}
        className="shrink-0 text-[var(--text-muted)] transition-colors hover:text-[var(--text-primary)] cursor-pointer"
      >
        {checked ? <ToggleRight size={28} style={{ color: accent }} /> : <ToggleLeft size={28} />}
      </button>
    </div>
  );
}

export default function AppearanceSettings() {
  const settings = useAppStore((state) => state.settings);
  const updateSetting = useAppStore((state) => state.updateSetting);
  const transcriptWidth = useAppStore((state) => state.transcriptWidth);
  const setTranscriptWidth = useAppStore((state) => state.setTranscriptWidth);
  const accent = settings.accentColor || '#6370d6';

  return (
    <div className="space-y-4">
      <div className="space-y-1.5 text-xs">
        <div className="font-semibold text-[var(--text-primary)]">Transcript width</div>
        <div className="text-[11px] text-[var(--text-muted)]">
          Choose how wide chat messages and the composer appear on screen
        </div>
        <div
          role="radiogroup"
          aria-label="Transcript width"
          className="grid grid-cols-3 gap-1.5 pt-1"
        >
          {[
            { id: 'narrow', label: 'Narrow' },
            { id: 'normal', label: 'Normal' },
            { id: 'wide', label: 'Wide' },
          ].map((opt) => {
            const active = transcriptWidth === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                role="radio"
                aria-checked={active}
                onClick={() => setTranscriptWidth(opt.id)}
                className={`h-8 rounded-lg border text-[11.5px] font-semibold transition-all cursor-pointer ${
                  active ? 'app-pill-active text-[var(--text-primary)]' : 'app-pill text-[var(--text-muted)]'
                }`}
                style={active ? { borderColor: accent } : undefined}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
      </div>

      <ToggleRow
        title="Dark interface"
        description="Deep graphite-navy dark theme or warm ivory light theme"
        checked={settings.theme === 'dark'}
        accent={accent}
        onChange={() => updateSetting('theme', settings.theme === 'dark' ? 'light' : 'dark')}
      />
      <ToggleRow
        title="Glass transparency"
        description="Blurred, translucent desktop window background"
        checked={Boolean(settings.transparency)}
        accent={accent}
        onChange={() => updateSetting('transparency', !settings.transparency)}
      />

      {settings.transparency && (
        <div className="space-y-1.5 text-xs">
          <div className="flex justify-between">
            <label htmlFor="window-opacity" className="font-semibold text-[var(--text-primary)]">
              Background opacity
            </label>
            <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
              {Math.round(settings.windowOpacity * 100)}%
            </span>
          </div>
          <input
            id="window-opacity"
            type="range"
            min="0.5"
            max="1.0"
            step="0.02"
            value={settings.windowOpacity}
            onChange={(event) => updateSetting('windowOpacity', Number(event.target.value))}
            className="h-1 w-full cursor-pointer appearance-none rounded-lg bg-[var(--bg-surface-subtle)]"
            style={{ accentColor: accent }}
          />
        </div>
      )}

      <div className="space-y-1.5 text-xs">
        <div className="font-semibold text-[var(--text-primary)]">Accent colour</div>
        <div className="flex gap-2.5 pt-1">
          {ACCENT_COLORS.map((color) => (
            <button
              key={color.value}
              type="button"
              onClick={() => updateSetting('accentColor', color.value)}
              aria-label={color.name}
              aria-pressed={settings.accentColor === color.value}
              title={color.name}
              className="flex h-6 w-6 items-center justify-center rounded-full border transition-all hover:scale-105 active:scale-95 cursor-pointer"
              style={{
                backgroundColor: color.value,
                borderColor:
                  settings.accentColor === color.value ? 'var(--text-primary)' : 'transparent',
              }}
            >
              {settings.accentColor === color.value && (
                <Check size={11} className="text-white keep-white" strokeWidth={3.5} />
              )}
            </button>
          ))}
        </div>
      </div>

      <ToggleRow
        title="Animations"
        description="Smooth transitions and layout motion"
        checked={Boolean(settings.animationsEnabled)}
        accent={accent}
        onChange={() => updateSetting('animationsEnabled', !settings.animationsEnabled)}
      />
      <ToggleRow
        title="Spoken greeting"
        description="Chanakya says its hover greeting aloud"
        checked={Boolean(settings.voiceGreeting)}
        accent={accent}
        onChange={() => updateSetting('voiceGreeting', !settings.voiceGreeting)}
      />

      <div className="mt-2 flex gap-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] p-3 text-[11px] leading-4 text-[var(--text-muted)]">
        <ShieldAlert size={14} style={{ color: accent }} className="mt-0.5 shrink-0" />
        <span>
          Chat history, document indexes and diagnostics stay on this computer. No telemetry is
          sent.
        </span>
      </div>
    </div>
  );
}
