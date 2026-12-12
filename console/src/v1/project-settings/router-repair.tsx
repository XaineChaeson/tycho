import { useEffect, useRef, useState } from 'react';
import { onlineManager, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { executorAuthState, type ExecutorInstallPlan } from '@shared/node-protocol.ts';
import { confirmedSignedOut as signedOut, jobKey, versionOf, type ExecutorUpdateJobView } from '@shared/executor-updates.ts';
import { MachineSignInSteps, type RepairSignIn } from '@/components/machine-sign-in';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogTrigger } from '@/components/ui/dialog';
import { privatePost as post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { providerLabelOf } from '@/lib/logical-accounts';
import { isPermanentActiveMachine } from '@/lib/machines';
import { accountsQuery, executorUpdatesQuery, projectsQuery } from '@/lib/queries';
import type { AccountsAndMachines, Machine, Placement, Project, RouterCandidate } from '@/lib/types';
import { humanizeDisplayPath } from '../primitives';
import { machineLabel } from '../compute/machine-status';

interface Target {
  projectId: string;
  machine: Machine;
  executor: string;
  selected: RouterCandidate;
  placement: Placement;
  disabled?: boolean;
}

type Receipt = {queued: ExecutorUpdateJobView[]; authorize_job?: string; authorize_once?: string};

function Install({ projectId, machine, executor, selected, placement, disabled, plan, refresh, both, pending, begin, finish }: Target & {
  plan: ExecutorInstallPlan;
  both: boolean;
  pending: boolean;
  refresh: (reported?: boolean) => Promise<boolean>;
  begin: (authorize: boolean) => void;
  finish: (proof?: RepairSignIn) => void;
}) {
  const { t } = useI18n();
  const client = useQueryClient();
  const fleet = useQuery({...executorUpdatesQuery, retry:false});
  const admission = fleet.data?.admission;
  const current = fleet.data?.active_by_key?.[jobKey(machine.id, executor)];
  const job = current?.machine_uid === machine.uid ? current : undefined;
  // The ref invalidates an in-flight read synchronously, even before React renders the cancellation.
  const intent = useRef<string | null>(null);
  function cancel() {
    if (!intent.current) return;
    intent.current = null;
    begin(false);
  }
  const install = useMutation({
    // Never park a write to send after reconnect, when the owner may have changed targets.
    networkMode: 'always', retry: false, gcTime: 0,
    mutationFn: () => post<Receipt>('/api/executors/updates/run', {
      executor, machine_ids: [machine.id], approvals: [[machine.uid, null, plan.key, 'install', projectId]],
      ...(both && {authorize:{account:selected.id, mode:placement.placement_mode, access:placement.local_access}}),
    }),
    onSettled: async () => { if (onlineManager.isOnline()) await fleet.refetch(); },
  });
  const receipt = install.data;
  const queued = receipt?.queued?.[0];
  const requested = queued?.id;
  const refused = receipt?.queued?.length === 0;
  const uncertain = install.isError || (install.isSuccess && !refused && (!requested || requested !== job?.id || fleet.isError));
  const blocked = !admission || admission.host_block || admission.unverified_by_machine[machine.id] || fleet.isError;
  const succeeded = job?.state === 'succeeded' && requested === job.id;
  const report = machine.node.executors?.executors.find(item => item.executor === executor);
  useEffect(() => {
    const offline = onlineManager.subscribe(online => { if (!online) cancel(); });
    window.addEventListener('pagehide', cancel);
    return () => { intent.current = null; offline(); window.removeEventListener('pagehide', cancel); };
  }, [plan]);
  useEffect(() => {
    if (!pending) return;
    if (!both || disabled || blocked || !report || (report.installed ? !signedOut(report) : report.update_plan?.key !== plan.key) ||
      job?.state === 'reconciling' || (job?.wait_reason && job.wait_reason !== 'occupied')) cancel();
    if (uncertain || refused || (requested && requested === job?.id && job.finished_at && !succeeded)) {
      intent.current = null;
      finish();
    }
  }, [pending, both, disabled, blocked, uncertain, report, job, requested, refused]);
  useEffect(() => {
    if (current?.state !== 'succeeded') return;
    if (uncertain) return void refresh();
    if (!pending || !succeeded) return;
    // A live update can deliver this install's report before its receipt. Always recheck the project.
    const cached = client.getQueryState(accountsQuery.queryKey);
    const reported = cached?.status === 'success' && cached.fetchStatus === 'idle' && !cached.isInvalidated &&
      !!job.install_report_at && job.install_report_at === machine.node.executors?.at &&
      !!report?.installed && report.version === job.after_version;
    void refresh(reported).then(ok => {
      const at = intent.current;
      intent.current = null;
      const bound = (j: ExecutorUpdateJobView) => j.machine_uid === machine.uid && j.machine_id === machine.id &&
        j.node_id === machine.node.node_id && j.executor === executor && j.install_project === projectId &&
        j.plan?.key === plan.key && j.plan.method === plan.method && j.before_version === null && j.trigger === 'manual';
      if (!ok || !at || !queued || receipt?.queued.length !== 1 || !receipt.authorize_once ||
        receipt.authorize_job !== job.id || !bound(job) || !bound(queued) || !job.updated || job.method !== plan.method ||
        !job.install_report_at || !(Date.parse(job.install_report_at) > Date.parse(at)) || !onlineManager.isOnline()) return finish();
      const data = client.getQueryData<AccountsAndMachines>(accountsQuery.queryKey);
      const fresh = data?.machines.find(m => m.uid === machine.uid && m.id === machine.id)?.node;
      const item = fresh?.executors?.executors.find(e => e.executor === executor);
      const project = client.getQueryData<Project[]>(projectsQuery.queryKey)?.find(p => p.id === projectId);
      const account = project?.router_candidates?.find(c => c.id === selected.id && c.executor === executor);
      if (!account?.can_route || account.blocked_reason || !account.machine_refs.length || !fresh?.connected ||
        JSON.stringify(account.member_ids) !== JSON.stringify(selected.member_ids) ||
        fresh.node_id !== job.node_id || fresh.executors?.at !== job.install_report_at || !signedOut(item) ||
        !job.after_version || job.after_version !== item?.version || !data?.account_logins?.[executor]?.some(o => o.way === 'machine' && o.available))
        return finish();
      finish({project_id:projectId, install_job:job.id, install_once:receipt.authorize_once});
    });
  }, [succeeded, uncertain, current?.id, current?.state]);
  const progress = job && !job.finished_at;
  const message = install.isPending ? t('mach.repair.requesting')
    : progress && job.wait_reason ? t('v1b3.compute.updateWait.' + job.wait_reason)
    : progress ? t(job.state === 'updating' ? 'mach.cli.stateInstalling' : 'w3b.compute.' + job.state)
    : refused ? t('mach.repair.refused')
    : uncertain ? t('mach.repair.unknown')
    : succeeded ? t(pending ? 'mach.repair.verifying' : 'mach.repair.readFailed')
    : blocked ? t('mach.repair.blocked')
    : job?.state === 'failed' || job?.state === 'unsupported' ? t('mach.repair.failed') : null;
  return <>
    {pending && both && <Button variant="ghost" className="min-h-10" onClick={cancel}>{t('mach.repair.cancel')}</Button>}
    {message && <span role="status">{message}</span>}
    {!progress && !install.isPending && !uncertain && !succeeded && !blocked &&
      <Button className="min-h-10" disabled={disabled || pending} onClick={() => {
        intent.current = both && onlineManager.isOnline() ? machine.node.executors?.at ?? null : null;
        begin(!!intent.current);
        install.mutate();
      }}>{t(both ? 'mach.repair.both' : 'mach.repair.install')}</Button>}
  </>;
}

export function RouterRepair({ machine, executor, disabled, matched, needLogin, projectId, selected, placement, verified = true }: Target & {
  matched: boolean;
  needLogin: boolean;
  verified?: boolean;
}) {
  const { t } = useI18n();
  const client = useQueryClient();
  // The settings page already observes this snapshot. Avoid an observer per target.
  const page = client.getQueryData<AccountsAndMachines>(accountsQuery.queryKey);
  const [open, setOpen] = useState<RepairSignIn>();
  const [pending, setPending] = useState<{plan: ExecutorInstallPlan; both: boolean}>();
  const status = useRef<HTMLParagraphElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [read, setRead] = useState<'checking' | 'failed' | null>(null);
  const refresh = async (reported = false) => {
    setRead('checking');
    try {
      await Promise.all((reported ? [projectsQuery] : [accountsQuery, projectsQuery]).map(query =>
        client.invalidateQueries({ queryKey: query.queryKey, exact: true }, { throwOnError: true })));
      setRead(null);
      return true;
    } catch {
      setRead('failed');
      return false;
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
  const both = needLogin && !!offer?.available && (pending?.both ?? true);
  const targetName = selected.subscription ? humanizeDisplayPath(selected.name) : t('mach.repair.localAccount');
  const replace = !signedOut(report);
  const installPlan = pending?.plan || plan;
  const signIn = !pending && needsAuth && report?.installed && auth !== 'unusable' && offer?.available;
  const info = open || (pending && report?.installed) || read === 'checking' ? t('mach.repair.verifying')
    : read === 'failed' ? t('mach.repair.readFailed')
    : !pending && both && plan ? t('mach.repair.notice', {name:targetName})
    : !report ? t('mach.repair.noReport')
    : !report.installed ? t(plan ? 'mach.exec.notInstalled' : 'mach.repair.manual')
    : auth === 'unusable' ? t('mach.repair.unsupported')
    : !needLogin ? t('mach.repair.managed')
    : needsAuth ? !signIn ? t('mach.repair.local')
      : replace ? t('mach.repair.mismatch') : t('mach.repair.authorizeHint')
    : !login?.configured || !login.usable_here || login.can_route === false ? t('mach.repair.unavailable')
    : !verified ? t('mach.repair.pinned')
    : t('mach.repair.matched');
  return <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs leading-[1.5] text-[var(--fg-secondary)]">
    <p role="status" ref={status} tabIndex={-1} className="min-w-0 wrap-anywhere">
      {machineLabel(machine)} · {name} {version} · {info}
    </p>
    {installPlan && <Install {...{projectId, machine, executor, selected, placement, refresh, both, disabled}}
      plan={installPlan} pending={!!pending} begin={authorize => setPending({plan:installPlan,both:authorize})}
      finish={proof => { setPending(undefined); if (proof) setOpen(proof); }} />}
    {(signIn || open || read) && <Dialog open={!!open} onOpenChange={show =>
      setOpen(show && machine.node.executors ? {project_id: projectId, report_at: machine.node.executors.at, replace} : undefined)}>
      {signIn && <DialogTrigger asChild>
        <Button ref={trigger} className="min-h-10" disabled={disabled || !!read}>{t(replace ? 'mach.repair.replace' : 'mach.repair.authorize')}</Button>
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
        {selected.subscription && <p className="mb-3 wrap-anywhere text-sm">{t('mach.repair.target', {name:targetName})}</p>}
        <MachineSignInSteps repair={open} executor={executor} fixedMachine={machine} busy={Boolean(disabled)}
          page={page} onBack={() => setOpen(undefined)} onDone={() => void refresh(true).then(() => setOpen(undefined))}/>
      </DialogContent>}
    </Dialog>}
    {(read || !report?.installed || needsAuth || auth === 'unusable' || (needLogin && !verified)) &&
      <Button variant="ghost" className="min-h-10" disabled={read === 'checking' || disabled} onClick={() => { if (pending) setPending({...pending,both:false}); void refresh(); }}>
        {t('mach.repair.refresh')}
      </Button>}
  </div>;
}
