import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { notifyManager, onlineManager, QueryObserver, useMutation, useQueryClient } from '@tanstack/react-query';
import { executorAuthState, type ExecutorInstallPlan } from '@shared/node-protocol.ts';
import { confirmedSignedOut as signedOut, jobKey, versionOf, type ExecutorFleetStatus, type ExecutorUpdateJobView } from '@shared/executor-updates.ts';
import { MachineSignInSteps, type RepairSignIn } from '@/components/machine-sign-in';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogTrigger } from '@/components/ui/dialog';
import { ApiError, operationKey, privatePost as post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { providerLabelOf } from '@/lib/logical-accounts';
import { isPermanentActiveMachine } from '@/lib/machines';
import { accountsQuery, executorUpdatesQuery, projectsQuery } from '@/lib/queries';
import type { AccountsAndMachines, Machine, MachineExecutor, MachineLogin, Placement, Project, RepairInheritance, RouterCandidate } from '@/lib/types';
import { humanizeDisplayPath } from '../primitives';
import { machineLabel } from '../compute/machine-status';

// One observer and polling timer per editor, subscribed only while a target has an install plan.
export function useRepairFleet() {
  const client = useQueryClient();
  return useMemo(() => new QueryObserver(client, {...executorUpdatesQuery, retry:false,
    notifyOnChangeProps:['data','error','status']}), [client]);
}

const inactive = () => () => {};

interface Target {
  updates: ReturnType<typeof useRepairFleet>;
  projectId: string;
  machine: Machine;
  login?: MachineLogin;
  selected: RouterCandidate;
  placement: Placement;
  inherit?: RepairInheritance;
  scope?: object;
  disabled?: boolean;
}

type Receipt = {status?: ExecutorFleetStatus; queued: ExecutorUpdateJobView[]; authorize_job?: string; authorize_once?: string};

function useInstall({ updates, projectId, machine, selected, placement, inherit, scope, disabled, report, plan, refresh, both, pending, begin, finish }: Target & {
  report?: MachineExecutor;
  plan?: ExecutorInstallPlan;
  both: boolean;
  pending: boolean;
  refresh: (reported?: boolean) => Promise<boolean>;
  begin: (authorize: boolean) => void;
  finish: (proof?: RepairSignIn) => void;
}) {
  const { t } = useI18n();
  const client = useQueryClient();
  const {executor} = selected;
  // Match useMutation's notification batch for a receipt that also supplies fleet data.
  const subscribe = useCallback((notify: () => void) => updates.subscribe(notifyManager.batchCalls(notify)), [updates]);
  const fleet = useSyncExternalStore(plan ? subscribe : inactive, () => updates.getCurrentResult());
  const blocked = () => {
    const {data,isError} = updates.getCurrentResult();
    return isError || !data?.admission || data.admission.host_block || data.admission.unverified_by_machine[machine.id];
  };
  const key = jobKey(machine.id, executor);
  const current = fleet.data?.active_by_key?.[key];
  const job = current?.machine_uid === machine.uid ? current : undefined;
  // The ref invalidates an in-flight read synchronously, even before React renders the cancellation.
  const intent = useRef<string | null>(null);
  function cancel() {
    if (!intent.current) return;
    intent.current = null;
    begin(false);
  }
  const bound = (j: ExecutorUpdateJobView) => j.machine_uid === machine.uid && j.machine_id === machine.id &&
    j.node_id === machine.node?.node_id && j.executor === executor && j.install_project === projectId &&
    plan && j.plan?.key === plan.key && j.plan.method === plan.method && j.before_version === null && j.trigger === 'manual';
  const install = useMutation({
    onMutate: () => client.getQueryState(executorUpdatesQuery.queryKey),
    // Never park a write to send after reconnect, when the owner may have changed targets.
    networkMode: 'always', retry: false, gcTime: 0,
    mutationFn: ({install_request,plan}:{install_request:string; plan:ExecutorInstallPlan}) => post<Receipt>('/api/executors/updates/run', {
      executor, inherit, install_request, machine_ids: [machine.id], approvals: [[machine.uid, null, plan.key, 'install', projectId]],
      ...(both && {authorize:{account:selected.id, mode:placement.placement_mode, access:placement.local_access}}),
    }).catch(async error => {
      if (!(error instanceof ApiError && error.status === 400)) throw error;
      await refresh(true);
      return {queued:[]} as Receipt;
    }),
    onSettled: async (answer, _error, _input, before) => {
      if (!onlineManager.isOnline()) return;
      // The POST includes a snapshot. A concurrent read or invalidation takes precedence.
      const status = answer?.status;
      const running = status?.active_by_key?.[key];
      if (before?.fetchStatus === 'idle' && !before.isInvalidated && before === client.getQueryState(executorUpdatesQuery.queryKey)
        && status?.admission && running?.state === 'updating' && bound(running) && running.id === answer?.queued?.[0]?.id)
        client.setQueryData(executorUpdatesQuery.queryKey, status);
      else await updates.refetch();
    },
  });
  useEffect(() => {
    if (!pending && machine.node?.executors?.fresh && report?.installed && (install.isError || install.isSuccess)) install.reset();
  }, [pending, machine.node?.executors, report, install.isError, install.isSuccess]);
  const receipt = install.data;
  const queued = receipt?.queued?.[0];
  const refused = receipt?.queued?.length === 0;
  // Observing the job cannot replace the original response or its single-use approval.
  const own = job && bound(job) && (queued?.id ? queued.id === job.id
    : install.isError && !!install.variables && install.variables.install_request === job.install_request);
  const uncertain = !refused && (install.isError || install.isSuccess) && (!own || fleet.isError);
  const denied = blocked();
  const succeeded = own && job.state === 'succeeded';
  useLayoutEffect(() => {
    if (!pending || !plan) return;
    const offline = onlineManager.subscribe(online => { if (!online) cancel(); });
    window.addEventListener('pagehide', cancel);
    return () => { intent.current = null; offline(); window.removeEventListener('pagehide', cancel); };
  }, [pending, plan, scope]);
  useEffect(() => {
    if (!pending || !plan) return;
    if (!both || disabled || denied || !report || (report.installed ? !signedOut(report) : report.update_plan?.key !== plan.key) ||
      job?.state === 'reconciling' || (job?.wait_reason && job.wait_reason !== 'occupied')) cancel();
    if (uncertain || refused || install.isError || (own && job.finished_at && !succeeded)) {
      intent.current = null;
      finish();
    }
  }, [pending, both, disabled, denied, uncertain, report, job, own, succeeded, install.isError, refused]);
  useEffect(() => {
    if (!pending || !plan || current?.state !== 'succeeded') return;
    if (uncertain || install.isError) return void refresh();
    if (!succeeded) return;
    // A live update can deliver this install's report before its receipt. Always recheck the project.
    const cached = client.getQueryState(accountsQuery.queryKey);
    const reported = cached?.status === 'success' && cached.fetchStatus === 'idle' && !cached.isInvalidated &&
      !!job.install_report_at && job.install_report_at === machine.node.executors?.at &&
      !!report?.installed && report.version === job.after_version;
    let active = true;
    void refresh(reported).then(ok => {
      if (!active) return;
      const at = intent.current;
      intent.current = null;
      if (!ok || !at || blocked() || updates.getCurrentResult().data?.active_by_key[key] !== job ||
        !queued || receipt.queued.length !== 1 || !receipt.authorize_once ||
        receipt.authorize_job !== job.id || !bound(queued) || !job.updated || job.method !== plan.method ||
        !job.install_report_at || !(Date.parse(job.install_report_at) > Date.parse(at)) || !onlineManager.isOnline()) return finish();
      const data = client.getQueryData<AccountsAndMachines>(accountsQuery.queryKey);
      const fresh = data?.machines.find(m => m.uid === machine.uid && m.id === machine.id)?.node;
      const item = fresh?.executors?.executors.find(e => e.executor === executor);
      const project = client.getQueryData<Project[]>(projectsQuery.queryKey)?.find(p => p.id === projectId);
      const account = project?.router_candidates?.find(c => c.id === selected.id && c.executor === executor);
      const source = project?.router_inheritance?.[inherit?.lead_id ? 'lead' : 'router'];
      if (inherit && (source?.account !== inherit.account || source.source !== inherit.source || source.tier !== inherit.tier)) return finish();
      if (!account?.can_route || account.blocked_reason || !account.machine_refs.length || !fresh?.connected ||
        JSON.stringify(account.member_ids) !== JSON.stringify(selected.member_ids) ||
        !fresh.executors?.fresh || fresh.node_id !== job.node_id || fresh.executors.at !== job.install_report_at || !signedOut(item) ||
        !job.after_version || job.after_version !== item?.version || !data?.account_logins?.[executor]?.some(o => o.way === 'machine' && o.available))
        return finish();
      finish({project_id:projectId, install_job:job.id, install_once:receipt.authorize_once});
    });
    return () => { active = false; };
  }, [succeeded, uncertain, install.isError, current?.id, current?.state]);
  const progress = job && !job.finished_at;
  const message = progress && job.wait_reason ? t('v1b3.compute.updateWait.' + job.wait_reason)
    : progress ? t(job.state === 'updating' ? 'mach.cli.stateInstalling' : 'w3b.compute.' + job.state)
    : install.isPending || (pending && install.isIdle) ? t('mach.repair.requesting')
    : refused ? t('mach.repair.refused')
    : uncertain ? t('mach.repair.unknown')
    : succeeded ? t(pending ? 'mach.repair.verifying' : 'mach.repair.readFailed')
    : fleet.isPending ? t('mach.repair.verifying')
    : denied ? t('mach.repair.blocked')
    : job?.state === 'failed' || job?.state === 'unsupported' ? t('mach.repair.failed') : null;
  return {message, cancel, start:plan && !progress && !install.isPending && !uncertain && !succeeded && !denied ? () => {
    intent.current = both && onlineManager.isOnline() ? machine.node.executors?.at ?? null : null;
    begin(!!intent.current);
    install.mutate({install_request:operationKey(), plan});
  } : undefined};
}

// Identity and permission are separate. An old member or a failed probe can prove neither a match nor a mismatch.
function targetState(selected: RouterCandidate, report: MachineExecutor | undefined, fresh: boolean,
  login: MachineLogin | undefined, matched: boolean) {
  if (!report) return 'noReport';
  if (!fresh) return 'staleReport';
  if (!report.installed) return 'missing';
  const auth = executorAuthState(report);
  if (auth === 'unusable') return 'unsupported';
  const usable = matched && auth === 'signed_in' && !login?.refused && login?.configured && login.usable_here && login.can_route;
  const live = auth === 'signed_in' && !report.error ? report.subscription_id : undefined;
  if (!selected.machine_refs.length) {
    if (report.credential?.adopted !== false) return 'managed';
    return selected.subscription && usable && live === selected.id ? 'matched' : 'managedBlocked';
  }
  if (signedOut(report)) return 'authorizeHint';
  if (!selected.subscription) return usable ? 'pinned' : 'unavailable';
  if (!live || (live === selected.id && !matched)) return 'unknown';
  if (live !== selected.id) return 'mismatch';
  return usable ? 'matched' : 'unavailable';
}

export function RouterRepair({ matched, ...target }: Target & {matched: boolean}) {
  const { t } = useI18n();
  const client = useQueryClient();
  const {machine, login, disabled, projectId, selected, inherit, scope} = target;
  const {executor, subscription:verified} = selected;
  const needLogin = selected.machine_refs.length > 0;
  // The settings page already observes this snapshot. Avoid an observer per target.
  const page = client.getQueryData<AccountsAndMachines>(accountsQuery.queryKey);
  type Step = {scope?: object} & ({plan: ExecutorInstallPlan; both: boolean} | {proof: RepairSignIn} | {read:'checking' | 'failed'});
  const [step, setStep] = useState<Step>();
  if (step && (step.scope !== scope || (!machine.node?.connected && !('read' in step)))) setStep(undefined);
  const pending = step && 'plan' in step ? step : undefined;
  const open = step && 'proof' in step ? step.proof : undefined;
  const setOpen = (proof?: RepairSignIn) => setStep(proof && {scope, proof});
  const status = useRef<HTMLParagraphElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const read = step && 'read' in step ? step.read : null;
  const refresh = async (reported = false, installation = false) => {
    const queries = !machine.node?.connected ? [accountsQuery] : reported ? [projectsQuery] : [accountsQuery, projectsQuery];
    return Promise.all([...queries, ...(installation ? [executorUpdatesQuery] : [])].map(query =>
      client.invalidateQueries({queryKey:query.queryKey, exact:true}, {throwOnError:true}))).then(() => true, () => false);
  };
  function check(installation: boolean) {
    if (pending) return void refresh(false, true);
    const current = open ? step : {scope,read:'checking'} as const;
    if (!open) {
      status.current?.focus();
      setStep(current);
    }
    void refresh(!!open, installation).then(ok => {
      setStep(prev => prev !== current ? prev : ok ? undefined : {scope,read:'failed'});
    });
  }
  const connected = !!machine.node?.connected;
  const report = machine.node?.executors?.executors.find(item => item.executor === executor);
  const name = providerLabelOf(executor);
  const version = report?.version && versionOf(report.version);
  const offer = page?.account_logins?.[executor]?.find(item => item.way === 'machine');
  const fresh = machine.node?.executors?.fresh === true;
  const state = connected ? targetState(selected, report, fresh, login, matched) : 'offline';
  const plan = pending?.plan ?? (connected && report?.installed === false && report.update_supported ? report.update_plan ?? undefined : undefined);
  const both = needLogin && !!offer?.available && (pending?.both ?? true);
  const description = useId();
  const install = useInstall({...target, disabled:disabled || !fresh || !connected || !isPermanentActiveMachine(machine), report, refresh, both, plan, pending:!!pending,
    begin:authorize => plan && setStep({scope,plan,both:authorize}), finish:setOpen});
  if (connected && !isPermanentActiveMachine(machine)) return null;
  const continuing = !!pending && both;
  const replace = state === 'mismatch';
  const action = replace || state === 'authorizeHint';
  const signIn = !pending && action && offer?.available;
  const message = plan && fresh && install.message;
  const info = open || read === 'checking' ? t('mach.repair.verifying')
    : read === 'failed' ? t('mach.repair.readFailed')
    : state === 'offline' ? t('v1.router.offline')
    : message ? <><span className="break-keep">{message}</span>{pending && needLogin && !continuing && ' · ' + t('mach.repair.noFollowup')}</>
    : state === 'missing' && !plan ? t('mach.repair.manual')
    : state === 'missing' ? !pending && both
      ? t('mach.repair.notice', {name:verified ? humanizeDisplayPath(selected.name) : t('mach.repair.localAccount')})
      : t('mach.exec.notInstalled')
    : state === 'unknown' ? t('v1.router.unknown')
    : action && !offer?.available ? (replace ? t('mach.repair.mismatch') + ' ' : '') + t('mach.repair.local')
    : t('mach.repair.' + state);
  return <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs leading-[1.5] text-[var(--fg-secondary)]">
    <p role="status" ref={status} tabIndex={-1} className="min-w-0 text-balance wrap-anywhere">
      {machineLabel(machine)} · {name} {version} · {info}
    </p>
    {continuing && <>
      <span id={description}>{t('mach.repair.continueInstall')}</span>
      <Button variant="ghost" className="min-h-10 max-w-full whitespace-normal" aria-describedby={description} onClick={() => {
        status.current?.focus();
        install.cancel();
      }}>{t('mach.repair.cancel')}</Button>
    </>}
    {install.start && <Button className="min-h-10" disabled={disabled || !!read || !fresh || !!pending} onClick={() => {
      status.current?.focus();
      install.start?.();
    }}>{t(both ? 'mach.repair.both' : 'mach.repair.install')}</Button>}
    {(signIn || open || read) && <Dialog open={!!open} onOpenChange={show =>
      setOpen(show && machine.node.executors ? {project_id: projectId, report_at: machine.node.executors.at, replace, inherit, account:verified && !inherit ? selected.id : undefined} : undefined)}>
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
        {verified && <p className="mb-3 wrap-anywhere text-sm">{t('mach.repair.target', {name:humanizeDisplayPath(selected.name)})}</p>}
        <MachineSignInSteps repair={open} executor={executor} fixedMachine={machine} busy={Boolean(disabled)}
          page={page} onBack={() => setOpen(undefined)} onDone={() => check(false)}/>
      </DialogContent>}
    </Dialog>}
    {!open && !continuing && (read || (state !== 'matched' && state !== 'managed')) &&
      <Button variant="ghost" className="min-h-10" disabled={read === 'checking' || disabled} onClick={() => check(!!plan)}>
        {t('mach.repair.refresh')}
      </Button>}
  </div>;
}
