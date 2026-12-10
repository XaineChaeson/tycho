import { useState, useMemo } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import { cliReference, isVersionBehind, versionOf, type ExecutorFleetStatus } from '@shared/executor-updates.ts';
import { post, put } from '@/lib/api';
import { providerLabelOf } from '@/lib/logical-accounts';
import { useI18n } from '@/lib/i18n';
import { invalidateDomains } from '@/lib/query-bus';
import type { AccountsAndMachines } from '@/lib/types';
import { humanizeDisplayPath, V1Empty, V1Badge, V1Button, V1ConfirmDialog } from '../primitives';
import type { MachineActions } from './machine-actions';

export function MachineFleet({ accountsPage, fleet, actions, unverified }: {
  accountsPage: AccountsAndMachines | undefined;
  fleet: ExecutorFleetStatus | undefined;
  actions: MachineActions;
  unverified: boolean;
}) {
  const { t } = useI18n();
  const client = useQueryClient();
  const { busyKey, perform } = actions;
  const machines = accountsPage?.machines ?? [];
  const [upgradeExecutor, setUpgradeExecutor] = useState<string | null>(null);

  async function handleCheckFleet(): Promise<void> {
    await perform('fleet:check', async () => {
      await post('/api/executors/updates/check', {});
      await invalidateDomains(client, ['machines']);
    });
  }

  async function handleRunFleetUpgrade(): Promise<void> {
    if (!upgradeExecutor || unverified) return;
    await perform(`fleet:run:${upgradeExecutor}`, async () => {
      await post('/api/executors/updates/run', { executor: upgradeExecutor });
      setUpgradeExecutor(null);
      await invalidateDomains(client, ['machines']);
    });
  }

  async function handleToggleFleetAuto(enabled: boolean): Promise<void> {
    if (!fleet) return;
    await perform('fleet:policy', async () => {
      await put('/api/executors/updates/policy', { ...fleet.policy, enabled });
      await invalidateDomains(client, ['machines']);
    });
  }

  const fleetRows = useMemo(() => {
    const execSet = new Set<string>(accountsPage?.executors ?? []);
    if (fleet) {
      for (const k of Object.keys(fleet.upstream)) execSet.add(k);
    }
    for (const m of machines) {
      for (const ex of m.node.executors?.executors ?? []) execSet.add(ex.executor);
    }
    return [...execSet].sort().map((executor) => {
      const installedVersions: (string | null)[] = [];
      for (const m of machines) {
        const found = m.node.executors?.executors.find((e) => e.executor === executor);
        if (found?.installed) installedVersions.push(found.version);
      }
      const upstreamLatest = fleet?.upstream?.[executor]?.latest ?? null;
      const ref = cliReference(upstreamLatest, installedVersions);
      const outdatedCount = installedVersions.filter((v) => isVersionBehind(v, ref.ref)).length;
      const activeJobs = Object.values(fleet?.active_by_key ?? {}).filter((j) => j.executor === executor);
      const upToDate = ref.source === 'upstream' && !ref.ref.includes('-') && installedVersions.length > 0
        && installedVersions.every(version => version && versionOf(version) === ref.ref);
      return { executor, upToDate, latestVersion: ref.ref, outdatedCount, installedCount: installedVersions.length, activeJobs };
    }).filter((row) => row.installedCount > 0 || row.latestVersion !== null);
  }, [accountsPage?.executors, fleet, machines]);

  return (
    <>
      <section data-slot="v1-executor-fleet" className="flex flex-col gap-3 pt-6">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-[var(--fg-primary)]">{t('v1b3.compute.fleetTitle')}</h2>
          <div className="flex items-center gap-3">
            {fleet ? (
              <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-[var(--fg-secondary)]">
                <input
                  type="checkbox"
                  checked={Boolean(fleet.policy.enabled)}
                  disabled={Boolean(busyKey)}
                  onChange={(event) => void handleToggleFleetAuto(event.target.checked)}
                  className="accent-[var(--cta-bg)]"
                />
                <span>{t('v1b3.compute.fleetAutoPolicy')}</span>
              </label>
            ) : null}
            <V1Button size="xs" variant="secondary" disabled={Boolean(busyKey)} onClick={() => void handleCheckFleet()}>
              <RefreshCw className="size-3" aria-hidden="true" />
              <span>{t('v1b3.compute.fleetCheckBtn')}</span>
            </V1Button>
          </div>
        </div>

        {fleetRows.length === 0 ? (
          <V1Empty className="py-4" title={t('v1b3.compute.fleetEmpty')} />
        ) : (
          <div className="overflow-hidden rounded-[var(--radius-v1-md)] border border-[var(--border-subtle)] bg-[var(--surface-primary)] divide-y divide-[var(--border-subtle)]">
            {fleetRows.map((item) => (
              <div key={item.executor} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono font-medium text-[var(--fg-primary)]">{providerLabelOf(item.executor)}</span>
                  {item.latestVersion ? (
                    <V1Badge tone="neutral" className="font-mono">v{item.latestVersion}</V1Badge>
                  ) : null}
                  <span className="text-[var(--fg-tertiary)] tabular-nums">
                    {item.outdatedCount > 0 ? `${item.outdatedCount} / ${item.installedCount}` : item.upToDate ? t('v1b3.system.upgradeUpToDate') : null}
                  </span>
                  {item.activeJobs.map((job) => (
                    <V1Badge key={job.id} tone={job.state === 'failed' ? 'failed' : job.state === 'succeeded' ? 'success' : 'running'}>
                      {humanizeDisplayPath(job.machine_id)}: {job.state}
                    </V1Badge>
                  ))}
                </div>
                <V1Button
                  size="xs"
                  variant="secondary"
                  disabled={Boolean(busyKey) || unverified || item.outdatedCount === 0}
                  onClick={() => setUpgradeExecutor(item.executor)}
                >
                  {t('v1b3.compute.fleetUpgradeBtn')}
                </V1Button>
              </div>
            ))}
          </div>
        )}
      </section>
      <V1ConfirmDialog
        open={Boolean(upgradeExecutor)}
        title={t('v1b3.compute.fleetUpgradeTitle', { executor: upgradeExecutor ?? '' })}
        description={t('v1b3.compute.fleetUpgradeDesc')}
        confirmLabel={t('v1b3.compute.fleetUpgradeConfirm')}
        busy={busyKey?.startsWith('fleet:run:') ?? false}
        onConfirm={handleRunFleetUpgrade}
        onClose={() => setUpgradeExecutor(null)}
      />
    </>
  );
}
