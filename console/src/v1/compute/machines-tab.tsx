import { useState } from 'react';
import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import { CheckCircle2, Lock, ShieldAlert } from 'lucide-react';
import type { ParsedNodeTrustRecord } from '@shared/node-protocol.ts';
import { put } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { executorUpdatesQuery, stateQuery } from '@/lib/queries';
import type { AccountsAndMachines, Machine, ServiceState } from '@/lib/types';
import { V1Badge } from '../primitives';
import { IsolationTrustDialog } from './machine-isolation';
import { MachineJoin } from './machine-join';
import { MachineList } from './machine-list';
import { MachineFleet } from './machine-fleet';
import { PoolLifecycle } from './pool-lifecycle';
import { useMachineActions } from './machine-actions';

type Read<T> = Pick<UseQueryResult<T>, 'data' | 'status' | 'dataUpdatedAt'>;

function recoveryOf(state: Read<ServiceState>, accounts: Read<AccountsAndMachines>) {
  const restore = state.data?.restore;
  const recovering = state.data?.dispatch?.recovering;
  const totalUnknownRuns = accounts.data?.machines.reduce((sum, machine) => sum + (machine.node.reported_unknown ?? 0), 0) ?? 0;
  const heldCount = restore?.held_tasks.length ?? 0;
  const counts = { totalUnknownRuns, heldCount };
  if (state.status === 'error' || accounts.status === 'error') {
    const stale = (state.status !== 'error' || state.dataUpdatedAt > 0)
      && (accounts.status !== 'error' || accounts.dataUpdatedAt > 0);
    return { ...counts, kind: 'error' as const, message: stale ? 'w2b.compute.recoveryRefreshError' : 'w2b.compute.recoveryReadError' };
  }
  if (state.status !== 'success' || accounts.status !== 'success') {
    return { ...counts, kind: 'loading' as const };
  }
  const orphanRuns = restore?.orphan_runs ?? [];
  const hasUnknown = orphanRuns.some(orphan => orphan.runs === null);
  const hasKnown = orphanRuns.some(orphan => orphan.runs !== null);
  if (!hasKnown && (hasUnknown || (recovering && totalUnknownRuns === 0))) {
    return { ...counts, kind: 'unknown' as const };
  }
  if (hasUnknown || totalUnknownRuns > 0 || heldCount > 0 || recovering) {
    return { ...counts, kind: 'partial' as const };
  }
  return { ...counts, kind: 'confirmed' as const };
}

const recoveryBadge = {
  loading: ['neutral', 'w2b.compute.recoveryLoading'],
  error: ['failed', 'w2b.compute.recoveryError'],
  confirmed: ['success', 'v1b3.compute.recoveryConfirmed'],
  partial: ['waiting', 'v1b3.compute.recoveryPartial'],
  unknown: ['failed', 'v1b3.compute.recoveryUnknown'],
} as const;

export function ComputeMachinesTab({ accounts }: { accounts: Read<AccountsAndMachines> }) {
  const { t } = useI18n();
  const state = useQuery(stateQuery);
  const { data: fleet } = useQuery({ ...executorUpdatesQuery, retry: false });
  const actions = useMachineActions();
  const { busyKey, error, perform, refreshAll } = actions;
  const [isolationMachine, setIsolationMachine] = useState<Machine | null>(null);
  const recoveryState = recoveryOf(state, accounts);
  const unverified = recoveryState.kind !== 'confirmed';
  const [tone, label] = recoveryBadge[recoveryState.kind];

  async function handleSaveIsolationTrust(trust: ParsedNodeTrustRecord | null) {
    if (!isolationMachine || unverified) return;
    await perform(`isolation:${isolationMachine.id}`, async () => {
      await put(`/api/machines/${encodeURIComponent(isolationMachine.id)}`, { external_isolation_trust: trust });
      setIsolationMachine(null);
      await refreshAll();
    });
  }

  return (
    <div data-slot="v1-compute-machines" className="@container/machines min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable] bg-[var(--surface-primary)]">
      <div className="flex w-full min-w-0 flex-col divide-y divide-[var(--border-subtle)] px-4 py-5 sm:px-6 wide:px-8">
        {error ? (
          <p role="alert" className="mb-4 rounded-[var(--radius-v1-sm)] bg-[var(--state-failed-soft)] px-3 py-2 text-xs text-[var(--state-failed)] wrap-anywhere">
            {error}
          </p>
        ) : null}

        <section data-slot="v1-recovery-state" data-recovery={recoveryState.kind} className="flex flex-col gap-2.5 pb-6">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              {unverified ? (
                <ShieldAlert className="size-4 text-[var(--state-waiting)]" aria-hidden="true" />
              ) : (
                <CheckCircle2 className="size-4 text-[var(--state-success)]" aria-hidden="true" />
              )}
              <h2 className="text-sm font-semibold text-[var(--fg-primary)]">{t('v1b3.compute.recoveryTitle')}</h2>
              <span role="status"><V1Badge tone={tone}>{t(label)}</V1Badge></span>
            </div>

            <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--fg-secondary)]">
              {recoveryState.heldCount > 0 ? (
                <V1Badge tone="waiting" className="tabular-nums">
                  {t('v1b3.compute.recoveryHeldTasks', { count: recoveryState.heldCount })}
                </V1Badge>
              ) : null}
              {recoveryState.totalUnknownRuns > 0 ? (
                <V1Badge tone="failed" className="tabular-nums">
                  {t('v1b3.compute.recoveryUnknownCount', { count: recoveryState.totalUnknownRuns })}
                </V1Badge>
              ) : null}
            </div>
          </div>

          {recoveryState.kind === 'error' && <p role="status" className="text-xs text-[var(--state-failed)]">{t(recoveryState.message)}</p>}
          {recoveryState.kind === 'partial' || recoveryState.kind === 'unknown' ? (
            <div role="status" className="flex items-start gap-2 rounded-[var(--radius-v1-sm)] border border-[var(--waiting-border)] bg-[var(--state-waiting-soft)] px-3 py-2 text-xs text-[var(--state-waiting)]">
              <Lock className="mt-0.5 size-3.5 flex-none" aria-hidden="true" />
              <span>{t('v1b3.compute.recoveryLockedNote')}</span>
            </div>
          ) : null}
        </section>
        <MachineJoin accountsPage={accounts.data} actions={actions} unverified={unverified} />
        {accounts.data && <div className="grid min-w-0 items-start gap-x-8 @min-[70rem]/machines:grid-cols-2">
          <MachineList accountsPage={accounts.data} fleet={fleet} actions={actions} unverified={unverified} onIsolation={setIsolationMachine} />
          <PoolLifecycle
            pools={accounts.data.pools ?? []}
            machines={accounts.data.machines}
            actions={actions}
            unverified={unverified}
            steadyBlocked={state.status !== 'success' || accounts.status !== 'success' || Boolean(state.data?.dispatch?.degraded || state.data?.dispatch?.recovering)}
            onIsolation={setIsolationMachine}
          />
        </div>}
        <MachineFleet accountsPage={accounts.data} fleet={fleet} actions={actions} unverified={unverified} />
      </div>
      <IsolationTrustDialog
        machine={isolationMachine}
        busy={busyKey?.startsWith('isolation:') ?? false}
        readOnly={unverified}
        error={error}
        onSave={handleSaveIsolationTrust}
        onClose={() => setIsolationMachine(null)}
      />
    </div>
  );
}
