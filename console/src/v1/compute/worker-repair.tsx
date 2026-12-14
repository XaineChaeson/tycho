import { useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { executorAuthState } from '@shared/node-protocol.ts';
import { jobKey, versionOf, workerInstallable, workerRepairable, type ExecutorFleetStatus } from '@shared/executor-updates.ts';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { MachineSignInSteps } from '@/components/machine-sign-in';
import { post } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { accountsQuery, executorUpdatesQuery } from '@/lib/queries';
import type { AccountsAndMachines, Machine, MachineExecutor } from '@/lib/types';
import { isBareUlid, V1Button, V1ConfirmDialog } from '../primitives';
import { dispatchDiagnosticsQuery } from '../queries';
import type { WorkerTarget } from '../types';
import { machineLabel } from './machine-status';

const names: Record<string, string> = { codex: 'Codex CLI', gemini: 'Antigravity CLI (agy)' };

export function missingLabel(item: MachineExecutor, t: (key: string) => string) {
  if (!names[item.executor]) return t('mach.exec.notInstalled');
  if (!item.probe_failure) return t('mach.worker.legacy');
  if (item.worker_issue === 'denied' || item.worker_issue === 'runtime') return t('mach.worker.' + item.worker_issue);
  if (item.desktop_present) return (item.executor === 'codex' ? 'Codex Desktop' : 'Antigravity') + ' · ' + t('mach.worker.desktop');
  return t('mach.worker.' + item.probe_failure);
}

export function TaskWorkerRepair({ targets }: { targets: WorkerTarget[] }) {
  const { t } = useI18n();
  const accounts = useQuery(accountsQuery);
  const fleet = useQuery(executorUpdatesQuery);
  if (accounts.isError) return <V1Button onClick={() => void accounts.refetch()}>{t('mach.worker.retry')}</V1Button>;
  if (!accounts.data) return <p role="status">{t('mach.worker.checking')}</p>;
  return <div className="grid min-w-0 gap-3">
    {accounts.data.machines.filter(m => targets.some(row => row.uid === m.uid)).map(machine =>
      <WorkerRepair key={machine.uid} machine={machine} accounts={accounts.data!} fleet={fleet.data}
        locked={!fleet.isSuccess} targets={targets.filter(row => row.uid === machine.uid)} />)}
  </div>;
}

interface Approval { executor: string; parts: unknown[] }
export function WorkerRepair({ machine, accounts, fleet, targets, locked }: {
  machine: Machine; accounts: AccountsAndMachines; fleet?: ExecutorFleetStatus; targets?: WorkerTarget[]; locked: boolean;
}) {
  const { t } = useI18n();
  const client = useQueryClient();
  const [approval, setApproval] = useState<Approval>();
  const [signIn, setSignIn] = useState<string>();
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const display = machineLabel(machine);
  const label = isBareUlid(display) ? t('mach.worker.unnamed') : display;
  const report = machine.node.executors;
  const admission = fleet?.admission;
  const offline = !machine.node.connected;
  const blocked = locked || offline || !admission || !!admission.host_block || !!admission.unverified_by_machine[machine.id];
  const task = targets?.[0]?.task;
  const refresh = () => Promise.all([accountsQuery.queryKey, executorUpdatesQuery.queryKey,
    ...(task ? [dispatchDiagnosticsQuery(task).queryKey] : [])].map(queryKey => client.invalidateQueries({ queryKey })));
  const rows = (targets?.map(target => target.executor) ?? Object.keys(names)).map(executor => {
    const item = report?.executors.find(entry => entry.executor === executor);
    const target = targets?.find(row => row.executor === executor);
    const job = fleet?.active_by_key[jobKey(machine.id, executor)];
    const active = job && !job.finished_at;
    const managed = machine.managed_routes?.[executor] === 'available' && (!target || target.access === 'managed');
    const auth = executorAuthState(item);
    const login = auth === 'unusable' ? auth : target?.access === 'none' ? 'noAccess' : managed ? 'managed' : auth;
    const status = !item ? t('mach.exec.notReported') : !item.installed ? missingLabel(item, t)
      : [item.version && versionOf(item.version), t('mach.worker.' + login)].filter(Boolean).join(' · ');
    const canLogin = item?.installed && !managed && !offline && !active && (!target || target.access === 'local') &&
      (auth === 'signed_out' || auth === 'unverified') && accounts.account_logins?.[executor]?.some(entry => entry.way === 'machine');
    const repair = workerRepairable(item);
    const parts = [machine.uid, null, item?.update_plan?.key, repair ? 'repair' : 'install', target?.project ?? null, task ?? null,
      target?.revision ?? null, report?.at, target?.access ?? null, target?.scope ?? null];
    const install = (repair || workerInstallable(item)) && !active;
    const source = item?.worker_path && item.installed ? t('mach.worker.path.' + item.worker_path) : '';
    const evidence = item?.chatgpt_present ? t('mach.worker.chatgpt') : source;
    const detail = active ? t('mach.worker.' + (job.wait_reason === 'unknown' ? 'unknown' : job.state))
      : !item?.installed && item?.command_missing && !install ? t('mach.worker.' + (item.install_block ?? 'unsupported'))
      : job?.worker_install && job.state === 'failed' && !item?.installed ? t('mach.worker.failed') : '';
    return { executor, parts, install, repair, status, canLogin, detail, evidence };
  });
  const current = rows.find(row => row.executor === approval?.executor);
  const stale = !current?.install || JSON.stringify(current.parts) !== JSON.stringify(approval?.parts);

  async function perform(install?: Approval) {
    if (sending.current || offline || (install && (blocked || stale))) return;
    sending.current = true;
    setBusy(true);
    setMessage('');
    try {
      if (install) {
        const reply = await post<{ queued: unknown[] }>('/api/executors/updates/run', {
          machine_ids: [machine.id], executor: install.executor, approvals: [install.parts],
        });
        setMessage(reply.queued.length ? '' : t('mach.worker.changed'));
      } else {
        const result = await post<{ reachable: boolean }>('/api/machines/' + encodeURIComponent(machine.id) + '/check', {});
        setMessage(t(result.reachable ? 'mach.worker.checked' : 'mach.worker.retry'));
      }
    } catch {
      setMessage(t(install ? 'mach.worker.unconfirmed' : 'mach.worker.retry'));
    } finally {
      setApproval(undefined);
      try { await refresh(); } finally { sending.current = false; setBusy(false); }
    }
  }

  return <section data-slot="worker-repair" className="min-w-0 text-xs leading-5 wrap-anywhere">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <strong className="min-w-0">{label}</strong>
      <V1Button variant="ghost" className="pointer-coarse:min-h-[44px]" disabled={busy || offline}
        onClick={() => void perform()}>{t(busy ? 'mach.worker.checking' : 'mach.worker.check')}</V1Button>
    </div>
    <p className="text-[var(--fg-secondary)]">{t('mach.worker.context')}</p>
    <div className="grid gap-x-8 divide-y divide-[var(--border-subtle)] @min-[960px]/machines:grid-cols-2 @min-[960px]/machines:divide-y-0">
      {rows.map(row => <div key={row.executor} className="flex min-w-0 flex-wrap items-center justify-between gap-2 py-2">
        <div className="min-w-0">
          <span className="font-medium">{names[row.executor]}</span>
          <span className="ml-2 text-[var(--fg-secondary)]">{row.status}</span>
          {row.evidence && <p className="text-[var(--fg-secondary)]">{row.evidence}</p>}
          {row.detail && <p role="status">{row.detail}</p>}
        </div>
        {row.install && <V1Button className="h-auto min-h-8 max-w-full whitespace-normal pointer-coarse:min-h-[44px]" disabled={blocked || busy}
          onClick={() => setApproval({ executor: row.executor, parts: row.parts })}>
          {t(row.repair ? 'mach.worker.repair' : 'mach.worker.install', { name: names[row.executor]! })}</V1Button>}
        {row.canLogin && <V1Button className="pointer-coarse:min-h-[44px]" disabled={busy}
          onClick={() => setSignIn(row.executor)}>{t('mach.worker.login', { name: names[row.executor]! })}</V1Button>}
      </div>)}
    </div>
    <p role="status" className="text-[var(--fg-secondary)]">{offline ? t('mach.worker.offline') :
      message || (blocked ? t('mach.worker.blocked') : '')}</p>
    <V1ConfirmDialog open={!!approval} title={t(approval?.parts[3] === 'repair' ? 'mach.worker.repairTitle' : 'mach.worker.title', { name: names[approval?.executor ?? ''] ?? '', machine: label })}
      description={t(approval?.parts[3] === 'repair' ? 'mach.worker.repairConsent' : 'mach.worker.consent', { vendor: approval?.executor === 'codex' ? 'OpenAI' : 'Google' })}
      error={approval && (stale || blocked) ? t('mach.worker.changed') : null} confirmDisabled={stale || blocked}
      confirmLabel={t(approval?.parts[3] === 'repair' ? 'mach.worker.repairConfirm' : 'mach.worker.confirm')} busy={busy} onClose={() => setApproval(undefined)} onConfirm={() => approval && perform(approval)} />
    <Dialog open={!!signIn} onOpenChange={open => { if (!open) setSignIn(undefined); }}>
      {signIn && <DialogContent title={t('mach.signIn.dialogTitle', { machine: label, executor: names[signIn]! })}>
        <MachineSignInSteps page={accounts} executor={signIn} fixedMachine={machine} busy={busy}
          onBack={() => setSignIn(undefined)} onDone={() => { setSignIn(undefined); void refresh(); }} />
      </DialogContent>}
    </Dialog>
  </section>;
}
