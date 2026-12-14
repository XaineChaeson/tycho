import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { notifyManager, onlineManager, QueryObserver, type QueryClient, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { executorAuthState, type ExecutorInstallPlan } from '@shared/node-protocol.ts';
import { confirmedSignedOut as signedOut, jobKey, slotKey, versionOf, type ExecutorFleetStatus, type ExecutorUpdateJobView } from '@shared/executor-updates.ts';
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
import { missingExecutorLabel } from '../compute/executor-repair-card';

// One observer and polling timer per editor, subscribed only while a target has an install plan.
export function useRepairFleet() {
  const client = useQueryClient();
  return useMemo(() => new QueryObserver(client, {...executorUpdatesQuery, retry:false,
    notifyOnChangeProps:['data','error','status']}), [client]);
}

const inactive = () => () => {};

// The original status remains the only live region. A sliver is not a readable result.
export function useResultLink() {
  const {t} = useI18n();
  type Entry = {item: HTMLElement; failed: boolean; stop: () => void};
  const [unseen, setUnseen] = useState<Entry[]>([]);
  const watchResult = useCallback((item: HTMLElement, failed = false) => {
    if (typeof IntersectionObserver === 'undefined') return;
    const entry: Entry = {item, failed, stop() {
      observer.disconnect();
      observer.takeRecords();
      setUnseen(items => items.includes(entry) ? items.filter(i => i !== entry) : items);
    }};
    const observer = new IntersectionObserver(entries => {
      if (entries.some(e => e.intersectionRatio >= 1)) entry.stop();
      else setUnseen(items => items.includes(entry) ? items : [...items, entry]);
    }, {threshold:1});
    observer.observe(item);
    return entry.stop;
  }, []);
  const first = unseen[0];
  const panel = first?.item.closest('[data-slot="sheet"],[data-slot="v1-agent-settings"]');
  const link = first && panel && createPortal(
    <Button variant="ghost" className={`my-1 min-h-11 max-w-[calc(100%-0.5rem)] self-center whitespace-normal text-xs ${first.failed ? 'text-[var(--state-failed)]' : 'text-[var(--accent)]'}`}
      onClick={() => {
        focusResult(first.item, true);
        first.stop();
      }}>{t(first.failed ? 'mach.repair.viewFailure' : 'mach.repair.viewResult')}</Button>, panel);
  return {watchResult, link};
}

// A delayed handoff may reveal the rest of the line, but must not reverse a deliberate scroll.
function focusResult(item: HTMLElement | null, requested = false) {
  if (!item?.isConnected || (!requested && document.activeElement !== document.body && document.activeElement !== item)) return;
  const box = item.getBoundingClientRect();
  let top = 0, bottom = window.innerHeight;
  for (let pane = item.parentElement; pane; pane = pane.parentElement) {
    if (!/auto|scroll|hidden|clip/.test(getComputedStyle(pane).overflowY)) continue;
    const start = pane.getBoundingClientRect().top + pane.clientTop;
    top = Math.max(top, start);
    bottom = Math.min(bottom, start + pane.clientHeight);
  }
  const exposed = Math.min(bottom, box.bottom) - Math.max(top, box.top);
  const style = getComputedStyle(item);
  if (!requested && exposed < Math.min(box.height, parseFloat(style.lineHeight) || parseFloat(style.fontSize))) return;
  item.focus({preventScroll:true});
  item.scrollIntoView({block:requested ? box.height > bottom - top ? 'start' : 'center' : 'nearest', inline:'nearest'});
}

interface Target {
  track?: (request: string, plan: ExecutorInstallPlan, both: boolean) => RecordOutcome;
  transfer?: React.RefObject<boolean>;
  fallback?: React.RefObject<HTMLParagraphElement | null>;
  watchResult?: ReturnType<typeof useResultLink>['watchResult'];
  matched: boolean;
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

type Outcome = {settled?: boolean; refused?: boolean; job?: string; installed?: boolean; opened?: boolean};
type RecordOutcome = (change: Outcome | null) => void;
type Attempt = Outcome & {
  request: string; uid: string; id: string; node: string; project: string; executor: RouterCandidate['executor'];
  plan: string; method: string; both: boolean; rowKey: string | null;
};

// A draft reference survives an involuntary loss of eligibility. The machine and its permissions do not.
export function RepairSlot({position, machine, row, watchResult}: {watchResult: Target['watchResult']; position: number; machine?: Machine; row: Target | string | null}) {
  const [last, setLast] = useState<Attempt>();
  const transfer = useRef(false);
  const fallback = useRef<HTMLParagraphElement>(null);
  const target = typeof row === 'string' ? null : row;
  const rowKey = target && JSON.stringify([target.machine.uid, target.machine.node?.node_id, target.selected.id, target.selected.executor]);
  // Reappearing with the same registration creates a fresh mutation observer.
  if (last?.rowKey && last.rowKey !== rowKey) setLast({...last, rowKey:null});
  const track = (request: string, plan: ExecutorInstallPlan, both: boolean): RecordOutcome => {
    const {machine, selected, projectId} = target!;
    setLast({request, uid:machine.uid, id:machine.id, node:machine.node.node_id, executor:selected.executor,
      project:projectId, plan:plan.key, method:plan.method, both, rowKey:rowKey!});
    return change => setLast(prev => prev?.request !== request ? prev : change ? {...prev,...change} : undefined);
  };
  return <>
    {last && !last.rowKey && <PreviousAttempt attempt={last} watchResult={watchResult} position={position} transfer={transfer} status={fallback}
      changed={!!machine && (machine.uid !== last.uid || machine.node?.node_id !== last.node)}/>}
    {target ? <RouterRepair key={rowKey} {...target} watchResult={watchResult} track={track} transfer={transfer} fallback={fallback}/>
      : typeof row === 'string' && <p role="status" className="text-balance">{row}</p>}
  </>;
}

function PreviousAttempt({attempt:a, position, changed, transfer, status, watchResult}: {
  watchResult: Target['watchResult'];
  attempt: Attempt; position: number; changed: boolean; transfer: React.RefObject<boolean>;
  status: React.RefObject<HTMLParagraphElement | null>;
}) {
  const {t} = useI18n();
  // Read only the existing cache. Losing the last eligible row must also stop its polling timer.
  const {data} = useQuery({...executorUpdatesQuery, enabled:false});
  const current = data?.active_by_slot?.[slotKey(a.uid, a.executor)] ?? data?.active_by_key?.[jobKey(a.id, a.executor)];
  const matches = (j: ExecutorUpdateJobView) => (a.job ? j.id === a.job : j.install_request === a.request) &&
    j.machine_uid === a.uid && j.machine_id === a.id && j.node_id === a.node && j.executor === a.executor &&
    j.install_project === a.project && j.trigger === 'manual' && j.before_version === null &&
    j.plan?.key === a.plan && j.plan.method === a.method;
  const job = current && matches(current) ? current : data?.jobs?.find(matches);
  const installed = a.installed || (job?.state === 'succeeded' && job.updated && job.method === a.method);
  const message = a.refused ? 'declined' : installed ? !a.both ? 'installed' : a.opened ? 'checkAuth' : 'stopped'
    : job?.state === 'failed' || job?.state === 'unsupported' ? 'failed'
    : a.job || job ? 'checkInstall' : a.settled ? 'unknown' : 'requesting';
  useLayoutEffect(() => {
    if (transfer.current || status.current === document.activeElement) focusResult(status.current);
    transfer.current = false;
  }, [transfer, status, message, changed]);
  useEffect(() => {
    if (message !== 'requesting' && status.current) return watchResult?.(status.current);
  }, [message, changed, status, watchResult]);
  return <p ref={status} tabIndex={0} role="status" className="min-w-0 scroll-my-2 text-balance text-xs leading-[1.5]">
    #{position} · {changed && t('mach.repair.changed') + ' '}{t('mach.repair.' + message)}
  </p>;
}

// Read both snapshots after the refresh. The initiating render may still describe the previous registration.
function stillEligible(client: QueryClient, {machine, selected, projectId, inherit}: Target, job: ExecutorUpdateJobView) {
  const {executor} = selected;
  const data = client.getQueryData<AccountsAndMachines>(accountsQuery.queryKey);
  const fresh = data?.machines.find(m => m.uid === machine.uid && m.id === machine.id)?.node;
  const item = fresh?.executors?.executors.find(e => e.executor === executor);
  const project = client.getQueryData<Project[]>(projectsQuery.queryKey)?.find(p => p.id === projectId);
  const account = project?.router_candidates?.find(c => c.id === selected.id && c.executor === executor);
  const source = project?.router_inheritance?.[inherit?.lead_id ? 'lead' : 'router'];
  if (inherit && (source?.account !== inherit.account || source.source !== inherit.source || source.tier !== inherit.tier)) return false;
  return account?.can_route && !account.blocked_reason && account.machine_refs.length > 0 &&
    JSON.stringify(account.member_ids) === JSON.stringify(selected.member_ids) &&
    fresh?.connected && fresh.executors?.fresh && fresh.node_id === job.node_id &&
    fresh.executors.at === job.install_report_at && signedOut(item) && job.after_version === item?.version &&
    !!job.after_version && data?.account_logins?.[executor]?.some(o => o.way === 'machine' && o.available);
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

export function RouterRepair(target: Target) {
  const { t } = useI18n();
  const client = useQueryClient();
  const {machine, login, matched, disabled, projectId, selected, inherit, scope, placement, updates} = target;
  const {executor, subscription:verified} = selected;
  const connected = !!machine.node?.connected;
  const needLogin = selected.machine_refs.length > 0;
  // The settings page already observes this snapshot. Avoid an observer per target.
  const page = client.getQueryData<AccountsAndMachines>(accountsQuery.queryKey);
  type Step = {scope?: object} & ({plan: ExecutorInstallPlan; both: boolean} | {proof: RepairSignIn} | {read:'checking' | 'failed'});
  const [step, setStep] = useState<Step>();
  if (step && (step.scope !== scope || (!connected && !('read' in step)))) setStep(undefined);
  const installing = step && 'plan' in step ? step : undefined;
  const pending = !!installing;
  const open = step && 'proof' in step ? step.proof : undefined;
  const setOpen = (proof?: RepairSignIn) => setStep(proof && {scope, proof});
  const status = useRef<HTMLParagraphElement>(null);
  useLayoutEffect(() => () => {
    if (target.transfer) target.transfer.current = !!status.current?.parentElement?.contains(document.activeElement);
  }, [target.transfer]);
  const trigger = useRef<HTMLButtonElement>(null);
  const read = step && 'read' in step ? step.read : null;
  const refresh = async (reported = false, installation = false) => {
    const queries = !connected ? [accountsQuery] : reported ? [projectsQuery] : [accountsQuery, projectsQuery];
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
  const report = machine.node?.executors?.executors.find(item => item.executor === executor);
  const offer = page?.account_logins?.[executor]?.find(item => item.way === 'machine');
  const fresh = machine.node?.executors?.fresh === true;
  const plan = installing?.plan ?? (connected && report?.installed === false && report.update_supported ? report.update_plan ?? undefined : undefined);
  const both = needLogin && !!offer?.available && (installing?.both ?? true);
  const permanent = isPermanentActiveMachine(machine);
  const unavailable = disabled || !fresh || !connected || !permanent;
  const description = useId();

  // Match useMutation's notification batch for a receipt that also supplies fleet data.
  const subscribe = useCallback((notify: () => void) => updates.subscribe(notifyManager.batchCalls(notify)), [updates]);
  const fleet = useSyncExternalStore(plan ? subscribe : inactive, () => updates.getCurrentResult());
  const blocked = () => {
    const {data,isError} = updates.getCurrentResult();
    return isError || !data?.admission || data.admission.host_block || data.admission.unverified_by_machine[machine.id];
  };
  const key = jobKey(machine.id, executor);
  const slot = slotKey(machine.uid, executor);
  const activeOf = (status: ExecutorFleetStatus | undefined) => status?.active_by_slot?.[slot] ?? status?.active_by_key?.[key];
  const current = activeOf(fleet.data);
  const job = current?.machine_uid === machine.uid ? current : undefined;
  // The ref invalidates an in-flight read synchronously, even before React renders the cancellation.
  const intent = useRef<string | null>(null);
  function cancel() {
    if (!intent.current) return;
    intent.current = null;
    if (plan) setStep({scope, plan, both:false});
  }
  const bound = (j: ExecutorUpdateJobView) => j.machine_uid === machine.uid && j.machine_id === machine.id &&
    j.node_id === machine.node?.node_id && j.executor === executor && j.install_project === projectId &&
    plan && j.plan?.key === plan.key && j.plan.method === plan.method && j.before_version === null && j.trigger === 'manual';
  const install = useMutation({
    onMutate: () => client.getQueryState(executorUpdatesQuery.queryKey),
    // Never park a write to send after reconnect, when the owner may have changed targets.
    networkMode: 'always', retry: false, gcTime: 0,
    mutationFn: ({install_request,plan}:{install_request:string; plan:ExecutorInstallPlan; record?:RecordOutcome}) => post<Receipt>('/api/executors/updates/run', {
      executor, inherit, install_request, machine_ids: [machine.id], approvals: [[machine.uid, null, plan.key, 'install', projectId]],
      ...(both && {authorize:{account:selected.id, mode:placement.placement_mode, access:placement.local_access}}),
    }).catch(error => {
      if (!(error instanceof ApiError && error.status === 400)) throw error;
      return {queued:[]} as Receipt;
    }),
    onSettled: async (answer, _error, input, before) => {
      const queued = answer?.queued;
      input.record?.({settled:true, refused:queued?.length === 0, job:queued?.length === 1 && bound(queued[0]!) ? queued[0]!.id : undefined});
      if (!onlineManager.isOnline()) return;
      // The POST includes a snapshot. A concurrent read or invalidation takes precedence.
      const status = answer?.status;
      const running = activeOf(status);
      if (before?.fetchStatus === 'idle' && !before.isInvalidated && before === client.getQueryState(executorUpdatesQuery.queryKey)
        && status?.admission && running?.state === 'updating' && bound(running) && running.id === answer?.queued?.[0]?.id)
        client.setQueryData(executorUpdatesQuery.queryKey, status);
      else if (answer?.queued?.length === 0) await refresh(false, true);
      else await updates.refetch();
    },
  });
  const settled = install.isError || install.isSuccess;
  useEffect(() => {
    if (settled && !pending && fresh && report?.installed) install.reset();
  }, [pending, fresh, report, settled]);
  const receipt = install.data;
  const queued = receipt?.queued?.[0];
  const refused = receipt?.queued?.length === 0;
  // Observing the job cannot replace the original response or its single-use approval.
  const own = job && bound(job) && (queued?.id ? queued.id === job.id
    : install.isError && !!install.variables && install.variables.install_request === job.install_request);
  const uncertain = !refused && settled && (!own || fleet.isError);
  const denied = blocked();
  const succeeded = own && job.state === 'succeeded';
  const activeRecord = useRef<RecordOutcome | undefined>(undefined);
  const record = install.variables?.record;
  useLayoutEffect(() => {
    if (succeeded && job.updated && job.method === plan?.method) record?.({installed:true});
  }, [succeeded, job, plan, record]);
  useLayoutEffect(() => {
    if (!pending) return;
    const offline = onlineManager.subscribe(online => { if (!online) cancel(); });
    window.addEventListener('pagehide', cancel);
    return () => { intent.current = null; offline(); window.removeEventListener('pagehide', cancel); };
  }, [pending, plan, scope]);
  useEffect(() => {
    if (!pending || !plan) return;
    if (!both || unavailable || denied || !report || (report.installed ? !signedOut(report) : report.update_plan?.key !== plan.key) ||
      job?.state === 'reconciling' || (job?.wait_reason && job.wait_reason !== 'occupied')) cancel();
    if (uncertain || refused || install.isError || (own && job.finished_at && !succeeded)) {
      intent.current = null;
      setOpen();
    }
  }, [pending, both, unavailable, denied, uncertain, report, job, own, succeeded, install.isError, refused]);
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
      if (!ok || !at || blocked() || activeOf(updates.getCurrentResult().data) !== job ||
        !queued || receipt.queued.length !== 1 || !receipt.authorize_once ||
        receipt.authorize_job !== job.id || !bound(queued) || !job.updated || job.method !== plan.method ||
        !job.install_report_at || !(Date.parse(job.install_report_at) > Date.parse(at)) || !onlineManager.isOnline()) return setOpen();
      if (!stillEligible(client, target, job)) return setOpen();
      record?.({opened:true});
      setOpen({project_id:projectId, install_job:job.id, install_once:receipt.authorize_once});
    });
    return () => { active = false; };
  }, [succeeded, uncertain, install.isError, current?.id, current?.state]);
  const progress = job && !job.finished_at;
  const canStart = !progress && !install.isPending && !uncertain && !succeeded && !denied;
  const message = !plan || !fresh ? null
    : progress && job.wait_reason ? t('v1b3.compute.updateWait.' + job.wait_reason)
    : progress ? t(job.state === 'updating' ? 'mach.cli.stateInstalling' : 'w3b.compute.' + job.state)
    : install.isPending || (pending && install.isIdle) ? t('mach.repair.requesting')
    : refused ? t('mach.repair.refused')
    : uncertain ? t('mach.repair.unknown')
    : succeeded ? t(pending ? 'mach.repair.verifying' : 'mach.repair.readFailed')
    : fleet.isPending ? t('mach.repair.verifying')
    : denied ? t('mach.repair.blocked')
    : job?.state === 'failed' || job?.state === 'unsupported' ? t('mach.repair.failed') : null;

  // Reveal before the return link measures this layout. Adding it would shrink the pane.
  useLayoutEffect(() => {
    if (message && status.current === document.activeElement) focusResult(status.current);
  }, [message]);

  const {watchResult} = target;
  const failed = own && !pending && fresh && connected && permanent && !denied && !uncertain &&
    (job.state === 'failed' || job.state === 'unsupported');
  useEffect(() => {
    if (failed && status.current) return watchResult?.(status.current, true);
  }, [failed, watchResult]);

  if (connected && !permanent) return null;
  const name = providerLabelOf(executor);
  const version = report?.version && versionOf(report.version);
  const state = connected ? targetState(selected, report, fresh, login, matched) : 'offline';
  const continuing = pending && both;
  const replace = state === 'mismatch';
  const action = replace || state === 'authorizeHint';
  const signIn = !pending && action && offer?.available;
  const info = open || read === 'checking' ? t('mach.repair.verifying')
    : read === 'failed' ? t('mach.repair.readFailed')
    : state === 'offline' ? t('v1.router.offline')
    : message ? <><span className="break-keep">{message}</span>{pending && needLogin && !continuing && ' · ' + t('mach.repair.noFollowup')}</>
    : state === 'missing' && !plan ? t('mach.repair.manual')
    : state === 'missing' ? !pending && both
      ? t('mach.repair.notice', {name:verified ? humanizeDisplayPath(selected.name) : t('mach.repair.localAccount')})
      : missingExecutorLabel(report, t)
    : state === 'unknown' ? t('v1.router.unknown')
    : action && !offer?.available ? (replace ? t('mach.repair.mismatch') + ' ' : '') + t('mach.repair.local')
    : t('mach.repair.' + state);
  return <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs leading-[1.5] text-[var(--fg-secondary)]">
    <p role="status" ref={status} tabIndex={-1} className="min-w-0 scroll-my-2 text-balance wrap-anywhere">
      {machineLabel(machine)} · {name} {version} · {info}
    </p>
    {continuing && <>
      <span id={description}>{t('mach.repair.continueInstall')}</span>
      <Button variant="ghost" className="min-h-10 max-w-full whitespace-normal" aria-describedby={description} onClick={() => {
        status.current?.focus();
        cancel();
      }}>{t('mach.repair.cancel')}</Button>
    </>}
    {plan && canStart && <Button className="min-h-10 scroll-my-2" disabled={unavailable || !!read || pending} onClick={() => {
      status.current?.focus();
      intent.current = both && onlineManager.isOnline() ? machine.node.executors?.at ?? null : null;
      setStep({scope, plan, both:!!intent.current});
      const install_request = operationKey();
      activeRecord.current = target.track?.(install_request, plan, both);
      install.mutate({install_request, plan, record:activeRecord.current});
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
            focusResult(status.current ?? target.fallback?.current ?? null);
          }
        }}>
        {verified && <p className="mb-3 wrap-anywhere text-sm">{t('mach.repair.target', {name:humanizeDisplayPath(selected.name)})}</p>}
        <MachineSignInSteps repair={open} executor={executor} fixedMachine={machine} busy={Boolean(disabled)}
          page={page} onBack={() => setOpen(undefined)} onDone={() => {activeRecord.current?.(null); check(false);}}/>
      </DialogContent>}
    </Dialog>}
    {!open && !continuing && (read || (state !== 'matched' && state !== 'managed')) &&
      <Button variant="ghost" className="min-h-10" disabled={read === 'checking' || disabled} onClick={() => check(!!plan)}>
        {t('mach.repair.refresh')}
      </Button>}
  </div>;
}
