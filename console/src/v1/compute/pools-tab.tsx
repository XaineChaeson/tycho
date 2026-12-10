import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { ParsedNodeTrustRecord } from '@shared/node-protocol.ts';
import { put } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { stateQuery } from '@/lib/queries';
import type { AccountsAndMachines, Machine } from '@/lib/types';
import { IsolationTrustDialog } from './machine-isolation';
import { useMachineActions } from './machine-actions';
import { isLiveMachine } from './machine-status';
import { PoolLifecycle } from './pool-lifecycle';
import { PoolManagement } from './pool-management';
import { RecoveryBanner, recoveryOf, type ReadQuery } from './recovery-banner';

export function ComputePoolsTab({ accounts }: { accounts: ReadQuery<AccountsAndMachines> }) {
  const { t } = useI18n();
  const state = useQuery(stateQuery);
  const actions = useMachineActions();
  const { busyKey, error, perform, refreshAll } = actions;
  const [isolationMachine, setIsolationMachine] = useState<Machine | null>(null);
  const recoveryState = recoveryOf(state, accounts);
  const unverified = recoveryState.kind !== 'confirmed';
  const pools = accounts.data?.pools ?? [];
  const livePoolNodes = (accounts.data?.machines ?? []).filter(m => Boolean(m.pool_id) && isLiveMachine(m));
  const onlinePoolNodes = livePoolNodes.filter(m => m.node.connected).length;

  async function handleSaveIsolationTrust(trust: ParsedNodeTrustRecord | null) {
    if (!isolationMachine || unverified) return;
    await perform(`isolation:${isolationMachine.id}`, async () => {
      await put(`/api/machines/${encodeURIComponent(isolationMachine.id)}`, { external_isolation_trust: trust });
      setIsolationMachine(null);
      await refreshAll();
    });
  }

  return (
    <div data-slot="v1-compute-pools" className="@container/pools min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable] bg-[var(--surface-primary)]">
      <div className="mx-auto flex w-full max-w-[var(--content-max)] min-w-0 flex-col divide-y divide-[var(--border-subtle)] px-4 py-5 sm:px-6 wide:px-8">
        {error ? (
          <p role="alert" className="mb-4 rounded-[var(--radius-v1-sm)] bg-[var(--state-failed-soft)] px-3 py-2 text-xs text-[var(--state-failed)] wrap-anywhere">
            {error}
          </p>
        ) : null}

        <RecoveryBanner state={recoveryState} />

        <div className="flex flex-wrap items-center justify-between gap-3 pb-4">
          <div className="flex flex-wrap items-center gap-3 text-xs text-[var(--fg-secondary)] tabular-nums">
            <strong className="text-sm font-semibold text-[var(--fg-primary)]">{t('v1b3.compute.poolsTitle')}</strong>
            <span className="rounded-full bg-[var(--surface-muted)] px-2 py-0.5 font-mono text-[11px] font-medium text-[var(--fg-primary)]">
              {t('v1b3.compute.poolsCountSummary', { count: pools.length })}
            </span>
            {livePoolNodes.length > 0 ? (
              <span data-pools-online-summary className="font-mono text-[11px] text-[var(--fg-tertiary)]">
                {t('v1b3.compute.machinesCountSummary', { online: onlinePoolNodes, total: livePoolNodes.length })}
              </span>
            ) : null}
          </div>
          <PoolManagement refresh={refreshAll} />
        </div>

        {accounts.data ? (
          <PoolLifecycle
            pools={pools}
            machines={accounts.data.machines}
            actions={actions}
            unverified={unverified}
            steadyBlocked={state.status !== 'success' || accounts.status !== 'success' || Boolean(state.data?.dispatch?.degraded || state.data?.dispatch?.recovering)}
            onIsolation={setIsolationMachine}
          />
        ) : null}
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
