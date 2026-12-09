import React, { Suspense, useEffect } from 'react';
import {
  Activity,
  CheckCircle2,
  Cpu,
  DatabaseBackup,
  Info,
  Lock,
  Palette,
  ShieldCheck,
  Sliders,
  UserRound,
  X,
} from 'lucide-react';
import { useNavStore } from '../stores/useNavStore.js';
import ProfileSettings from '../profile/ProfileSettings.jsx';
import AppearanceSettings from './AppearanceSettings.jsx';
import ModelsSettingsPanel from './ModelsSettingsPanel.jsx';
import SoftwareSourcesPanel from './SoftwareSourcesPanel.jsx';
import BackupSettings from './BackupSettings.jsx';
import DiagnosticLog from './DiagnosticLog.jsx';
import ChanakyaLogo from '../components/ChanakyaLogo.jsx';

const SystemMonitor = React.lazy(() => import('../dashboard/SystemMonitor.jsx'));

const SECTIONS = [
  { id: 'profile', label: 'Profile', icon: UserRound },
  { id: 'appearance', label: 'Appearance', icon: Palette },
  { id: 'models', label: 'Models', icon: Cpu },
  { id: 'software', label: 'Software', icon: Sliders },
  { id: 'backups', label: 'Backups', icon: DatabaseBackup },
  { id: 'diagnostics', label: 'Diagnostics', icon: Activity },
  { id: 'about', label: 'About', icon: Info },
];

function AboutSettingsPanel() {
  return (
    <div className="space-y-5">
      <div className="flex flex-col items-center gap-3 text-center sm:flex-row sm:text-left">
        <ChanakyaLogo size={54} />
        <div>
          <div className="flex flex-wrap items-center justify-center gap-2 sm:justify-start">
            <h3 className="text-lg font-extrabold tracking-tight text-[var(--text-primary)]">
              Chanakya AI Assistant
            </h3>
            <span className="ch-offline-badge">
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
              100% Offline
            </span>
          </div>
          <p className="mt-1 text-xs text-[var(--text-muted)]">
            Private Enterprise Offline AI Desktop Platform &bull; Version 1.0
          </p>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] p-4">
          <Lock size={17} className="mb-2 text-indigo-400" />
          <div className="text-xs font-bold text-[var(--text-primary)]">Zero Telemetry</div>
          <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-muted)]">
            Chats, document vectors, memories, and credentials remain strictly on this device.
          </p>
        </div>
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] p-4">
          <Cpu size={17} className="mb-2 text-cyan-400" />
          <div className="text-xs font-bold text-[var(--text-primary)]">Local Multi-Model</div>
          <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-muted)]">
            Powered by local Ollama models, LanceDB semantic search, and offline IndicTrans2.
          </p>
        </div>
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] p-4">
          <ShieldCheck size={17} className="mb-2 text-emerald-400" />
          <div className="text-xs font-bold text-[var(--text-primary)]">Enterprise Ready</div>
          <p className="mt-1 text-[11px] leading-relaxed text-[var(--text-muted)]">
            Confirmed desktop tool actions, encrypted local backups, and workspace isolation.
          </p>
        </div>
      </div>

      <div className="flex items-center justify-between rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface-subtle)] px-4 py-3 text-xs text-[var(--text-muted)]">
        <span className="inline-flex items-center gap-2">
          <CheckCircle2 size={14} className="text-emerald-400" />
          &copy; 2026 Chanakya AI. Built for a Smarter Tomorrow.
        </span>
        <span className="font-mono text-[11px] text-[var(--text-faint)]">Local Desktop</span>
      </div>
    </div>
  );
}

export default function SettingsPanel() {
  const settingsTab = useNavStore((state) => state.settingsTab);
  const setSettingsTab = useNavStore((state) => state.setSettingsTab);
  const setTab = useNavStore((state) => state.setTab);
  const current = SECTIONS.some((item) => item.id === settingsTab) ? settingsTab : 'profile';

  useEffect(() => {
    const onKeyDown = (event) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const tag = event.target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      setTab('chat');
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [setTab]);

  return (
    <div className="h-full overflow-y-auto px-4 py-5 sm:px-6 select-none">
      <div className={`mx-auto space-y-5 pb-8 ${current === 'diagnostics' ? 'max-w-6xl' : 'max-w-4xl'}`}>
        <div className="flex items-start justify-between gap-3">
          <div>
            <h1 className="text-xl font-bold tracking-tight text-[var(--text-primary)]">
              Settings
            </h1>
            <p className="mt-0.5 text-xs text-[var(--text-muted)]">
              Profile, appearance, local Ollama models, software sources, backups, and diagnostics.
            </p>
          </div>
          <button
            type="button"
            onClick={() => setTab('chat')}
            aria-label="Close settings"
            title="Back to chat"
            className="app-pill flex h-8 w-8 items-center justify-center rounded-full cursor-pointer"
          >
            <X size={15} />
          </button>
        </div>

        {/* Horizontal Cosmic Pill Tabs */}
        <div
          role="tablist"
          aria-label="Settings sections"
          className="flex flex-wrap gap-1.5 border-b border-[var(--border-subtle)] pb-3.5"
        >
          {SECTIONS.map((item) => {
            const Icon = item.icon;
            const active = current === item.id;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                id={`settings-tab-${item.id}`}
                aria-selected={active}
                aria-controls="settings-panel"
                onClick={() => setSettingsTab(item.id)}
                className={`flex shrink-0 items-center gap-1.5 rounded-full px-4 py-1.5 text-xs font-semibold transition-all cursor-pointer ${
                  active ? 'ch-btn-gradient' : 'app-pill'
                }`}
              >
                <Icon size={13.5} />
                {item.label}
              </button>
            );
          })}
        </div>

        {current === 'diagnostics' ? (
          <div id="settings-panel" role="tabpanel" aria-labelledby="settings-tab-diagnostics">
            <Suspense
              fallback={
                <div className="ch-cosmic-card rounded-3xl p-8 text-center text-xs text-[var(--text-muted)]">
                  Loading Chanakya Diagnostics…
                </div>
              }
            >
              <SystemMonitor embedded />
              <DiagnosticLog embedded />
            </Suspense>
          </div>
        ) : (
          <div
            id="settings-panel"
            role="tabpanel"
            aria-labelledby={`settings-tab-${current}`}
            className="ch-cosmic-card rounded-3xl p-5 sm:p-6"
          >
            {current === 'profile' && <ProfileSettings />}
            {current === 'appearance' && <AppearanceSettings />}
            {current === 'models' && <ModelsSettingsPanel />}
            {current === 'software' && <SoftwareSourcesPanel />}
            {current === 'backups' && <BackupSettings />}
            {current === 'about' && <AboutSettingsPanel />}
          </div>
        )}
      </div>
    </div>
  );
}
