import React, { useEffect } from 'react';
import { Palette, UserRound, DatabaseBackup, KeyRound, ShieldCheck, X } from 'lucide-react';
import { useNavStore } from '../stores/useNavStore.js';
import ProfileSettings from '../profile/ProfileSettings.jsx';
import AppearanceSettings from './AppearanceSettings.jsx';
import BackupSettings from './BackupSettings.jsx';
import LicenseSettings from './LicenseSettings.jsx';
import AuditSettings from './AuditSettings.jsx';

const SECTIONS = [
  { id: 'profile', label: 'Profile', icon: UserRound },
  { id: 'appearance', label: 'Appearance', icon: Palette },
  { id: 'backups', label: 'Backups', icon: DatabaseBackup },
  { id: 'license', label: 'License', icon: KeyRound },
  { id: 'audit', label: 'Audit Log', icon: ShieldCheck },
];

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
    <div className="h-full overflow-y-auto p-5">
      <div className="mx-auto max-w-2xl space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-base font-bold">Settings</h2>
            <p className="mt-0.5 text-xs text-[var(--app-muted)]">
              Profile, appearance, local backups, offline license, and compliance audit logs.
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

        <div
          role="tablist"
          aria-label="Settings sections"
          className="flex flex-wrap gap-1.5 border-b border-[var(--app-border)] pb-3"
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
                className={`flex shrink-0 items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-semibold transition-all cursor-pointer ${
                  active ? 'app-pill-active text-[var(--app-accent)]' : 'app-pill'
                }`}
              >
                <Icon size={13} />
                {item.label}
              </button>
            );
          })}
        </div>

        <div
          id="settings-panel"
          role="tabpanel"
          aria-labelledby={`settings-tab-${current}`}
          className="glass-card rounded-2xl p-5"
        >
          {current === 'profile' && <ProfileSettings />}
          {current === 'appearance' && <AppearanceSettings />}
          {current === 'backups' && <BackupSettings />}
          {current === 'license' && <LicenseSettings />}
          {current === 'audit' && <AuditSettings />}
        </div>
      </div>
    </div>
  );
}
