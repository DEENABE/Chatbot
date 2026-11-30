import React, { useCallback, useEffect, useState } from 'react';
import {
  CheckCircle2,
  Download,
  Loader2,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import { auditApi } from '../services/api.js';

const buttonClass =
  'inline-flex items-center gap-1.5 rounded-lg border border-white/10 px-3 py-1.5 text-xs hover:bg-white/5 disabled:opacity-40 cursor-pointer';

const CATEGORIES = ['', 'auth', 'document', 'backup', 'license', 'export', 'admin', 'audit', 'system'];
const OUTCOMES = ['', 'success', 'failure', 'denied'];

const formatTime = (iso) => {
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? d.toLocaleString() : iso || '';
};

export default function AuditSettings() {
  const [data, setData] = useState(null);
  const [category, setCategory] = useState('');
  const [outcome, setOutcome] = useState('');
  const [search, setSearch] = useState('');
  const [verification, setVerification] = useState(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [adminBlocked, setAdminBlocked] = useState(false);

  const load = useCallback(async () => {
    setBusy('load');
    setError('');
    try {
      const params = { limit: 50, offset: 0 };
      if (category) params.category = category;
      if (outcome) params.outcome = outcome;
      if (search.trim()) params.search = search.trim();
      const response = await auditApi.list(params);
      setData(response.data);
      setAdminBlocked(false);
    } catch (err) {
      if (err?.response?.status === 403) {
        setAdminBlocked(true);
      } else {
        setError(err?.response?.data?.error || 'Could not load audit logs.');
      }
    } finally {
      setBusy('');
    }
  }, [category, outcome, search]);

  useEffect(() => {
    load();
  }, [load]);

  const handleVerify = async () => {
    setBusy('verify');
    setError('');
    try {
      const { data: result } = await auditApi.verify();
      setVerification(result);
    } catch (err) {
      setError(err?.response?.data?.error || 'Audit chain verification failed.');
    } finally {
      setBusy('');
    }
  };

  const handleExport = async (format) => {
    setBusy(`export-${format}`);
    setError('');
    try {
      const params = {};
      if (category) params.category = category;
      if (outcome) params.outcome = outcome;
      if (search.trim()) params.search = search.trim();
      const response = await auditApi.exportLogs(format, params);
      const blob = new Blob([response.data], {
        type: format === 'json' ? 'application/json' : 'text/csv',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `chanakya-audit-${new Date().toISOString().slice(0, 10)}.${format}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      await load();
    } catch (err) {
      setError(err?.response?.data?.error || `Failed to export ${format.toUpperCase()} audit log.`);
    } finally {
      setBusy('');
    }
  };

  if (adminBlocked) {
    return (
      <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-4 text-xs space-y-2">
        <div className="flex items-center gap-2 font-semibold text-amber-200">
          <ShieldAlert size={16} /> Admin Access Required
        </div>
        <p className="text-[var(--app-muted)]">
          Global compliance audit logs are restricted to <strong>Admin</strong> accounts. Promote
          your account on the host machine using:
        </p>
        <code className="block rounded-lg bg-black/30 px-3 py-2 font-mono text-[11px]">
          node backend/scripts/set-admin.mjs &lt;your-username&gt;
        </code>
      </div>
    );
  }

  const stats = data?.stats;
  const entries = data?.entries || [];

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-white/10 p-4 space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold">Global Compliance Audit Trail</h3>
            <p className="mt-0.5 text-xs text-[var(--app-muted)]">
              Tamper-evident SHA-256 hash-chained record of auth, documents, exports, backups, and
              license events.
            </p>
          </div>
          <div className="flex flex-wrap gap-1.5">
            <button type="button" onClick={handleVerify} disabled={Boolean(busy)} className={buttonClass}>
              {busy === 'verify' ? (
                <Loader2 size={13} className="animate-spin" />
              ) : (
                <ShieldCheck size={13} />
              )}
              Verify Chain
            </button>
            <button
              type="button"
              onClick={() => handleExport('csv')}
              disabled={Boolean(busy)}
              className={buttonClass}
            >
              <Download size={13} /> CSV
            </button>
            <button
              type="button"
              onClick={() => handleExport('json')}
              disabled={Boolean(busy)}
              className={buttonClass}
            >
              <Download size={13} /> JSON
            </button>
          </div>
        </div>

        {stats && (
          <div className="grid grid-cols-3 gap-2 text-xs">
            <div className="rounded-lg bg-black/15 p-2.5">
              <div className="text-[11px] text-[var(--app-muted)]">Total Events</div>
              <div className="mt-0.5 font-semibold">{stats.total}</div>
            </div>
            <div className="rounded-lg bg-black/15 p-2.5">
              <div className="text-[11px] text-[var(--app-muted)]">Failed Logins (24h)</div>
              <div className="mt-0.5 font-semibold">{stats.failedLogins24h}</div>
            </div>
            <div className="rounded-lg bg-black/15 p-2.5">
              <div className="text-[11px] text-[var(--app-muted)]">Access Denied (24h)</div>
              <div className="mt-0.5 font-semibold">{stats.denied24h}</div>
            </div>
          </div>
        )}

        {verification && (
          <div
            className={`flex items-center gap-2 rounded-lg border px-3 py-2 text-xs ${
              verification.valid
                ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200'
                : 'border-red-500/30 bg-red-500/10 text-red-200'
            }`}
          >
            {verification.valid ? <CheckCircle2 size={14} /> : <ShieldAlert size={14} />}
            <span>{verification.reason}</span>
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2 text-xs">
        <select
          value={category}
          onChange={(e) => setCategory(e.target.value)}
          className="rounded-lg border border-white/10 bg-black/20 px-2.5 py-1.5 text-xs"
        >
          {CATEGORIES.map((c) => (
            <option key={c || 'all'} value={c}>
              {c ? `Category: ${c}` : 'All Categories'}
            </option>
          ))}
        </select>
        <select
          value={outcome}
          onChange={(e) => setOutcome(e.target.value)}
          className="rounded-lg border border-white/10 bg-black/20 px-2.5 py-1.5 text-xs"
        >
          {OUTCOMES.map((o) => (
            <option key={o || 'all'} value={o}>
              {o ? `Outcome: ${o}` : 'All Outcomes'}
            </option>
          ))}
        </select>
        <input
          type="text"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Filter action, user, IP..."
          className="flex-1 min-w-[140px] rounded-lg border border-white/10 bg-black/20 px-2.5 py-1.5 text-xs"
        />
        <button type="button" onClick={load} disabled={Boolean(busy)} className={buttonClass}>
          <RefreshCw size={13} className={busy === 'load' ? 'animate-spin' : ''} />
          Refresh
        </button>
      </div>

      {error && (
        <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-200">
          {error}
        </div>
      )}

      <div className="max-h-80 overflow-auto rounded-xl border border-white/10">
        <table className="w-full text-left text-[11px]">
          <thead className="sticky top-0 bg-black/50 text-[var(--app-muted)] backdrop-blur">
            <tr>
              <th className="px-3 py-2">Time</th>
              <th className="px-3 py-2">Action</th>
              <th className="px-3 py-2">Actor</th>
              <th className="px-3 py-2">Outcome</th>
              <th className="px-3 py-2">IP</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-white/5">
            {entries.length === 0 ? (
              <tr>
                <td colSpan={5} className="px-3 py-6 text-center text-[var(--app-muted)]">
                  No audit events match the selected filters.
                </td>
              </tr>
            ) : (
              entries.map((entry) => (
                <tr key={entry.id} className="hover:bg-white/5">
                  <td className="px-3 py-2 whitespace-nowrap text-[var(--app-muted)]">
                    {formatTime(entry.timestamp)}
                  </td>
                  <td className="px-3 py-2 font-mono">
                    <span className="text-[var(--app-muted)]">{entry.category}:</span>
                    {entry.action}
                  </td>
                  <td className="px-3 py-2">{entry.actorUsername || '—'}</td>
                  <td className="px-3 py-2">
                    <span
                      className={`rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase ${
                        entry.outcome === 'success'
                          ? 'bg-emerald-500/15 text-emerald-300'
                          : entry.outcome === 'denied'
                            ? 'bg-amber-500/15 text-amber-300'
                            : 'bg-red-500/15 text-red-300'
                      }`}
                    >
                      {entry.outcome}
                    </span>
                  </td>
                  <td className="px-3 py-2 font-mono text-[var(--app-muted)]">
                    {entry.ipAddress || '—'}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
