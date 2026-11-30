import React, { useCallback, useEffect, useState } from 'react';
import {
  CheckCircle2,
  Copy,
  KeyRound,
  Loader2,
  Network,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Upload,
} from 'lucide-react';
import { licenseApi } from '../services/api.js';

const buttonClass =
  'inline-flex items-center gap-1.5 rounded-lg border border-white/10 px-3 py-2 text-xs hover:bg-white/5 disabled:opacity-40 cursor-pointer';

const formatDate = (iso) => {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? d.toLocaleDateString() : iso;
};

export default function LicenseSettings() {
  const [info, setInfo] = useState(null);
  const [licenseText, setLicenseText] = useState('');
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);

  const load = useCallback(async () => {
    try {
      const { data } = await licenseApi.status();
      setInfo(data);
    } catch (err) {
      setError(err?.response?.data?.error || 'Could not load license details.');
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const handleCopyMachineId = async () => {
    if (!info?.machineId) return;
    try {
      await navigator.clipboard.writeText(info.machineId);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setError('Could not copy Machine ID to clipboard.');
    }
  };

  const handleFileUpload = async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      setLicenseText(text);
      setError('');
    } catch {
      setError('Failed to read selected license file.');
    } finally {
      event.target.value = '';
    }
  };

  const handleInstall = async (event) => {
    event.preventDefault();
    if (!licenseText.trim()) {
      setError('Paste a signed license JSON/Base64 string or upload a .lic file.');
      return;
    }
    setBusy('install');
    setError('');
    setNotice('');
    try {
      const { data } = await licenseApi.install(licenseText.trim());
      setInfo(data);
      setLicenseText('');
      setNotice(`License ${data.licenseId} installed for ${data.customer}.`);
    } catch (err) {
      setError(err?.response?.data?.error || 'License verification failed.');
    } finally {
      setBusy('');
    }
  };

  const handleRemove = async () => {
    setBusy('remove');
    setError('');
    setNotice('');
    try {
      await licenseApi.remove();
      setNotice('Stored license file removed.');
      await load();
    } catch (err) {
      setError(err?.response?.data?.error || 'Could not remove license.');
    } finally {
      setBusy('');
    }
  };

  const isHealthy = info?.valid || info?.enforcement === 'off';

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-white/10 p-4 space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-start gap-2.5">
            {isHealthy ? (
              <ShieldCheck size={18} className="mt-0.5 text-emerald-400 shrink-0" />
            ) : (
              <ShieldAlert size={18} className="mt-0.5 text-amber-400 shrink-0" />
            )}
            <div>
              <h3 className="text-sm font-semibold">Offline Enterprise License</h3>
              <p className="mt-0.5 text-xs text-[var(--app-muted)]">
                Ed25519 cryptographically verified offline — zero internet required.
              </p>
            </div>
          </div>
          <span
            className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold uppercase tracking-wide ${
              info?.valid
                ? 'bg-emerald-500/15 text-emerald-300'
                : info?.enforcement === 'off'
                  ? 'bg-sky-500/15 text-sky-300'
                  : 'bg-amber-500/15 text-amber-300'
            }`}
          >
            {info ? `${info.status} (${info.enforcement})` : 'Loading...'}
          </span>
        </div>

        {info && (
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 text-xs">
            <div className="rounded-lg bg-black/15 p-2.5">
              <div className="text-[11px] text-[var(--app-muted)]">Customer / Tier</div>
              <div className="mt-0.5 font-medium">
                {info.customer ? `${info.customer} (${info.tier})` : 'No license installed'}
              </div>
            </div>
            <div className="rounded-lg bg-black/15 p-2.5">
              <div className="text-[11px] text-[var(--app-muted)]">Seats Used</div>
              <div className="mt-0.5 font-medium">
                {info.activeUsers ?? 0} / {info.maxUsers ? info.maxUsers : 'Unlimited'}
              </div>
            </div>
            <div className="rounded-lg bg-black/15 p-2.5">
              <div className="text-[11px] text-[var(--app-muted)]">Valid Until</div>
              <div className="mt-0.5 font-medium">
                {formatDate(info.expiresAt)}
                {typeof info.daysRemaining === 'number' && info.expiresAt
                  ? ` (${info.daysRemaining}d left)`
                  : ''}
              </div>
            </div>
            <div className="rounded-lg bg-black/15 p-2.5">
              <div className="text-[11px] text-[var(--app-muted)] flex items-center gap-1">
                <Network size={12} /> Deployment Mode
              </div>
              <div className="mt-0.5 font-medium uppercase">
                {info.deployMode || 'local'}
                {info.deployModes?.length ? ` (licensed: ${info.deployModes.join(', ')})` : ''}
              </div>
            </div>
          </div>
        )}

        {info?.modules?.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            <span className="text-[var(--app-muted)]">Licensed modules:</span>
            {info.modules.map((mod) => (
              <span
                key={mod}
                className="rounded-md border border-white/10 bg-white/5 px-2 py-0.5 font-mono"
              >
                {mod}
              </span>
            ))}
          </div>
        )}

        {info?.machineId && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-white/10 bg-black/20 px-3 py-2 text-xs">
            <div>
              <span className="text-[var(--app-muted)] mr-2">Machine ID:</span>
              <code className="font-mono text-[11px]">{info.machineId}</code>
            </div>
            <button type="button" onClick={handleCopyMachineId} className={buttonClass}>
              {copied ? <CheckCircle2 size={13} className="text-emerald-400" /> : <Copy size={13} />}
              {copied ? 'Copied' : 'Copy'}
            </button>
          </div>
        )}

        {info?.warning && (
          <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
            {info.warning}
          </div>
        )}
      </div>

      {notice && (
        <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-200">
          {notice}
        </div>
      )}
      {error && (
        <div className="rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-200">
          {error}
        </div>
      )}

      {info?.canManage && (
        <form onSubmit={handleInstall} className="rounded-xl border border-white/10 p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-semibold">
              <KeyRound size={14} /> Install Signed License (.lic)
            </div>
            <label className={buttonClass}>
              <Upload size={13} /> Load .lic File
              <input
                type="file"
                accept=".lic,.json,.txt"
                onChange={handleFileUpload}
                className="hidden"
              />
            </label>
          </div>

          {!info.publicKeyConfigured && (
            <p className="text-[11px] text-amber-300">
              Configure <code>LICENSE_PUBLIC_KEY_FILE</code> or <code>LICENSE_PUBLIC_KEY</code> in{' '}
              <code>backend/.env</code> before installing a signed license file.
            </p>
          )}

          <textarea
            rows={5}
            value={licenseText}
            onChange={(e) => setLicenseText(e.target.value)}
            placeholder="Paste signed chanakya.lic JSON or Base64 license key..."
            className="w-full rounded-lg border border-white/10 bg-black/20 p-2.5 font-mono text-[11px] focus:outline-none focus:border-white/30"
          />

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="submit"
              disabled={Boolean(busy) || !info.publicKeyConfigured}
              className={buttonClass}
            >
              {busy === 'install' ? <Loader2 size={13} className="animate-spin" /> : <KeyRound size={13} />}
              Verify & Install License
            </button>
            {info.licenseId && (
              <button
                type="button"
                onClick={handleRemove}
                disabled={Boolean(busy)}
                className={`${buttonClass} text-red-300 hover:border-red-400/40`}
              >
                {busy === 'remove' ? <Loader2 size={13} className="animate-spin" /> : <Trash2 size={13} />}
                Remove License
              </button>
            )}
          </div>
        </form>
      )}
    </div>
  );
}
