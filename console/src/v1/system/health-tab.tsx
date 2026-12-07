// Health & Upgrade tab inside Global System (`#/v1/system`):
// - `/api/doctor` checks with v1 route remapping
// - Two-step Host Upgrade precheck (with Schema delta confirmation in native `<dialog>`)
// - Online backup (`POST /api/backup`) & restore confirmation (`POST /api/restore/confirm`)
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  DatabaseBackup,
  Download,
  RefreshCw,
  ShieldAlert,
  XCircle,
} from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { Link } from 'react-router';
import { formatTime, fullTime } from '@shared/time.ts';
import { messageOf, post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { invalidateDomains } from '@/lib/query-bus';
import { doctorQuery, hostUpdateQuery, overviewQuery, stateQuery } from '@/lib/queries';
import type { HostUpdateApplyResult, HostUpdateStatus } from '@/lib/types';
import {
  humanizeDisplayPath,
  V1Badge,
  V1Button,
} from '../primitives.tsx';

function remapFixHref(raw: string): string {
  const clean = raw.replace(/^#/, '');
  if (clean.startsWith('/accounts')) return '/v1/compute';
  if (clean.startsWith('/machines')) return '/v1/compute?tab=machines';
  if (clean.startsWith('/inbound')) return '/v1/system/channels';
  if (clean.startsWith('/settings')) return '/v1/system/settings';
  if (clean.startsWith('/wiki')) return '/v1/wiki';
  if (clean.startsWith('/decisions')) return '/v1/inbox';
  return clean;
}

interface MigrationStep2 {
  version: string;
  current_ledger: number;
  target_ledger: number;
  basis: string | null;
  sha256: string;
}

function HostUpgradeDialog({
  open,
  status,
  step2,
  busy,
  error,
  onRunStep1,
  onRunStep2,
  onClose,
}: {
  open: boolean;
  status: HostUpdateStatus;
  step2: MigrationStep2 | null;
  busy: boolean;
  error: string | null;
  onRunStep1: () => Promise<void>;
  onRunStep2: () => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const titleId = useId();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const cancelRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (open) {
      if (!el.open) {
        if (typeof el.showModal === 'function') el.showModal();
        else el.setAttribute('open', '');
      }
      cancelRef.current?.focus();
    } else if (el.open || el.hasAttribute('open')) {
      if (typeof el.close === 'function') el.close();
      else el.removeAttribute('open');
    }
  }, [open, step2]);

  const targetVersion = step2?.version ?? status.latest?.version ?? '';
  const delta = step2 ? Math.max(0, step2.target_ledger - step2.current_ledger) : 0;

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      className="v1-dialog"
      onCancel={(event) => { if (busy) event.preventDefault(); else onClose(); }}
      onClose={(event) => {
        event.currentTarget.returnValue = '';
        if (open) onClose();
      }}
    >
      <div className="flex flex-col gap-3.5 p-5">
        <h2 id={titleId} className="text-sm font-semibold text-[var(--fg-primary)]">
          {step2
            ? t('v1b3.system.upgradeStep2Title', { from: step2.current_ledger, to: step2.target_ledger })
            : t('v1b3.system.upgradeStep1Title', { from: status.current_version, to: targetVersion })}
        </h2>

        <p className="text-xs leading-5 text-[var(--fg-secondary)]">
          {step2
            ? t('v1b3.system.upgradeStep2Desc', { delta })
            : t('v1b3.system.upgradeStep1Desc')}
        </p>

        {step2?.basis ? (
          <div className="rounded-[var(--radius-v1-sm)] border border-[var(--waiting-border)] bg-[var(--state-waiting-soft)] px-3 py-2 text-xs text-[var(--state-waiting)] wrap-anywhere">
            {step2.basis}
          </div>
        ) : null}

        {(step2?.sha256 || status.latest?.sha256) ? (
          <p className="truncate font-mono text-[11px] text-[var(--fg-tertiary)]">
            SHA-256: {step2?.sha256 ?? status.latest?.sha256}
          </p>
        ) : null}

        {error ? (
          <p role="alert" className="rounded-[var(--radius-v1-xs)] bg-[var(--state-failed-soft)] px-2.5 py-1.5 text-xs text-[var(--state-failed)]">
            {error}
          </p>
        ) : null}

        <div className="mt-1 flex items-center justify-end gap-2">
          <V1Button ref={cancelRef} size="sm" variant="secondary" autoFocus disabled={busy} onClick={onClose}>
            {t('common.cancel')}
          </V1Button>
          {step2 ? (
            <V1Button size="sm" variant="danger-solid" disabled={busy} onClick={() => void onRunStep2()}>
              {busy ? t('common.sending') : t('v1b3.system.upgradeStep2Confirm')}
            </V1Button>
          ) : (
            <V1Button size="sm" variant="primary" disabled={busy} onClick={() => void onRunStep1()}>
              {busy ? t('common.sending') : t('v1b3.system.upgradeStep1Confirm')}
            </V1Button>
          )}
        </div>
      </div>
    </dialog>
  );
}

