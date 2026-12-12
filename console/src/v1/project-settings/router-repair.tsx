import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { executorAuthState, type ExecutorInstallPlan } from '@shared/node-protocol.ts';
import { jobKey, versionOf, type ExecutorUpdateJobView } from '@shared/executor-updates.ts';
import { MachineSignInSteps } from '@/components/machine-sign-in';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogTrigger } from '@/components/ui/dialog';
import { post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { providerLabelOf } from '@/lib/logical-accounts';
import { isPermanentActiveMachine } from '@/lib/machines';
import { accountsQuery, executorUpdatesQuery, projectsQuery } from '@/lib/queries';
import type { AccountsAndMachines, Machine } from '@/lib/types';
import { machineLabel } from '../compute/machine-status';

interface Target {
  projectId: string;
  machine: Machine;
  executor: string;
  disabled?: boolean;
}

function Install({ projectId, machine, executor, disabled, plan, refresh }: Target & {
  plan: ExecutorInstallPlan;
  refresh: () => void;
}) {
  const { t } = useI18n();
  const fleet = useQuery(executorUpdatesQuery);
  const admission = fleet.data?.admission;
  const current = fleet.data?.active_by_key?.[jobKey(machine.id, executor)];
  const job = current?.machine_uid === machine.uid ? current : undefined;
  const install = useMutation({
    // Never park a write to send after reconnect, when the owner may have changed targets.
    networkMode: 'always',
    retry: false,
    mutationFn: () => post<{queued: ExecutorUpdateJobView[]}>('/api/executors/updates/run', {
      executor, machine_ids: [machine.id], approvals: [[machine.uid, null, plan.key, 'install', projectId]],
    }),
    onSettled: () => void fleet.refetch(),
  });
  const requested = install.data?.queued?.[0]?.id;
  const waiting = requested && requested !== job?.id;
  const refused = install.data?.queued?.length === 0;
  const uncertain = install.isError || (install.isSuccess && !requested && !refused);
  const blocked = !admission || admission.host_block || admission.unverified_by_machine[machine.id] || fleet.isError;
  const succeeded = job?.state === 'succeeded' && (requested === job.id || uncertain);
  useEffect(() => {
    if (succeeded) refresh();
  }, [succeeded, job?.id]);
  const progress = job && !job.finished_at;
  const message = install.isPending ? t('mach.repair.requesting')
    : progress && job.wait_reason ? t('v1b3.compute.updateWait.' + job.wait_reason)
    : progress ? t(job.state === 'updating' ? 'mach.cli.stateInstalling' : 'w3b.compute.' + job.state)
    : refused ? t('mach.repair.refused')
    : uncertain ? t('mach.repair.unknown')
    : waiting || succeeded ? t('mach.repair.verifying')
    : blocked ? t('mach.repair.blocked')
    : job?.state === 'failed' || job?.state === 'unsupported' ? t('mach.repair.failed') : null;
  return <>
    {message && <span role="status">{message}</span>}
    {!progress && !install.isPending && !uncertain && !waiting && !succeeded && !blocked &&
      <Button className="min-h-10" disabled={disabled} onClick={() => install.mutate()}>{t('mach.repair.install')}</Button>}
  </>;
}

export function RouterRepair({ machine, executor, disabled, matched, needLogin, projectId, verified = true }: Target & {
  matched: boolean;
  needLogin: boolean;
  verified?: boolean;
}) {
  const { t } = useI18n();
  const client = useQueryClient();
  // Both editors already observe this snapshot. Avoid an observer per target.
  const page = client.getQueryData<AccountsAndMachines>(accountsQuery.queryKey);
  const [open, setOpen] = useState(false);
  const status = useRef<HTMLParagraphElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [read, setRead] = useState<'checking' | 'failed' | null>(null);
  const refresh = async (reported = false) => {
    setRead('checking');
    try {
      // A completed sign-in has already waited for accountsQuery to see a new report.
      await Promise.all((reported ? [projectsQuery] : [accountsQuery, projectsQuery]).map(query =>
        client.invalidateQueries({ queryKey: query.queryKey, exact: true }, { throwOnError: true })));
      setRead(null);
    } catch {
      setRead('failed');
    }
  };
  if (!machine.node.connected || !isPermanentActiveMachine(machine)) return null;
  const report = machine.node.executors?.executors.find(item => item.executor === executor);
  const login = machine.logins?.find(item => item.executor === executor);
  const name = providerLabelOf(executor);
  const version = report?.version && versionOf(report.version);
  const offer = page?.account_logins?.[executor]?.find(item => item.way === 'machine');
  const auth = executorAuthState(report, { rejected: login?.refused });
  const plan = report?.installed === false && report.update_supported && report.update_plan;
  const needsAuth = needLogin && (auth !== 'signed_in' || !matched);
  const signIn = needsAuth && report?.installed && auth !== 'unusable' && offer?.available;
  const info = open || read === 'checking' ? t('mach.repair.verifying')
    : read === 'failed' ? t('mach.repair.readFailed')
    : !report ? t('mach.repair.noReport')
    : !report.installed ? t(plan ? 'mach.exec.notInstalled' : 'mach.repair.manual')
    : auth === 'unusable' ? t('mach.repair.unsupported')
    : !needLogin ? t('mach.repair.managed')
    : needsAuth ? !signIn ? t('mach.repair.local')
      : auth === 'signed_in' ? t('mach.repair.mismatch') : t('mach.repair.authorizeHint')
    : !login?.configured || !login.usable_here || login.can_route === false ? t('mach.repair.unavailable')
    : !verified ? t('mach.repair.pinned')
    : t('mach.repair.matched');
  return <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs leading-[1.5] text-[var(--fg-secondary)]">
    <p role="status" ref={status} tabIndex={-1} className="min-w-0 wrap-anywhere">
      {machineLabel(machine)} · {name} {version} · {info}
    </p>
    {plan && <Install {...{projectId, machine, executor, plan, refresh}} disabled={disabled || !!read} />}
    {(signIn || open || read) && <Dialog open={open} onOpenChange={setOpen}>
      {signIn && <DialogTrigger asChild>
        <Button ref={trigger} className="min-h-10" disabled={disabled || !!read}>{t('mach.repair.authorize')}</Button>
      </DialogTrigger>}
      {open && page && <DialogContent
        title={t('mach.signIn.dialogTitle', { machine: machineLabel(machine), executor: name })}
        className="overscroll-contain [&_*]:leading-[1.5] [&_button]:min-h-[40px] [&_button]:min-w-[40px] [&_a]:min-h-[40px] [&_a]:whitespace-normal"
        onCloseAutoFocus={event => {
          if (!trigger.current || trigger.current.disabled) {
            event.preventDefault();
            status.current?.focus();
          }
        }}>
        <MachineSignInSteps repair={projectId} executor={executor} fixedMachine={machine} busy={Boolean(disabled)}
          page={page} onBack={() => setOpen(false)} onDone={() => void refresh(true).then(() => setOpen(false))}/>
      </DialogContent>}
    </Dialog>}
    {(read || !report?.installed || needsAuth || auth === 'unusable' || (needLogin && !verified)) &&
      <Button variant="ghost" className="min-h-10" disabled={read === 'checking' || disabled} onClick={() => void refresh()}>
        {t('mach.repair.refresh')}
      </Button>}
  </div>;
}
