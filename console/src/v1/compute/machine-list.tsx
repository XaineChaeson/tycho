import { useState } from 'react';
import { AlertTriangle, ArrowUpRight, Lock, RefreshCw, Server, Shield, ShieldCheck, Trash2 } from 'lucide-react';
import { Link } from 'react-router';
import { executorAuthState } from '@shared/node-protocol.ts';
import type { ExecutorFleetStatus } from '@shared/executor-updates.ts';
import { formatTime } from '@shared/time.ts';
import { MachineSignInSteps } from '@/components/machine-sign-in';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { del, post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import type { AccountsAndMachines, Machine } from '@/lib/types';
import { humanizeDisplayPath, middleTruncateFilename, V1Badge, V1Button, V1ConfirmDialog } from '../primitives';
import { isolationSummaryOf } from './machine-isolation';
import { MachineManagement } from './machine-management';
import { blockingReasonsForMachine } from './machine-status';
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
  const permanentMachines = accountsPage.machines.filter(machine => !machine.pool_id);
  const [removeMachine, setRemoveMachine] = useState<Machine | null>(null);
  const [signInTarget, setSignInTarget] = useState<{ machine: Machine; executor: string } | null>(null);
  const [checks, setChecks] = useState<Record<string, { at: string; text: string }>>({});

  async function handleCheckMachine(id: string): Promise<void> {
    await perform(`check:${id}`, async () => {
      const result = await post<{ host: string; reachable: boolean; error?: string }>(`/api/machines/${encodeURIComponent(id)}/check`, {});
      setChecks(prev => ({ ...prev, [id]: { at: new Date().toISOString(), text: [result.host, result.reachable ? t('w3b.compute.online') : t('w3b.compute.offline'), result.error].filter(Boolean).join(' · ') } }));
      await refreshAll();
    });
  }

  async function handleConfirmRemoveMachine(): Promise<void> {
    if (!removeMachine || unverified) return;
    await perform(`del:${removeMachine.id}`, async () => {
      await del(`/api/machines/${encodeURIComponent(removeMachine.id)}`);
      setRemoveMachine(null);
      await refreshAll();
    });
  }

  return (
    <>
      <section data-slot="v1-permanent-machines" className="flex flex-col gap-3 py-6">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-[var(--fg-primary)]">{t('v1b3.compute.machinesTitle')}</h2>
          <span className="font-mono text-xs text-[var(--fg-tertiary)] tabular-nums">
            {permanentMachines.filter((m) => m.node.connected).length} / {permanentMachines.length}
          </span>
        </div>

        {permanentMachines.length === 0 ? (
          <p className="text-xs text-[var(--fg-tertiary)]">{t('v1b3.compute.machinesEmpty')}</p>
        ) : (
          <div className="flex flex-col divide-y divide-[var(--border-subtle)] border-y border-[var(--border-subtle)]">
            {permanentMachines.map((machine) => {
              const { boundedBlocked, unknownSources, unverifiedRuns, unfinishedTasks } = blockingReasonsForMachine(machine);
              const destructiveDisabled = unverified || boundedBlocked || unverifiedRuns > 0 || unfinishedTasks.length > 0;
              const reportedExecutors = machine.node.executors?.executors ?? [];
              const cap = machine.node.output?.capacity;
              const isolation = isolationSummaryOf(machine, t);

              return (
                <div key={machine.uid} data-machine-id={machine.id} className="flex flex-col gap-2 py-3 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <Server className="size-3.5 text-[var(--fg-tertiary)]" aria-hidden="true" />
                      <span className="font-medium text-[var(--fg-primary)]">{machine.id}</span>
                      <V1Badge tone={machine.node.connected ? 'success' : 'ended'}>
                        {machine.node.connected
                          ? t('v1b3.compute.machineOnline')
                          : machine.node.last_seen_at
                            ? t('v1b3.compute.machineOffline', { at: formatTime(machine.node.last_seen_at) })
                            : t('v1b3.compute.machineOfflineNever')}
                      </V1Badge>
                      <span className="font-mono text-[11px] text-[var(--fg-secondary)] tabular-nums">
                        {t('v1b3.compute.machineConcurrency', { active: machine.active_runs ?? machine.node.reported_runs ?? 0 })}
                      </span>
                      {machine.node.bounded_output === 1 && cap ? (
                        <V1Badge tone={boundedBlocked ? 'waiting' : 'neutral'} className="tabular-nums">
                          {t('v1b3.compute.machineBoundedOk', { runs: cap.available_runs })}
                        </V1Badge>
                      ) : (
                        <V1Badge tone="neutral">{t('v1b3.compute.machineBoundedLegacy')}</V1Badge>
                      )}
                      {isolation ? (
                        <V1Badge tone={isolation.tone} title={isolation.detail}>
                          {isolation.tone === 'success' ? (
                            <ShieldCheck className="size-3" aria-hidden="true" />
                          ) : (
                            <Shield className="size-3" aria-hidden="true" />
                          )}
                          <span>{isolation.label}</span>
                        </V1Badge>
                      ) : null}
                    </div>

                    <div className="flex items-center gap-1.5">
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
                      <V1Button
                        size="xs"
                        variant="danger"
                        disabled={Boolean(busyKey) || destructiveDisabled}
                        onClick={() => setRemoveMachine(machine)}
                      >
                        <Trash2 className="size-3" aria-hidden="true" />
                        <span>{t('v1b3.compute.machineRemoveBtn')}</span>
                      </V1Button>
                    </div>
                  </div>

                  {checks[machine.id] && <p role="status">{formatTime(checks[machine.id]!.at)} · {checks[machine.id]!.text}</p>}
                  <MachineManagement machine={machine} fleet={fleet} refresh={refreshAll} />
                  {/* Executor auth summary strictly via canonical `executorAuthState()` */}
                  {reportedExecutors.length > 0 ? (
                    <div className="flex flex-wrap items-center gap-1.5 pl-5">
                      {reportedExecutors.map((ex) => {
                        const auth = executorAuthState(ex);
                        const offersMachineSignIn = Boolean(
                          accountsPage.account_logins?.[ex.executor]?.some((o) => o.way === 'machine'),
                        );
                        const canSignIn = Boolean(
                          ex.installed
                          && ex.unusable === undefined
                          && offersMachineSignIn,
                        );
                        return (
                          <span
                            key={ex.executor}
                            data-machine-exec={ex.executor}
                            className="inline-flex items-center gap-1"
                          >
                            <V1Badge
                              tone={auth === 'signed_in' ? 'success' : auth === 'signed_out' ? 'waiting' : 'neutral'}
                            >
                              {ex.executor}{ex.version ? ` ${ex.version}` : ''}
                            </V1Badge>
                            {canSignIn ? (
                              <V1Button
                                size="xs"
                                variant="ghost"
                                disabled={Boolean(busyKey)}
                                onClick={() => setSignInTarget({ machine, executor: ex.executor })}
                              >
                                {auth === 'signed_in' ? t('mach.exec.reSignIn') : t('mach.pool.signInBtn')}
                              </V1Button>
                            ) : null}
                          </span>
                        );
                      })}
                    </div>
                  ) : null}

                  {/* Bounded output / unverified run blocking warnings & clickable links */}
                  {(boundedBlocked || unverifiedRuns > 0 || unfinishedTasks.length > 0) ? (
                    <div className="ml-5 flex flex-col gap-1 rounded-[var(--radius-v1-xs)] bg-[var(--state-waiting-soft)] px-2.5 py-2 text-[11.5px] text-[var(--state-waiting)]">
                      {boundedBlocked ? (
                        <span className="inline-flex items-center gap-1.5">
                          <AlertTriangle className="size-3 flex-none" aria-hidden="true" />
                          <span>{t('v1b3.compute.machineBoundedBlocked', { count: unknownSources })}</span>
                        </span>
                      ) : null}
                      {unverifiedRuns > 0 ? (
                        <span className="inline-flex items-center gap-1.5">
                          <Lock className="size-3 flex-none" aria-hidden="true" />
                          <span>{t('v1b3.compute.machineUnverifiedBlocked', { count: unverifiedRuns })}</span>
                        </span>
                      ) : null}
                      {unfinishedTasks.length > 0 ? (
                        <div className="flex flex-wrap items-center gap-2">
                          <span>{t('v1b3.compute.machineBlockingTasks')}</span>
                          {unfinishedTasks.map((task) => (
                            <Link
                              key={task.task_id}
                              to={`/dispatch?task=${encodeURIComponent(task.task_id)}`}
                              className="inline-flex items-center gap-0.5 underline hover:opacity-80"
                            >
                              <span>{middleTruncateFilename(humanizeDisplayPath(task.title), 32)}</span>
                              <ArrowUpRight className="size-3" aria-hidden="true" />
                            </Link>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </section>

      <V1ConfirmDialog
        open={Boolean(removeMachine)}
        title={t('v1b3.compute.machineRemoveTitle', { name: removeMachine?.id ?? '' })}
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
            title={t('mach.signIn.dialogTitle', { machine: signInTarget.machine.id, executor: signInTarget.executor })}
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
