import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import { cliReference, isVersionBehind, jobKey, versionOf, type ExecutorFleetStatus } from '@shared/executor-updates.ts';
import { post, put } from '@/lib/api';
import { providerLabelOf } from '@/lib/logical-accounts';
import { useI18n } from '@/lib/i18n';
import { invalidateDomains } from '@/lib/query-bus';
import type { AccountsAndMachines, Machine } from '@/lib/types';
import { V1Empty, V1Button, V1ConfirmDialog } from '../primitives';
import { isLiveMachine, machineLabel } from './machine-status';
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
  const machines = (accountsPage?.machines ?? []).filter(m => !m.pool_id && !m.node.ephemeral && isLiveMachine(m));
  const [target, setTarget] = useState<{ executor: string; machines: Machine[] } | null>(null);
  const [result, setResult] = useState('');
  const locked = !fleet || Boolean(busyKey) || unverified;
  const names = new Set([...(accountsPage?.executors ?? []), ...Object.keys(fleet?.upstream ?? {})]);
  for (const machine of machines) {
    for (const item of machine.node.executors?.executors ?? []) names.add(item.executor);
  }
  const columns = [...names].sort().map(executor => {
    const cells = machines.map(machine => machine.node.executors?.executors.find(e => e.executor === executor));
    const reference = cliReference(fleet?.upstream[executor]?.latest, cells.map(cell => cell?.installed ? cell.version : null));
    const eligible = machines.filter((machine, i) => machine.node.connected && cells[i]?.installed
      && cells[i]?.update_supported === true && isVersionBehind(cells[i]?.version, reference.ref));
    return { executor, cells, reference, eligible };
  });
  async function confirmUpgrade() {
    if (!target || locked) return;
    await perform('fleet:run', async () => {
      const response = await post<{ queued: unknown[] }>('/api/executors/updates/run', {
        executor: target.executor, machine_ids: target.machines.map(m => m.id), outdated_only: true,
      });
      setResult(t('w3b.compute.requested', { n: response.queued.length }));
      setTarget(null);
      await invalidateDomains(client, ['machines']);
    });
  }

  async function setAuto(enabled: boolean, executor?: string) {
    if (!fleet || locked) return;
    await perform('fleet:policy', async () => {
      await put('/api/executors/updates/policy', executor
        ? { ...fleet.policy, executors: { ...fleet.policy.executors, [executor]: enabled } }
        : { ...fleet.policy, enabled });
      await invalidateDomains(client, ['machines']);
    });
  }

  return <section data-slot="v1-executor-fleet" className="grid min-w-0 gap-3 py-5">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h2 className="text-sm font-semibold">{t('v1b3.compute.versionMatrix')}</h2>
      <V1Button size="sm" variant="secondary" disabled={Boolean(busyKey)} onClick={() => void perform('fleet:check', async () => {
        await post('/api/executors/updates/check', {});
        await invalidateDomains(client, ['machines']);
      })}><RefreshCw className="size-3" aria-hidden="true" />{t('v1b3.compute.fleetCheckBtn')}</V1Button>
    </div>
    {machines.length && columns.length ? <div tabIndex={0} role="region" aria-label={t('v1b3.compute.versionMatrix')} className="min-w-0 overflow-x-auto rounded-md border border-[var(--border-subtle)]">
      <table className="fleet-matrix w-full text-left text-xs">
        <caption className="sr-only">{t('v1b3.compute.versionMatrix')}</caption>
        <thead><tr>
          <th scope="col">{t('v1b3.compute.tabMachines')}</th>
          {columns.map(({ executor, reference, eligible }) => <th scope="col" key={executor}>
            <div className="grid justify-items-start gap-1">
              <span>{providerLabelOf(executor)}</span>
              <small className="font-normal text-[var(--fg-secondary)]">
                {reference.ref ? t(reference.source === 'upstream' ? 'v1b3.compute.upstreamVersion' : 'v1b3.compute.fleetVersion') + ' · ' + reference.ref : t('v1b3.compute.noVersions')}
              </small>
              {eligible.length > 0 && <V1Button size="xs" disabled={locked}
                onClick={() => setTarget({ executor, machines: eligible })}>{t('v1b3.compute.upgradeOutdated', { n: eligible.length })}</V1Button>}
            </div>
          </th>)}
        </tr></thead>
        <tbody>{machines.map((machine, i) => <tr key={machine.id}>
          <th scope="row">{machineLabel(machine)}<small className="block font-normal text-[var(--fg-secondary)]">
            {t(machine.node.connected ? 'w3b.compute.online' : 'w3b.compute.offline')}</small></th>
          {columns.map(({ executor, cells, eligible }) => {
            const cell = cells[i];
            const active = fleet?.active_by_key[jobKey(machine.id, executor)];
            return <td key={executor}>
              <span className="tabular-nums">{cell?.installed
                ? cell.version && versionOf(cell.version) || t('v1b3.compute.reportUnknown')
                : cell ? t('mach.exec.notInstalled') : '—'}</span>
              {cell?.installed && cell.update_supported !== true && <small className="block text-[var(--fg-secondary)]">
                {t(cell.update_supported === false ? 'v1b3.compute.updateLocally' : 'v1b3.compute.updateUnknown')}</small>}
              {active && <small className="block">{t('w3b.compute.' + active.state)}</small>}
              {eligible.includes(machine) && <V1Button size="xs" variant="ghost" disabled={locked || active?.state === 'updating' || active?.state === 'waiting_idle'}
                aria-label={t('v1b3.compute.upgradeMachine', { name: machineLabel(machine) + ' · ' + providerLabelOf(executor) })}
                onClick={() => setTarget({ executor, machines: [machine] })}>{t('v1b3.compute.fleetUpgradeBtn')}</V1Button>}
            </td>;
          })}
        </tr>)}</tbody>
      </table>
    </div> : <V1Empty className="py-4" title={t('v1b3.compute.fleetEmpty')} />}
    {fleet && <details className="rounded-md border border-[var(--border-subtle)] px-3 text-xs">
      <summary className="cursor-pointer py-3 font-medium">{t('v1b3.compute.fleetAutoPolicy')}</summary>
      <fieldset className="flex flex-wrap gap-x-5 gap-y-2 pb-3" disabled={locked}>
        <label className="inline-flex items-center gap-2"><input type="checkbox" checked={fleet.policy.enabled}
          onChange={e => void setAuto(e.target.checked)} />{t('v1b3.compute.fleetAutoPolicy')}</label>
        {columns.map(({ executor, cells }) => <label key={executor} className="inline-flex items-center gap-2">
          <input type="checkbox" checked={fleet.policy.executors?.[executor] === true}
            disabled={!cells.some(cell => cell?.update_supported) && !fleet.policy.executors?.[executor]}
            aria-label={t('v1b3.compute.autoExecutor', { executor: providerLabelOf(executor) })}
            onChange={e => void setAuto(e.target.checked, executor)} />{providerLabelOf(executor)}</label>)}
      </fieldset>
    </details>}
    {result && <p role="status" className="text-xs">{result}</p>}
    <V1ConfirmDialog open={Boolean(target)} title={t('v1b3.compute.fleetUpgradeTitle', { executor: target?.executor ?? '' })}
      description={t('v1b3.compute.upgradeAffected', { names: target?.machines.map(machineLabel).join(', ') ?? '' })}
      confirmLabel={t('v1b3.compute.fleetUpgradeConfirm')} busy={busyKey === 'fleet:run'}
      onConfirm={confirmUpgrade} onClose={() => setTarget(null)} />
  </section>;
}
