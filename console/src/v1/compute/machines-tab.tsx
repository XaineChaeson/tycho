import { useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { ParsedNodeTrustRecord } from '@shared/node-protocol.ts';
import { put } from '@/lib/api';
import { executorUpdatesQuery, stateQuery } from '@/lib/queries';
import type { AccountsAndMachines, Machine } from '@/lib/types';
import { IsolationTrustDialog } from './machine-isolation';
import { MachineJoin } from './machine-join';
import { isLiveMachine } from './machine-status';
import { useI18n } from '@/lib/i18n';
import { V1Button } from '../primitives';
import { MachineList } from './machine-list';
import { MachineFleet } from './machine-fleet';
import { useMachineActions } from './machine-actions';
import { RecoveryBanner, recoveryOf, type ReadQuery } from './recovery-banner';

export function ComputeMachinesTab({ accounts }: { accounts: ReadQuery<AccountsAndMachines> }) {
  const { t } = useI18n();
  const pane = useRef<HTMLDivElement>(null);
  const warnings = accounts.data?.machines.filter(m => !m.pool_id && isLiveMachine(m) && m.node.connected &&
    m.node.output?.problems?.some(p => !['offline', 'legacy', 'pending'].includes(p))) ?? [];
  const state = useQuery(stateQuery);
  const fleetQuery = useQuery({ ...executorUpdatesQuery, retry: false });
  const fleet = fleetQuery.data;
  const actions = useMachineActions();
  const { busyKey, error, perform, refreshAll } = actions;
  const [isolationMachine, setIsolationMachine] = useState<Machine | null>(null);
  const recoveryState = recoveryOf(state, accounts);
  const unverified = recoveryState.kind !== 'confirmed';

  async function handleSaveIsolationTrust(trust: ParsedNodeTrustRecord | null) {
    if (!isolationMachine || unverified) return;
    await perform(`isolation:${isolationMachine.id}`, async () => {
      await put(`/api/machines/${encodeURIComponent(isolationMachine.id)}`, { external_isolation_trust: trust });
      setIsolationMachine(null);
      await refreshAll();
    });
  }

  return (
    <div ref={pane} data-slot="v1-compute-machines" className="@container/machines min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable] bg-[var(--surface-primary)]">
      <div className="mx-auto flex w-full max-w-[var(--content-max)] min-w-0 flex-col divide-y divide-[var(--border-subtle)] px-4 py-5 sm:px-6 wide:px-8">
        {error ? (
          <p role="alert" className="mb-4 rounded-[var(--radius-v1-sm)] bg-[var(--state-failed-soft)] px-3 py-2 text-xs text-[var(--state-failed)] wrap-anywhere">
            {error}
          </p>
        ) : null}

        <RecoveryBanner state={recoveryState} machinePage />
        {warnings.length > 0 && <div className="py-2">
          <V1Button className="min-h-10 max-w-full whitespace-normal text-left text-[var(--state-waiting)]" variant="ghost" size="sm" onClick={() => {
            const row = Array.from(pane.current?.querySelectorAll<HTMLElement>('[data-machine-id]') ?? [])
              .find(el => el.dataset.machineId === warnings[0]?.id);
            const target = row?.querySelector<HTMLElement>('[data-slot="machine-space"]');
            target?.scrollIntoView({ block: 'center' });
            (target?.querySelector('summary') ?? target)?.focus({ preventScroll: true });
          }}>{t('mach.space.jump', { count: warnings.length })}</V1Button>
        </div>}
        <MachineFleet accountsPage={accounts.data} fleet={fleet} actions={actions} unverified={unverified}
          readsReady={accounts.status === 'success' && fleetQuery.isSuccess} />
        <MachineJoin accountsPage={accounts.data} actions={actions} unverified={unverified} />
        {accounts.data ? (
          <MachineList
            accountsPage={accounts.data}
            fleet={fleet}
            actions={actions}
            unverified={unverified}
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
