import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ArrowRightLeft, RefreshCw, Server, Shield, Trash2 } from 'lucide-react';
import { MachineExecutors } from './machine-executors';
import type { ExecutorFleetStatus } from '@shared/executor-updates.ts';
import type { MachineReplacementApplyResult } from '@shared/machine-replacement.ts';
import { formatTime } from '@shared/time.ts';
import { MachineSignInSteps } from '@/components/machine-sign-in';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { del, post } from '@/lib/api';
import { useComputeCopy } from './copy';
import { useI18n } from '@/lib/i18n';
import { invalidateDomains } from '@/lib/query-bus';
import type { AccountsAndMachines, Machine } from '@/lib/types';
import { cn } from '@/lib/utils';
import { V1Empty, V1Badge, V1Button, V1ConfirmDialog } from '../primitives';
import { MachineActionButton } from './machine-action-button';
import { MachineRelease } from './machine-release';
import { MachineManagement } from './machine-management';
import { MachineReplaceDialog } from './machine-replace-dialog';
import { blockingReasonsForMachine, focusMachine, isDestroyedMachine, machineLabel } from './machine-status';
import type { MachineActions } from './machine-actions';
import { StaleRegistrationsSection, type ReplacementTargetSpec } from './stale-registrations-section';

function hasMachineReferences(machine: Machine): boolean {
  const ref = machine.references;
  if (!ref) return false;
  return ref.project_count > 0
    || ref.folder_source_count > 0
    || ref.placement_count > 0
    || ref.queued_task_count > 0
    || ref.other_unfinished_task_count > 0;
}

export function MachineList({ accountsPage, fleet, actions, unverified, onIsolation }: {
  accountsPage: AccountsAndMachines;
  fleet: ExecutorFleetStatus | undefined;
  actions: MachineActions;
  unverified: boolean;
  onIsolation: (machine: Machine) => void;
}) {
  const { t } = useI18n();
  const copy = useComputeCopy();
  const client = useQueryClient();
  const { busyKey, clearError, perform, refreshAll } = actions;
  const permanentMachines = accountsPage.machines.filter(machine => !machine.pool_id && !isDestroyedMachine(machine));
  const permanentActiveCandidates = permanentMachines.filter(machine => !machine.node.ephemeral && machine.lifecycle !== 'retired');
  const staleRegistrations = accountsPage.stale_registrations ?? [];
  const [removeMachine, setRemoveMachine] = useState<Machine | null>(null);
  const [replaceTarget, setReplaceTarget] = useState<ReplacementTargetSpec | null>(null);
  const [replaceNotice, setReplaceNotice] = useState<string | null>(null);
  const [signInTarget, setSignInTarget] = useState<{ machine: Machine; executor: string } | null>(null);
  const [checks, setChecks] = useState<Record<string, { at: string; text: string }>>({});

  const currentRemoval = permanentMachines.find(machine => machine.uid === removeMachine?.uid);
  const canRemove = currentRemoval && !unverified && !blockingReasonsForMachine(currentRemoval).blocked;

  async function handleReplacementDone(result: MachineReplacementApplyResult): Promise<void> {
    setReplaceTarget(null);
    setReplaceNotice(result.summary);
    await invalidateDomains(client, ['machines', 'accounts', 'quota', 'projects', 'tasks', 'state', 'overview']);
  }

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
      {replaceNotice ? (
        <p role="status" className="mt-4 rounded-[var(--radius-v1-sm)] bg-[var(--state-success-soft)] px-3 py-2 text-xs text-[var(--state-success)]">
          {replaceNotice}
        </p>
      ) : null}

      <StaleRegistrationsSection
        items={staleRegistrations}
        disabled={Boolean(busyKey) || unverified}
        onOpen={(spec) => { clearError(); setReplaceNotice(null); setReplaceTarget(spec); }}
      />

      <section tabIndex={-1} data-slot="v1-permanent-machines" className="flex flex-col gap-3 py-5">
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
                  id={'registration-' + machine.uid}
                  tabIndex={-1}
                  className="grid min-w-0 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--accent-focus)] grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2.5 px-4 py-3.5 text-xs transition-colors duration-[75ms] hover:bg-[var(--bg-hover)]"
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
                    <V1Badge wrap tone={machine.node.connected ? 'success' : 'ended'}>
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
                    {!machine.node.ephemeral && machine.references && machine.references.project_count > 0 ? (
                      <V1Badge wrap tone={machine.references.sole_machine_project_count > 0 && !machine.node.connected ? 'waiting' : 'neutral'}>
                        {t('mach.replace.refProjects', { count: machine.references.project_count })}
                        {machine.references.folder_source_count > 0
                          ? ` · ${t('mach.replace.refFolders', { count: machine.references.folder_source_count })}`
                          : ''}
                      </V1Badge>
                    ) : null}
                    {!machine.node.ephemeral && (
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        {(['replace', 'retire'] as const).map(mode => (
                          <V1Button key={mode} size="xs" variant={mode === 'replace' && !machine.node.connected ? 'secondary' : 'ghost'}
                            className="max-sm:min-h-11" disabled={Boolean(busyKey) || unverified}
                            title={unverified ? copy('compute.workspace.check') : undefined}
                            onClick={() => {
                              clearError();
                              setReplaceNotice(null);
                              setReplaceTarget({ oldUid: machine.uid, oldName: machineLabel(machine), oldKind: 'active', initialMode: mode });
                            }}>
                            {mode === 'replace' && <ArrowRightLeft className="size-3" aria-hidden="true" />}
                            {mode === 'replace' ? t('mach.replace.entryBtn') : copy('compute.workspace.retire')}
                          </V1Button>
                        ))}
                        {accountsPage.executors?.length > 0 && <V1Button size="xs" variant="ghost" className="max-sm:min-h-11"
                          onClick={() => focusMachine(machine.uid, 'versions')}>{copy('compute.workspace.versions')}</V1Button>}
                      </div>
                    )}
                  </div>
                  <MachineRelease machine={machine} target={accountsPage.host_version} refresh={refreshAll} />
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
                      <MachineActionButton
                        machine={machine}
                        unverified={unverified}
                        size="xs"
                        variant="danger"
                        label={t('v1b3.compute.machineRemoveBtn')}
                        disabled={Boolean(busyKey)}
                        onClick={() => {
                          if (!machine.node.ephemeral && (!machine.node.connected || hasMachineReferences(machine))) {
                            clearError();
                            setReplaceNotice(null);
                            setReplaceTarget({
                              oldUid: machine.uid,
                              oldName: machineLabel(machine),
                              oldKind: 'active',
                              initialMode: 'retire',
                            });
                          } else {
                            setRemoveMachine(machine);
                          }
                        }}
                      >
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

      <MachineReplaceDialog
        target={replaceTarget}
        candidates={permanentActiveCandidates}
        readOnly={unverified}
        onDone={handleReplacementDone}
        onClose={() => setReplaceTarget(null)}
      />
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
