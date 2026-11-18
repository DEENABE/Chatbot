import React, { useCallback, useEffect, useState } from 'react';
import {
  CheckCircle2,
  DatabaseBackup,
  Loader2,
  RotateCcw,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { backups as backupsApi } from '../services/api.js';

const button =
  'inline-flex items-center gap-1.5 rounded-lg border border-white/10 px-3 py-2 text-xs hover:bg-white/5 disabled:opacity-40';
const small =
  'inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-stone-400 hover:bg-white/5 hover:text-white disabled:opacity-40';

const size = (bytes) =>
  bytes >= 1024 ** 3
    ? `${(bytes / 1024 ** 3).toFixed(1)} GB`
    : bytes >= 1024 ** 2
      ? `${(bytes / 1024 ** 2).toFixed(1)} MB`
      : `${Math.max(1, Math.round(bytes / 1024))} KB`;
const when = (iso) => {
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? d.toLocaleString() : '';
};
const errorText = (failure, fallback) => failure?.response?.data?.error || fallback;

/**
 * Settings → Backups (OPS-02): make a snapshot of all local data, check it, and restore it.
 * A restore is staged on the server and applied the next time Chanakya starts; the data from
 * before the restore is kept as its own snapshot.
 */
export default function BackupSettings() {
  const [state, setState] = useState(null);
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState('');
  const [failure, setFailure] = useState('');
  const [restoring, setRestoring] = useState(null);
  const [password, setPassword] = useState('');

  const load = useCallback(async () => {
    try {
      const { data } = await backupsApi.list();
      setState(data);
    } catch (error) {
      setFailure(errorText(error, "Backups couldn't be loaded."));
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  const act = async (key, job, done) => {
    setBusy(key);
    setFailure('');
    setNotice('');
    try {
      const result = await job();
      if (done) setNotice(done(result));
      await load();
      return result;
    } catch (error) {
      setFailure(errorText(error, 'The backup action failed.'));
      return null;
    } finally {
      setBusy('');
    }
  };

  const create = () =>
    act(
      'create',
      () => backupsApi.create(),
      ({ data }) => `Backup made: ${size(data.backup.totalBytes)}.`,
    );
  const verify = (id) =>
    act(
      `verify-${id}`,
      () => backupsApi.verify(id),
      ({ data }) =>
        data.ok ? 'Every file matches its checksum.' : `Problems found: ${data.problems[0]}`,
    );
  const remove = (id) =>
    act(
      `delete-${id}`,
      () => backupsApi.remove(id),
      () => 'Backup deleted.',
    );
  const cancel = () =>
    act(
      'cancel',
      () => backupsApi.cancelRestore(),
      () => 'Restore cancelled.',
    );
  const restore = async (event) => {
    event.preventDefault();
    if (!password) {
      setFailure('Enter your password to restore.');
      return;
    }
    const result = await act(
      `restore-${restoring}`,
      () => backupsApi.restore(restoring, password),
      ({ data }) => data.message,
    );
    if (result) {
      setRestoring(null);
      setPassword('');
    }
  };

  const list = state?.backups || [];
  const pending = state?.pendingRestore;
  const last = state?.lastRestore;

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-white/10 p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h3 className="flex items-center gap-2 text-sm font-semibold text-stone-100">
              <DatabaseBackup size={15} /> Backups
            </h3>
            <p className="mt-1 max-w-md text-xs text-stone-500">
              A backup copies your chats, memories, documents, search indexes and generated files to
              a folder on this PC. Models, runtimes and logs aren't included. The newest 5 are kept.
            </p>
          </div>
          <button type="button" className={button} onClick={create} disabled={!!busy}>
            {busy === 'create' ? (
              <Loader2 size={13} className="animate-spin" />
            ) : (
              <DatabaseBackup size={13} />
            )}
            {busy === 'create' ? 'Backing up…' : 'Back up now'}
          </button>
        </div>
        {busy === 'create' && (
          <p className="mt-2 text-[11px] text-stone-500">Uploads wait until the copy is done.</p>
        )}
      </div>

      {pending && (
        <div
          role="status"
          className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-200"
        >
          <p>
            Restore of the backup from{' '}
            {when(list.find((b) => b.id === pending.backupId)?.createdAt) || pending.backupId} is
            ready. Restart Chanakya to finish it.
          </p>
          <button
            type="button"
            className={`${small} mt-2 text-amber-200`}
            onClick={cancel}
            disabled={!!busy}
          >
            Cancel restore
          </button>
        </div>
      )}
      {last && !pending && (
        <p
          role="status"
          className={`rounded-lg px-3 py-2 text-xs ${last.ok ? 'bg-emerald-500/10 text-emerald-300' : 'bg-red-500/10 text-red-300'}`}
        >
          Last restore ({when(last.at)}): {last.message}
        </p>
      )}
      {notice && (
        <p className="rounded-lg bg-white/[0.04] px-3 py-2 text-xs text-stone-300">{notice}</p>
      )}
      {failure && (
        <p role="alert" className="rounded-lg bg-red-500/10 px-3 py-2 text-xs text-red-300">
          {failure}
        </p>
      )}

      <div className="rounded-xl border border-white/10">
        {!state ? (
          <p className="flex items-center gap-2 p-4 text-xs text-stone-500">
            <Loader2 size={13} className="animate-spin" /> Loading backups…
          </p>
        ) : list.length === 0 ? (
          <p className="p-4 text-xs text-stone-500">No backups yet. Make one before big changes.</p>
        ) : (
          <ul>
            {list.map((b) => (
              <li key={b.id} className="border-t border-white/[0.05] p-3 first:border-t-0">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-xs text-stone-200">
                      {when(b.createdAt)}
                      {b.kind === 'pre-restore' && (
                        <span className="ml-2 rounded bg-white/[0.06] px-1.5 py-0.5 text-[10px] text-stone-400">
                          Before a restore
                        </span>
                      )}
                      {pending?.backupId === b.id && (
                        <span className="ml-2 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-300">
                          Restores at next start
                        </span>
                      )}
                    </p>
                    <p className="text-[11px] text-stone-500">
                      {size(b.totalBytes)} · {b.files} files
                    </p>
                  </div>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      className={small}
                      onClick={() => verify(b.id)}
                      disabled={!!busy}
                    >
                      {busy === `verify-${b.id}` ? (
                        <Loader2 size={12} className="animate-spin" />
                      ) : (
                        <ShieldCheck size={12} />
                      )}
                      Check
                    </button>
                    {state.canRestore && (
                      <button
                        type="button"
                        className={small}
                        onClick={() => {
                          setRestoring(b.id);
                          setPassword('');
                          setFailure('');
                        }}
                        disabled={!!busy}
                      >
                        <RotateCcw size={12} /> Restore
                      </button>
                    )}
                    <button
                      type="button"
                      className={`${small} hover:text-red-300`}
                      onClick={() => remove(b.id)}
                      disabled={!!busy || pending?.backupId === b.id}
                      aria-label={`Delete backup from ${when(b.createdAt)}`}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                </div>
                {restoring === b.id && (
                  <form onSubmit={restore} className="mt-3 rounded-lg bg-black/20 p-3">
                    <p className="text-xs text-stone-300">
                      Restoring replaces every account's chats, memories and documents on this PC
                      with this backup. Your current data is kept as a separate backup, so you can
                      undo it.
                    </p>
                    <label
                      className="mt-2 block text-[11px] text-stone-400"
                      htmlFor={`restore-password-${b.id}`}
                    >
                      Your password
                    </label>
                    <input
                      id={`restore-password-${b.id}`}
                      type="password"
                      autoComplete="current-password"
                      value={password}
                      onChange={(event) => {
                        setPassword(event.target.value);
                        setFailure('');
                      }}
                      className="mt-1 w-full rounded-lg border border-white/10 bg-black/20 p-2 text-sm text-stone-200"
                    />
                    <div className="mt-2 flex gap-2">
                      <button type="submit" className={button} disabled={!!busy}>
                        {busy === `restore-${b.id}` ? (
                          <Loader2 size={13} className="animate-spin" />
                        ) : (
                          <CheckCircle2 size={13} />
                        )}
                        Restore at next start
                      </button>
                      <button type="button" className={button} onClick={() => setRestoring(null)}>
                        Keep current data
                      </button>
                    </div>
                  </form>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
