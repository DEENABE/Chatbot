import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import { useAppStore } from '../stores/useAppStore.js';
import { PanelHeader, SearchInput, Select, EmptyState } from '../components/ui/index.js';

const LEVELS = ['blocked', 'read', 'interact', 'modify'];
const LEVEL_LABELS = {
  blocked: 'Blocked',
  read: 'Read only',
  interact: 'Interact',
  modify: 'Modify (confirm each change)',
};
const identity = () => ({
  requestId: crypto.randomUUID(),
  idempotencyKey: crypto.randomUUID(),
});

export default function AppPermissionsPanel() {
  const addConfirmation = useAppStore((state) => state.addConfirmation);
  const loadInstalledApps = useAppStore((state) => state.loadInstalledApps);
  const [apps, setApps] = useState([]);
  const [levels, setLevels] = useState({});
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    setBusy(true);
    setError('');
    try {
      if (!window.toolEngine)
        throw new Error('The desktop tool engine is not available in this window.');
      const result = await window.toolEngine.execute(
        'app',
        'listApps',
        { limit: 100 },
        crypto.randomUUID(),
        identity(),
      );
      const data = result?.data || result;
      if (!result?.success && !data?.apps)
        throw new Error(result?.error?.message || 'Could not list applications.');
      setApps(data.apps || []);
      setLevels(data.levels || {});
      loadInstalledApps(true);
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }, [loadInstalledApps]);

  useEffect(() => {
    load();
  }, [load]);

  const change = async (app, level) => {
    setError('');
    try {
      const result = await window.toolEngine.setAppPermission(app.id, level);
      if (result?.needsConfirmation) {
        addConfirmation({
          confirmationId: result.confirmationId,
          message: result.confirmationMessage || result.message,
          approvalDetails: result.approvalDetails,
          standalone: true,
          onSettled: load,
        });
      } else if (!result?.success)
        throw new Error(result?.error?.message || 'The permission was not changed.');
      else await load();
    } catch (e) {
      setError(e.message);
    }
  };

  const shown = useMemo(
    () => apps.filter((a) => `${a.name} ${a.category}`.toLowerCase().includes(query.toLowerCase())),
    [apps, query],
  );

  return (
    <section className="h-full overflow-y-auto p-5 text-[var(--text-primary)]">
      <div className="mx-auto max-w-3xl space-y-4">
        <PanelHeader
          icon={ShieldCheck}
          title="App Permissions"
          subtitle="Choose how far the assistant may go inside each desktop application. Security-sensitive controls stay blocked at every level, and changing a level always asks you first."
        />

        <div className="ch-surface rounded-[var(--radius-md)] p-3.5">
          <ul className="grid gap-1.5 text-xs text-[var(--text-muted)] sm:grid-cols-2">
            {LEVELS.map((l) => (
              <li key={l}>
                <strong className="text-[var(--text-primary)]">{LEVEL_LABELS[l]}:</strong>{' '}
                {levels[l]}
              </li>
            ))}
          </ul>
        </div>

        <SearchInput
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onClear={() => setQuery('')}
          placeholder="Filter applications…"
          aria-label="Search applications"
        />

        {error && (
          <p
            role="alert"
            className="rounded-xl border border-red-500/25 bg-[var(--status-danger-soft)] px-3.5 py-2.5 text-xs text-[var(--status-danger)]"
          >
            {error}
          </p>
        )}

        {busy && (
          <p role="status" className="text-xs text-[var(--text-muted)]">
            Loading applications...
          </p>
        )}

        <ul className="space-y-2">
          {shown.map((app) => (
            <li
              key={app.id}
              className="ch-surface rounded-[var(--radius-md)] p-3 flex flex-wrap items-center justify-between gap-3"
            >
              <div className="min-w-0 flex-1">
                <strong className="block truncate text-xs font-semibold text-[var(--text-primary)]">
                  {app.name}
                </strong>
                <span className="text-[11px] text-[var(--text-muted)]">{app.category}</span>
              </div>
              <Select
                aria-label={`Permission for ${app.name}`}
                className="w-full sm:w-56"
                value={app.permission}
                disabled={busy}
                onChange={(e) => change(app, e.target.value)}
              >
                {LEVELS.map((l) => (
                  <option key={l} value={l}>
                    {LEVEL_LABELS[l]}
                  </option>
                ))}
              </Select>
            </li>
          ))}
        </ul>

        {!busy && !shown.length && !error && (
          <EmptyState icon={ShieldCheck} title="No applications found" />
        )}
      </div>
    </section>
  );
}
