import { useId, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import { cliReference, isVersionBehind, jobKey, slotKey, versionOf, type ExecutorFleetStatus, type ExecutorUpdateJobView } from '@shared/executor-updates.ts';
import { post, put } from '@/lib/api';
import { providerLabelOf } from '@/lib/logical-accounts';
import { useComputeCopy } from './copy';
import { useI18n } from '@/lib/i18n';
import { invalidateDomains } from '@/lib/query-bus';
import type { AccountsAndMachines, Machine } from '@/lib/types';
import { V1Empty, V1Button, V1ConfirmDialog } from '../primitives';
import { focusMachine, isLiveMachine, machineLabel } from './machine-status';
import { missingExecutorLabel } from './executor-repair-card';
import type { MachineActions } from './machine-actions';

function approval(machine: Machine, executor: string) {
  const item = machine.node.executors?.executors.find(e => e.executor === executor);
  return [machine.uid, item?.version, item?.update_plan?.key ?? null];
}

function JobStatus({ job, executors }: { job: ExecutorUpdateJobView; executors: readonly string[] }) {
  const { t } = useI18n();
  const provider = job.blocker && executors.includes(job.blocker) ? providerLabelOf(job.blocker) : null;
  const reason = job.wait_reason;
  const message = reason === 'occupied' && provider
    ? t('v1b3.compute.updateOccupied', { name: provider })
    : reason ? t('v1b3.compute.updateWait.' + reason) : t('w3b.compute.' + job.state);
  return <span className="mt-1 block max-w-52 text-xs leading-normal text-[var(--fg-secondary)]">{message}</span>;
}

export function MachineFleet({ accountsPage, fleet, actions, unverified, readsReady }: {
  accountsPage: AccountsAndMachines | undefined;
  fleet: ExecutorFleetStatus | undefined;
  actions: MachineActions;
  unverified: boolean;
  readsReady: boolean;
}) {
  const { t } = useI18n();
  const copy = useComputeCopy();
  const client = useQueryClient();
  const { busyKey, perform, refreshAll } = actions;
  const machines = (accountsPage?.machines ?? []).filter(m => !m.pool_id && !m.node.ephemeral && isLiveMachine(m));
  const [target, setTarget] = useState<{ executor: string; machines: Machine[]; version: string } | null>(null);
  const [result, setResult] = useState('');
  const noticeId = useId();
  const admission = fleet?.admission;
  const hostBlock = admission?.host_block;
  const unavailable = !readsReady || !admission;
  const locked = unavailable || Boolean(hostBlock) || Boolean(busyKey);
  const policyLocked = locked || unverified;
  const notice = unavailable ? 'v1b3.compute.fleetAdmissionUnavailable' : hostBlock ? {
    recovering: 'v1b3.compute.fleetHostRecovering',
    restore_pending: 'v1b3.compute.fleetRestorePending',
    unavailable: 'v1b3.compute.fleetAdmissionUnavailable',
  }[hostBlock] : null;
  const unknownCount = (machine: Machine) => admission?.unverified_by_machine[machine.id] ?? 0;
  const registered = accountsPage?.executors ?? [];
  const names = new Set([...registered, ...Object.keys(fleet?.upstream ?? {})]);
  for (const machine of machines) {
    for (const item of machine.node.executors?.executors ?? []) names.add(item.executor);
  }
  const columns = [...names].sort().map(executor => {
    const cells = machines.map(machine => machine.node.executors?.executors.find(e => e.executor === executor));
    const reference = cliReference(fleet?.upstream[executor]?.latest, cells.map(cell => cell?.installed ? cell.version : null));
    const candidates = machines.filter((machine, i) => registered.includes(executor) && machine.node.connected && cells[i]?.installed
      && cells[i]?.update_supported === true && isVersionBehind(cells[i]?.version, reference.ref));
    const eligible = candidates.filter(machine => {
      const active = (fleet?.active_by_slot?.[slotKey(machine.uid, executor)] ?? fleet?.active_by_key[jobKey(machine.id, executor)])?.state;
      return !unknownCount(machine) && active !== 'waiting_idle' && active !== 'updating' && active !== 'reconciling';
    });
    return { executor, cells, reference, candidates, eligible };
  });
  const selected = columns.find(column => column.executor === target?.executor);
  const scopeChanged = target && (selected?.reference.ref !== target.version || target.machines.some(machine =>
    !selected?.eligible.some(current => current.id === machine.id && approval(machine, target.executor)
      .every((part, i) => approval(current, target.executor)[i] === part))));

  async function confirmUpgrade() {
    if (!target || locked || scopeChanged) return;
    await perform('fleet:run', async () => {
      setResult('');
      try {
        const response = await post<{ queued: unknown[] }>('/api/executors/updates/run', {
          executor: target.executor, target_version: target.version, approvals: target.machines.map(m => approval(m, target.executor)),
          machine_ids: target.machines.map(m => m.id), outdated_only: true,
        });
        setResult(t(response.queued.length < target.machines.length ? 'v1b3.compute.fleetPartialQueued' : 'w3b.compute.requested',
          { n: response.queued.length }));
        setTarget(null);
      } finally {
        await refreshAll();
      }
    });
  }

  async function setAuto(enabled: boolean, executor?: string) {
    if (!fleet || policyLocked) return;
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
    {notice && <p id={noticeId} role="status" className="text-xs leading-normal text-[var(--fg-secondary)]">{t(notice)}</p>}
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
                aria-describedby={notice ? noticeId : undefined}
                onClick={() => setTarget({ executor, machines: eligible, version: reference.ref! })}>{t('v1b3.compute.upgradeOutdated', { n: eligible.length })}</V1Button>}
            </div>
          </th>)}
        </tr></thead>
        <tbody>{machines.map((machine, i) => <tr key={machine.uid}>
          <th scope="row"><button type="button" id={'versions-' + machine.uid}
            className="min-h-8 cursor-pointer text-left text-[var(--accent)] wrap-anywhere underline-offset-4 hover:underline focus-visible:underline max-sm:min-h-11"
            title={copy('compute.workspace.jump')} onClick={() => focusMachine(machine.uid, 'registration')}>
            {machineLabel(machine)}</button><small className="block font-normal text-[var(--fg-secondary)]">
            {t(machine.node.connected ? 'w3b.compute.online' : 'w3b.compute.offline')}</small>
            {unknownCount(machine) > 0 && <small id={noticeId + '-' + i} className="block font-normal text-[var(--state-waiting)]">
              {t('v1b3.compute.fleetNodeUnverified', { count: unknownCount(machine) })}
            </small>}
          </th>
          {columns.map(({ executor, cells, candidates, eligible, reference }) => {
            const cell = cells[i];
            const active = fleet?.active_by_slot?.[slotKey(machine.uid, executor)] ?? fleet?.active_by_key[jobKey(machine.id, executor)];
            return <td key={executor}>
              <span className="tabular-nums">{cell?.installed
                ? cell.version && versionOf(cell.version) || t('v1b3.compute.reportUnknown')
                : cell ? missingExecutorLabel(cell, t) : '—'}</span>
              {cell?.installed && cell.update_supported !== true && <small className="block text-[var(--fg-secondary)]">
                {t(cell.update_supported === false ? 'v1b3.compute.updateLocally' : 'v1b3.compute.updateUnknown')}</small>}
              {active && <JobStatus job={active} executors={registered} />}
              {candidates.includes(machine) && <V1Button size="xs" variant="ghost" disabled={locked || !eligible.includes(machine)}
                aria-label={t('v1b3.compute.upgradeMachine', { name: machineLabel(machine) + ' · ' + providerLabelOf(executor) })}
                aria-describedby={notice ? noticeId : unknownCount(machine) ? noticeId + '-' + i : undefined}
                onClick={() => setTarget({ executor, machines: [machine], version: reference.ref! })}>{t('v1b3.compute.fleetUpgradeBtn')}</V1Button>}
            </td>;
          })}
        </tr>)}</tbody>
      </table>
    </div> : <V1Empty className="py-4" title={t('v1b3.compute.fleetEmpty')} />}
    {fleet && <details className="rounded-md border border-[var(--border-subtle)] px-3 text-xs">
      <summary className="cursor-pointer py-3 font-medium">{t('v1b3.compute.fleetAutoPolicy')}</summary>
      <fieldset className="flex flex-wrap gap-x-5 gap-y-2 pb-3" disabled={policyLocked}>
        <label className="inline-flex items-center gap-2"><input type="checkbox" checked={fleet.policy.enabled}
          onChange={e => void setAuto(e.target.checked)} />{t('v1b3.compute.fleetAutoPolicy')}</label>
        {columns.map(({ executor, cells }) => <label key={executor} className="inline-flex items-center gap-2">
          <input type="checkbox" checked={fleet.policy.executors?.[executor] === true}
            disabled={(!registered.includes(executor) || !cells.some(cell => cell?.update_supported)) && !fleet.policy.executors?.[executor]}
            aria-label={t('v1b3.compute.autoExecutor', { executor: providerLabelOf(executor) })}
            onChange={e => void setAuto(e.target.checked, executor)} />{providerLabelOf(executor)}</label>)}
      </fieldset>
    </details>}
    {result && <p role="status" className="text-xs">{result}</p>}
    <V1ConfirmDialog open={Boolean(target)} title={t('v1b3.compute.fleetUpgradeTitle', { executor: target ? providerLabelOf(target.executor) : '' })}
      description={t('v1b3.compute.upgradeAffected', { names: target?.machines.map(machineLabel).join(', ') ?? '', version: target?.version ?? '' })}
      confirmLabel={t('v1b3.compute.fleetUpgradeConfirm')} busy={busyKey === 'fleet:run'}
      confirmDisabled={locked || Boolean(scopeChanged)}
      error={target && notice ? t(notice) : scopeChanged ? t('v1b3.compute.fleetScopeChanged') : null}
      onConfirm={confirmUpgrade} onClose={() => setTarget(null)} />
  </section>;
}