export function SystemHealthTab() {
  const { t } = useI18n();
  const client = useQueryClient();
  const { data: doctor, refetch: refetchDoctor } = useQuery(doctorQuery);
  const { data: updateStatus } = useQuery(hostUpdateQuery);
  const { data: overview } = useQuery(overviewQuery);
  const { data: service } = useQuery(stateQuery);

  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [backupNotice, setBackupNotice] = useState<string | null>(null);
  const [upgradeDialogOpen, setUpgradeDialogOpen] = useState(false);
  const [step2, setStep2] = useState<MigrationStep2 | null>(null);

  const checks = doctor && 'checks' in doctor && doctor.checks ? doctor.checks : [];
  const failCount = checks.filter((c) => c.level === 'fail').length;
  const warnCount = checks.filter((c) => c.level === 'warn').length;
  const backup = overview?.backup;
  const restore = service?.restore ?? overview?.restore ?? null;

  async function handleCheckUpdate(): Promise<void> {
    if (busy) return;
    setBusy('check');
    setError(null);
    try {
      await post('/api/host/update/check', {});
      await client.invalidateQueries({ queryKey: hostUpdateQuery.queryKey });
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(null);
    }
  }

  async function runUpgrade(allowMigration: boolean): Promise<void> {
    if (!updateStatus?.latest || busy) return;
    setBusy('upgrade');
    setError(null);
    try {
      const res = await post<HostUpdateApplyResult>('/api/host/update/apply?confirm=1', {
        version: updateStatus.latest.version,
        allow_ledger_migration: allowMigration,
      });
      if (res.requires_migration_confirm) {
        setStep2({
          version: res.version,
          current_ledger: res.current_ledger,
          target_ledger: res.target_ledger,
          basis: res.basis,
          sha256: res.sha256,
        });
      } else {
        setUpgradeDialogOpen(false);
        setStep2(null);
        await client.invalidateQueries({ queryKey: hostUpdateQuery.queryKey });
      }
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(null);
    }
  }

  async function handleRunBackup(): Promise<void> {
    if (busy) return;
    setBusy('backup');
    setError(null);
    setBackupNotice(null);
    try {
      const res = await post<{ ok: boolean; ledger_bytes?: number; error?: string }>('/api/backup', {});
      if (!res.ok) {
        setError(res.error ?? 'Backup failed');
      } else {
        const kb = res.ledger_bytes ? `${Math.round(res.ledger_bytes / 1024)} KiB` : '—';
        setBackupNotice(t('v1b3.system.backupSuccess', { bytes: kb }));
      }
      await invalidateDomains(client, ['overview', 'state']);
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(null);
    }
  }

  async function handleConfirmRestore(): Promise<void> {
    if (busy) return;
    setBusy('restore');
    setError(null);
    try {
      await post('/api/restore/confirm', {});
      await invalidateDomains(client, ['state', 'overview']);
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(null);
    }
  }

  const canUpgrade = Boolean(updateStatus?.update_available && updateStatus.installed && updateStatus.autostart_managed && !updateStatus.upgrading);
  const canBackup = Boolean(backup?.configured && !backup.running && !service?.dispatch?.recovering && !restore);

  return (
    <div data-slot="v1-system-health" className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable] bg-[var(--surface-primary)]">
      <div className="mx-auto flex w-full max-w-[820px] flex-col divide-y divide-[var(--border-subtle)] px-6 py-7">
        {error ? (
          <p role="alert" className="mb-4 rounded-[var(--radius-v1-sm)] bg-[var(--state-failed-soft)] px-3 py-2 text-xs text-[var(--state-failed)] wrap-anywhere">
            {error}
          </p>
        ) : null}

        {/* Section 1: /api/doctor Diagnostics */}
        <section data-slot="v1-system-doctor" className="flex flex-col gap-3 pb-6">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-semibold text-[var(--fg-primary)]">{t('v1b3.system.doctorTitle')}</h2>
              {failCount === 0 && warnCount === 0 ? (
                <V1Badge tone="success">{t('v1b3.system.doctorAllOk', { count: checks.length })}</V1Badge>
              ) : (
                <V1Badge tone={failCount > 0 ? 'failed' : 'waiting'}>
                  {t('v1b3.system.doctorIssues', { fail: failCount, warn: warnCount })}
                </V1Badge>
              )}
            </div>
            <V1Button size="xs" variant="ghost" onClick={() => void refetchDoctor()}>
              <RefreshCw className="size-3" aria-hidden="true" />
              <span>{t('common.refresh')}</span>
            </V1Button>
          </div>

          {doctor && 'failure' in doctor && doctor.failure ? (
            <p role="alert" className="text-xs text-[var(--state-failed)]">{doctor.failure}</p>
          ) : (
            <div className="flex flex-col divide-y divide-[var(--border-subtle)] border-y border-[var(--border-subtle)]">
              {checks.map((check) => (
                <div key={check.id} className="flex items-start justify-between gap-3 py-2.5 text-xs">
                  <div className="flex min-w-0 items-start gap-2.5">
                    <span className="mt-0.5 flex-none" aria-hidden="true">
                      {check.level === 'ok' ? (
                        <CheckCircle2 className="size-3.5 text-[var(--state-success)]" />
                      ) : check.level === 'warn' ? (
                        <AlertTriangle className="size-3.5 text-[var(--state-waiting)]" />
                      ) : (
                        <XCircle className="size-3.5 text-[var(--state-failed)]" />
                      )}
                    </span>
                    <div className="flex min-w-0 flex-col gap-0.5">
                      <span className="font-medium text-[var(--fg-primary)]">{humanizeDisplayPath(check.title)}</span>
                      <span className="text-[var(--fg-secondary)] wrap-anywhere">{humanizeDisplayPath(check.text)}</span>
                    </div>
                  </div>
                  {check.fix ? (
                    <Link
                      to={remapFixHref(check.fix.href)}
                      className="inline-flex flex-none items-center gap-0.5 text-xs text-[var(--fg-secondary)] no-underline hover:text-[var(--fg-primary)]"
                    >
                      <span>{t('v1b3.system.doctorFixBtn')}</span>
                      <ArrowUpRight className="size-3" aria-hidden="true" />
                    </Link>
                  ) : null}
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Section 2: Two-Step Host Upgrade Precheck */}
        <section data-slot="v1-system-upgrade" className="flex flex-col gap-3 py-6">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-col gap-1">
              <h2 className="text-sm font-semibold text-[var(--fg-primary)]">{t('v1b3.system.upgradeTitle')}</h2>
              {updateStatus ? (
                <p className="font-mono text-xs text-[var(--fg-secondary)] tabular-nums">
                  {t('v1b3.system.upgradeCurrent', {
                    version: updateStatus.current_version,
                    ledger: updateStatus.current_ledger,
                  })}
                </p>
              ) : null}
            </div>

            <div className="flex items-center gap-2">
              <V1Button size="sm" variant="secondary" disabled={Boolean(busy)} onClick={() => void handleCheckUpdate()}>
                <RefreshCw className="size-3.5" aria-hidden="true" />
                <span>{t('v1b3.system.upgradeCheckBtn')}</span>
              </V1Button>
              {updateStatus?.update_available && updateStatus.latest ? (
                <V1Button
                  size="sm"
                  variant="primary"
                  disabled={!canUpgrade || Boolean(busy)}
                  onClick={() => { setStep2(null); setError(null); setUpgradeDialogOpen(true); }}
                >
                  <Download className="size-3.5" aria-hidden="true" />
                  <span>{t('v1b3.system.upgradeStep1Btn')}</span>
                </V1Button>
              ) : null}
            </div>
          </div>

          {updateStatus ? (
            <div className="flex flex-wrap items-center gap-2 text-xs">
              {updateStatus.update_available && updateStatus.latest ? (
                <V1Badge tone="running">
                  {t('v1b3.system.upgradeAvailable', { version: updateStatus.latest.version })}
                </V1Badge>
              ) : (
                <V1Badge tone="success">{t('v1b3.system.upgradeUpToDate')}</V1Badge>
              )}
              {!updateStatus.installed ? (
                <span className="text-[var(--fg-tertiary)]">{t('set.hostUpdate.sourceMode')}</span>
              ) : null}
              {updateStatus.last_result ? (
                <span className="text-[var(--fg-secondary)]">
                  {updateStatus.last_result.ok
                    ? t('set.hostUpdate.lastResultOk', {
                      from: updateStatus.last_result.from ?? '?',
                      to: updateStatus.last_result.to,
                      at: formatTime(updateStatus.last_result.at),
                    })
                    : updateStatus.last_result.rolled_back
                      ? t('set.hostUpdate.lastResultRollback', {
                        to: updateStatus.last_result.to,
                        inUse: updateStatus.last_result.in_use ?? '?',
                        at: formatTime(updateStatus.last_result.at),
                      })
                      : t('set.hostUpdate.lastResultFail', {
                        to: updateStatus.last_result.to,
                        at: formatTime(updateStatus.last_result.at),
                      })}
                </span>
              ) : null}
            </div>
          ) : null}
        </section>

        {/* Section 3: Online Backup & Restore */}
        <section data-slot="v1-system-backup" className="flex flex-col gap-3 pt-6">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-col gap-1">
              <h2 className="text-sm font-semibold text-[var(--fg-primary)]">{t('v1b3.system.backupTitle')}</h2>
              <p className="text-xs text-[var(--fg-secondary)]">
                {!backup?.configured
                  ? t('v1b3.system.backupUnconfigured')
                  : backup.last_ok_at
                    ? t('v1b3.system.backupLastOk', { at: fullTime(backup.last_ok_at) })
                    : t('v1b3.system.backupNever')}
              </p>
            </div>
            <V1Button
              size="sm"
              variant="secondary"
              disabled={!canBackup || Boolean(busy)}
              onClick={() => void handleRunBackup()}
            >
              <DatabaseBackup className="size-3.5" aria-hidden="true" />
              <span>{busy === 'backup' || backup?.running ? t('v1b3.system.backupRunning') : t('v1b3.system.backupRunBtn')}</span>
            </V1Button>
          </div>

          {backupNotice ? (
            <p role="status" className="rounded-[var(--radius-v1-sm)] bg-[var(--state-success-soft)] px-3 py-2 text-xs text-[var(--state-success)]">
              {backupNotice}
            </p>
          ) : null}

          {backup?.last_error ? (
            <p role="alert" className="rounded-[var(--radius-v1-sm)] bg-[var(--state-failed-soft)] px-3 py-2 text-xs text-[var(--state-failed)]">
              {backup.last_error.text}
            </p>
          ) : null}

          {restore ? (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-v1-sm)] border border-[var(--waiting-border)] bg-[var(--state-waiting-soft)] px-3.5 py-2.5 text-xs text-[var(--state-waiting)]">
              <span className="inline-flex items-center gap-2">
                <ShieldAlert className="size-4 flex-none" aria-hidden="true" />
                <span>{t('v1b3.compute.recoveryHeldTasks', { count: restore.held_tasks.length })}</span>
              </span>
              <V1Button
                size="xs"
                variant="secondary"
                disabled={restore.held_tasks.length > 0 || Boolean(busy)}
                onClick={() => void handleConfirmRestore()}
              >
                {t('core.shell.restoreConfirm')}
              </V1Button>
            </div>
          ) : null}
        </section>
      </div>

      {updateStatus ? (
        <HostUpgradeDialog
          open={upgradeDialogOpen}
          status={updateStatus}
          step2={step2}
          busy={busy === 'upgrade'}
          error={error}
          onRunStep1={() => runUpgrade(false)}
          onRunStep2={() => runUpgrade(true)}
          onClose={() => { if (busy !== 'upgrade') { setUpgradeDialogOpen(false); setStep2(null); } }}
        />
      ) : null}
    </div>
  );
}
