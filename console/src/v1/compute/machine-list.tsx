import { useState } from 'react';
import { RefreshCw, Server, Shield, Trash2 } from 'lucide-react';
import { MachineExecutors } from './machine-executors';
import type { ExecutorFleetStatus } from '@shared/executor-updates.ts';
import { formatTime } from '@shared/time.ts';
import { MachineSignInSteps } from '@/components/machine-sign-in';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { del, post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import type { AccountsAndMachines, Machine } from '@/lib/types';
import { cn } from '@/lib/utils';
import { V1Empty, V1Badge, V1Button, V1ConfirmDialog } from '../primitives';
import { MachineActionButton } from './machine-action-button';
import { MachineManagement } from './machine-management';
import { blockingReasonsForMachine, isDestroyedMachine, machineLabel } from './machine-status';
import type { MachineActions } from './machine-actions';

export function MachineList({ accountsPage, fleet, actions, unverified, onIsolation }: {
  accountsPage: AccountsAndMachines;
  fleet: ExecutorFleetStatus | undefined;
  actions: MachineActions;
  unverified: boolean;
  onIsolation: (machine: Machine) => void;
}) {
  const { t } = useI18n();
  const { busyKey, clearError, perform, refreshAll } = actions;
  const permanentMachines = accountsPage.machines.filter(machine => !machine.pool_id && !isDestroyedMachine(machine));
  const [removeMachine, setRemoveMachine] = useState<Machine | null>(null);
  const [signInTarget, setSignInTarget] = useState<{ machine: Machine; executor: string } | null>(null);
  const [checks, setChecks] = useState<Record<string, { at: string; text: string }>>({});

  const currentRemoval = permanentMachines.find(machine => machine.uid === removeMachine?.uid);
  const canRemove = currentRemoval && !unverified && !blockingReasonsForMachine(currentRemoval).blocked;

  async function handleCheckMachine(id: string): Promise<void> {
    await perform(`check:${id}`, async () => {
      const result = await post<{ host: string; reachable: boolean; error?: string }>(`/api/machines/${encodeURIComponent(id)}/check`, {});
      setChecks(prev => ({ ...prev, [id]: { at: new Date().toISOString(), text: [result.host, result.reachable ? t('w3b.compute.online') : t('w3b.compute.offline'), result.error].filter(Boolean).join(' · ') } }));
      await refreshAll();
    });
  }

  async function handleConfirmRemoveMachine(): Promise<void> {
    if (!canRemove) return;
    await perform(`del:${currentRemoval.id}`, async () => {
      await del(`/api/machines/${encodeURIComponent(currentRemoval.id)}`);
      setRemoveMachine(null);
      await refreshAll();
    });
  }

  return (
    <>
      <section data-slot="v1-permanent-machines" className="flex flex-col gap-3 py-5">
        {permanentMachines.length === 0 ? (
          <V1Empty className="py-8" title={t('v1b3.compute.machinesEmpty')} />
        ) : (
          <div className="overflow-hidden rounded-[var(--radius-v1-md)] border border-[var(--border-subtle)] bg-[var(--surface-primary)] divide-y divide-[var(--border-subtle)]">
            {permanentMachines.map((machine) => {
              const executorProps = { machine, logins: accountsPage.account_logins, busy: Boolean(busyKey),
                onSignIn: (executor: string) => setSignInTarget({ machine, executor }) };
              const active = blockingReasonsForMachine(machine).active;

              return (
                <div
                  key={machine.uid}
                  data-machine-id={machine.id}
                  className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2.5 px-4 py-3.5 text-xs transition-colors duration-[75ms] hover:bg-[var(--bg-hover)]"
                >
                  <div className="col-start-1 row-start-1 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5">
                    <div className="flex min-w-0 items-center gap-2">
                      <span
                        aria-hidden="true"
                        className={cn(
                          'size-2 flex-none rounded-full',
                          machine.node.connected ? 'bg-[var(--state-ok)]' : 'bg-[var(--state-ended-mark)]',
                        )}
                      />
                      <Server className="size-3.5 flex-none text-[var(--fg-tertiary)]" aria-hidden="true" />
                      <span className="font-semibold text-[var(--fg-primary)] wrap-anywhere">{machineLabel(machine)}</span>
                    </div>
                    <V1Badge tone={machine.node.connected ? 'success' : 'ended'}>
                      {machine.node.connected
                        ? t('v1b3.compute.machineOnline')
                        : machine.node.last_seen_at
                          ? t('v1b3.compute.machineOffline', { at: formatTime(machine.node.last_seen_at) })
                          : t('v1b3.compute.machineOfflineNever')}
                    </V1Badge>
                    <span
                      className={cn(
                        'font-mono text-[11px] tabular-nums',
                        active > 0 ? 'font-medium text-[var(--state-running)]' : 'text-[var(--fg-tertiary)]',
                      )}
                    >
                      {t('v1b3.compute.machineConcurrency', { active })}
                    </span>
                  </div>
                  <MachineManagement executors={expanded => <MachineExecutors {...executorProps} manage={expanded} />} machine={machine} fleet={fleet} refresh={refreshAll}>
                    <div className="flex flex-wrap items-center gap-2">
                      <V1Button
                        size="xs"
                        variant="ghost"
                        disabled={Boolean(busyKey)}
                        onClick={() => { clearError(); onIsolation(machine); }}
                      >
                        <Shield className="size-3" aria-hidden="true" />
                        <span>{t('v1.compute.isolationBtn')}</span>
                      </V1Button>
                      <V1Button
                        size="xs"
                        variant="ghost"
                        disabled={Boolean(busyKey)}
                        onClick={() => void handleCheckMachine(machine.id)}
                      >
                        <RefreshCw className="size-3" aria-hidden="true" />
                        <span>{t('v1b3.compute.testBtn')}</span>
                      </V1Button>
                      <MachineActionButton machine={machine} unverified={unverified} size="xs" variant="danger"
                        label={t('v1b3.compute.machineRemoveBtn')} disabled={Boolean(busyKey)} onClick={() => setRemoveMachine(machine)}>
                        <Trash2 className="size-3" aria-hidden="true" />
                      </MachineActionButton>
                    </div>
                    {checks[machine.id] && <p role="status">{formatTime(checks[machine.id]!.at)} · {checks[machine.id]!.text}</p>}
                  </MachineManagement>
                </div>
              );
            })}
          </div>
        )}
      </section>

      <V1ConfirmDialog
        open={Boolean(removeMachine)}
        confirmDisabled={!canRemove}
        title={t('v1b3.compute.machineRemoveTitle', { name: removeMachine ? machineLabel(removeMachine) : '' })}
        description={t('v1b3.compute.machineRemoveDesc')}
        confirmLabel={t('v1b3.compute.machineRemoveConfirm')}
        destructive
        busy={busyKey?.startsWith('del:') ?? false}
        onConfirm={handleConfirmRemoveMachine}
        onClose={() => setRemoveMachine(null)}
      />
      <Dialog open={signInTarget !== null} onOpenChange={(open) => { if (!open) setSignInTarget(null); }}>
        {signInTarget ? (
          <DialogContent
            title={t('mach.signIn.dialogTitle', { machine: machineLabel(signInTarget.machine), executor: signInTarget.executor })}
          >
            <MachineSignInSteps
              executor={signInTarget.executor}
              page={accountsPage}
              busy={Boolean(busyKey)}
              fixedMachine={signInTarget.machine}
              onBack={() => setSignInTarget(null)}
              onDone={() => {
                setSignInTarget(null);
                void refreshAll();
              }}
            />
          </DialogContent>
        ) : null}
      </Dialog>
    </>
  );
}
