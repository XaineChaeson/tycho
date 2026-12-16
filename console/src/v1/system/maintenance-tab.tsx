import { BackupPreview } from '../storage-space';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { DatabaseBackup, Download, RefreshCw, ShieldAlert } from 'lucide-react';
import { useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { formatTime, fullTime } from '@shared/time.ts';
import { DirPickerDialog } from '@/components/dir-picker';
import { api, messageOf, post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { invalidateDomains } from '@/lib/query-bus';
import { accountsQuery, hostUpdateQuery, overviewQuery, settingsQuery, stateQuery } from '@/lib/queries';
import type { HostUpdateApplyResult } from '@/lib/types';
import { humanizeDisplayPath, isBareUlid, V1Badge, V1Button } from '../primitives';
import { SettingEditor, type SettingDraft } from './setting-editor';
import { HostUpgradeDialog, type MigrationStep2 } from './upgrade-dialog';

export function SystemMaintenanceTab() {
  const { t } = useI18n();
  const client = useQueryClient();
  const { data: updateStatus, error: updateError } = useQuery(hostUpdateQuery);
  const { data: overview, error: overviewError } = useQuery(overviewQuery);
  const { data: service, error: stateError } = useQuery(stateQuery);

  const { data: devices, error: machineError } = useQuery(accountsQuery);
  const [params] = useSearchParams();
  const [backupDraft, setBackupDraft] = useState<SettingDraft | null>(null);
  const { data: settings, error: settingsError } = useQuery(settingsQuery);
  const host = devices?.machines?.find(machine => machine.id === devices.host_machine);
  const backupSetting = settings?.settings.find(s => s.key === 'backup.dir');
  const desktop = useQuery({
    queryKey: ['desktop-release-manifest'],
    queryFn: ({signal}) => api<{version: string | null; platforms?: Record<string, {
      filename: string; url: string; installer_filename?: string; installer_url?: string;
    }>}>('/api/desktop/latest', {signal}),
    enabled: false, retry: false,
  });
  const [pickDir, setPickDir] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [restartNotice, setRestartNotice] = useState<string | null>(null);
  const [backupNotice, setBackupNotice] = useState<string | null>(null);
  const [upgradeDialogOpen, setUpgradeDialogOpen] = useState(false);
  const [step2, setStep2] = useState<MigrationStep2 | null>(null);

  const machineLabel = (machine: { id: string; host?: string | null; note?: string | null }) => {
    const id = machine.id.trim();
    if (id && !isBareUlid(id)) return humanizeDisplayPath(id);
    return humanizeDisplayPath(machine.host?.trim() || machine.note?.trim() || id);
  };
  const backupDirty = Boolean(backupSetting && backupDraft !== null && String(backupDraft) !== String(backupSetting.value ?? ''));
  const backup = overview?.backup;
  const restore = service ? service.restore : overview?.restore;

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
        version: allowMigration && step2 ? step2.version : updateStatus.latest.version,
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
        setError(res.error ?? t('w3b.system.backupFailed'));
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

  const canUpgrade = Boolean(updateStatus?.update_available && !updateStatus.check_error && updateStatus.installed && updateStatus.autostart_managed && !updateStatus.upgrading);
  const canBackup = Boolean(backup?.configured && !backup.running && service?.dispatch && !service.dispatch.recovering && !service.dispatch.degraded && !restore);

  return (
    <div data-slot="v1-system-maintenance" className="min-w-0">
      <div className="grid min-w-0 gap-5">
        {error ? (
          <p role="alert" className="col-span-full rounded-[var(--radius-v1-sm)] bg-[var(--state-failed-soft)] px-3 py-2 text-xs text-[var(--state-failed)] wrap-anywhere">
            {error}
          </p>
        ) : null}

        <section data-slot="v1-system-upgrade" className="flex flex-col gap-3">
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
              <Link to="/compute?tab=machines" className="text-xs font-medium text-link underline">{t('v1b3.compute.versionMatrix')}</Link>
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
                  <span>{t('w3b.system.upgradeTo',{version:updateStatus.latest.version})}</span>
                </V1Button>
              ) : null}
            </div>
          </div>

          {updateError && <p role="alert">{messageOf(updateError)}</p>}
          {updateStatus ? (
            <div className="flex flex-wrap items-center gap-2 text-xs">
              {updateStatus.check_error || !updateStatus.last_checked_at || !updateStatus.latest ? (
                <span>{updateStatus.check_error || t('w3b.system.unverified')}</span>
              ) : updateStatus.update_available ? (
                <V1Badge tone="running">
                  {t('v1b3.system.upgradeAvailable', { version: updateStatus.latest!.version })}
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

        <section data-slot="v1-system-backup" className="flex flex-col gap-3 border-t border-border pt-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-col gap-1">
              <h2 className="text-sm font-semibold text-[var(--fg-primary)]">{t('v1b3.system.backupTitle')}</h2>
              <p className="text-xs text-[var(--fg-secondary)]">
                {!backup ? t('w3b.system.unverified') : !backup.configured
                  ? t('systemSections.noBackupDirectory')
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

          <BackupPreview />
          {(stateError || overviewError) && <p role="alert">{messageOf(stateError || overviewError)}</p>}
          {settingsError && <p role="alert">{messageOf(settingsError)}</p>}
          {backupSetting && <details key={params.get('setting')} open={params.get('setting') === 'backup.dir'} data-dirty={backupDirty ? 'true' : undefined} className="text-xs">
            <summary className="cursor-pointer py-2 font-medium">
              <span className="inline-flex items-center gap-1.5">
                {backupDirty && <span aria-hidden="true" title={t('set.dirtyDotTitle')} className="inline-block size-1.5 rounded-full bg-[var(--accent)]" />}
                <span>{backupSetting.title}</span>
                {backupDirty && <V1Badge tone="waiting">{t('proj.settings.unsavedBadge')}</V1Badge>}
              </span>
              <span className={backupDirty ? 'ml-2 break-all font-medium text-[var(--accent)]' : 'ml-2 break-all font-normal text-muted-foreground'}>
                {humanizeDisplayPath(String((backupDirty ? backupDraft : backupSetting.value) || t('systemSections.unset')))}
              </span>
            </summary>
            <SettingEditor setting={backupSetting} draft={backupDraft} onDraftChange={setBackupDraft} />
            {host?.node?.connected && <V1Button size="sm" variant="ghost" onClick={() => setPickDir(true)}>{t('w3b.system.pickDirectory')}</V1Button>}
          </details>}
          {host && <DirPickerDialog open={pickDir} onOpenChange={setPickDir} machineUid={host.uid} machineName={host.id}
            initialPath={String(backupDraft ?? backupSetting?.value ?? '')} onSelect={setBackupDraft} />}
          {backup?.last_ok_incomplete && <p className="text-xs">{t('core.home.backupIncompleteNote')}</p>}
          {backupNotice ? (
            <p role="status" className="rounded-[var(--radius-v1-sm)] bg-[var(--state-success-soft)] px-3 py-2 text-xs text-[var(--state-success)]">
              {backupNotice}
            </p>
          ) : null}

          {backup?.last_error ? (
            <p role="alert" className="rounded-[var(--radius-v1-sm)] bg-[var(--state-failed-soft)] px-3 py-2 text-xs text-[var(--state-failed)]">
              {fullTime(backup.last_error.at)} · {backup.last_error.text}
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
        <details open data-slot="v1-system-versions" className="border-t border-border pt-4 text-sm"><summary className="cursor-pointer font-medium">{t('systemSections.versions')}</summary><div className="grid gap-3 py-4 text-xs">
          <h2 className="text-sm font-semibold">{t('w3b.system.nodes')}</h2>
          {machineError ? <p role="alert">{humanizeDisplayPath(messageOf(machineError))}</p> : !devices?.machines?.length ? <p>{t('w3b.system.noReports')}</p> : devices.machines.map(machine =>
            <div key={machine.uid} className="flex flex-wrap justify-between gap-2 border-b border-border py-2">
              <Link to={'/compute?tab=machines&machine=' + encodeURIComponent(machine.uid)}>{machineLabel(machine)}</Link>
              <span className="font-mono text-muted-foreground tabular-nums">{machine.node?.release?.version ?? t('w3b.system.noReports')}{machine.node?.release?.upgrade && ' · ' + humanizeDisplayPath(machine.node.release.upgrade.detail)}</span>
            </div>)}
          <h2 className="mt-3 text-sm font-semibold">{t('w3b.system.executors')}</h2>
          {!devices?.machines?.some(m => m.node?.executors?.executors?.length) && <p>{t('w3b.system.noReports')}</p>}
          {devices?.machines?.flatMap(m => (m.node?.executors?.executors ?? []).map(e => <div key={m.uid + e.executor} className="flex flex-wrap justify-between gap-2 border-b border-border py-2">
            <Link to={'/compute?tab=machines&machine=' + encodeURIComponent(m.uid)}>{machineLabel(m)} · {e.executor}</Link>
            <span className="font-mono text-muted-foreground tabular-nums">{humanizeDisplayPath(e.version ?? e.error ?? t('w3b.system.unverified'))}</span>
          </div>))}
        </div></details>
        <details className="border-t border-border pt-4 text-sm">
          <summary className="cursor-pointer font-medium">{t('w3b.system.desktop')}</summary><div className="grid gap-3 py-4 text-xs">
          {desktop.data?.version ? <>
            <span>{desktop.data.version}</span>
            {Object.entries(desktop.data.platforms ?? {}).map(([platform, asset]) => <div key={platform} className="flex flex-wrap items-center gap-2">
              <a className="break-all underline" href={asset.url}>{asset.filename}</a>
              {asset.installer_url && <a className="break-all underline" href={asset.installer_url}>{asset.installer_filename}</a>}
            </div>)}
          </> : updateStatus?.desktop ? <>
            <span>{updateStatus.desktop.shell_version}</span>
            {Object.values(updateStatus.desktop.assets).map(asset => asset && <a key={asset.url} className="break-all underline" href={asset.url}>{asset.name}</a>)}
          </> : <p>{t('w3b.system.unverified')}</p>}
          {desktop.error && <p role="alert">{messageOf(desktop.error)}</p>}
          {desktop.data && !desktop.data.version && <p role="status">{t('w3b.system.noDesktop')}</p>}
          <V1Button size="xs" className="justify-self-start" disabled={desktop.isFetching} onClick={() => void desktop.refetch()}>{t('w3b.system.desktopLookup')}</V1Button>
        </div></details>
        <section className="flex flex-wrap items-center justify-between gap-4 border-t border-border py-4">
          <div className="grid gap-1"><h3 className="text-sm font-semibold">{t('systemSections.restart')}</h3>
            <p className="text-xs text-muted-foreground">{t('systemSections.restartScope')}</p></div>
          <V1Button size="sm" variant="secondary" disabled={Boolean(busy)} onClick={async () => {
            setBusy('restart');
            setError(null);
            setRestartNotice(null);
            try { await post('/api/router/restart', {}); setRestartNotice(t('v1b3.system.routerRestarted')); }
            catch (err) { setError(messageOf(err)); }
            finally { setBusy(null); }
          }}>{t('systemSections.restart')}</V1Button>
          {restartNotice && <p role="status" className="text-xs">{restartNotice}</p>}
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
