// Approval follows the original task's grant set, even when another login could run the same CLI.
import { createHash } from 'node:crypto';
import { executorInstallable, executorRepairable, type ExecutorUpdateJobView } from '../shared/executor-updates.ts';
import type { NodeExecutorStatus, NodeExecutorReport } from '../shared/node-protocol.ts';
import { parseTaskPrefer } from '../shared/tasks.ts';
import type { Ledger, MachineRecord } from './ledger.ts';
import { taskHoldEpoch } from './executor-hold.ts';
import { freshModelFacts } from './model-options.ts';
import { workerMachines } from './worker-model.ts';

export type RepairScopeLedger = Partial<Pick<Ledger, 'getTask' | 'getProject' | 'loginPool' | 'listAccounts'
  | 'getTunables' | 'taskSourceState' | 'requireRepairOrigin' | 'loginConfigVersion' | 'listChanges'
  | 'listMachineLogins' | 'taskSource' | 'machineRange' | 'earlyFailoverPlacement' | 'nodePools' | 'workerSelection'>>;

export function taskRepairScope(ledger: RepairScopeLedger, taskId: string, project: string,
  machine: MachineRecord, executor: string) {
  return repairScopeReader(ledger, taskId, project)?.(machine, executor);
}

// One diagnostic response can cover a fleet. Delivery and recovery always build a fresh reader.
export function repairScopeReader(ledger: RepairScopeLedger, taskId: string, project: string) {
  if (!ledger.getTask || !ledger.getProject || !ledger.loginPool || !ledger.listAccounts ||
    !ledger.listMachineLogins || !ledger.taskSource || !ledger.machineRange || !ledger.workerSelection ||
    !ledger.earlyFailoverPlacement || !ledger.nodePools) return;
  const { taskSourceState, loginConfigVersion, requireRepairOrigin, listChanges } = ledger;
  if (!taskSourceState || !loginConfigVersion || !listChanges || !requireRepairOrigin) return;
  try {
    const task = ledger.getTask(taskId);
    if (task.project_id !== project || !['held', 'queued', 'waiting_person'].includes(task.state)
      || ledger.getProject(project).archived_at) return;
    const source = ledger.taskSource(task.id);
    if (source && taskSourceState(task.id) !== 'current') return;
    const epoch = task.state === 'held' ? taskHoldEpoch({ listChanges }, task.id) : null;
    if (task.state === 'held' && !epoch) return;
    const selected = ledger.workerSelection(task.id);
    const accepts = workerMachines({ earlyFailoverPlacement: ledger.earlyFailoverPlacement, nodePools: ledger.nodePools },
      task, source, ledger.machineRange(task));
    const route = parseTaskPrefer(task.prefer_json)?.route;
    const ids = new Set(ledger.loginPool(task, true).ids.filter(id => (!task.login_id || id === task.login_id)
      && (!route || route.some(entry => entry.account === id))));
    const accounts = ledger.listAccounts().filter(row => ids.has(row.id));
    const logins = ledger.listMachineLogins().filter(row => ids.has(row.id));
    const versions = new Map([...accounts, ...logins].map(row => [row.id, loginConfigVersion(row.id)]));
    return (machine: MachineRecord, executor: string) => {
      if ((selected && selected.executor !== executor) || !accepts(machine, { executor })) return;
      if (task.origin_message_id != null) {
        try { requireRepairOrigin(task, machine); } catch { return; }
      }
      const local = logins.filter(row => row.machine === machine.id && row.executor === executor);
      const managed = accounts.filter(row => row.executor === executor);
      const members = [...managed, ...local].map(row => [row.id, row.created_at, versions.get(row.id)]).sort();
      if (!members.length || members.some(([, , version]) => !version)) return;
      const access = managed.length ? 'managed' : 'local';
      const digest = createHash('sha256').update(JSON.stringify([
        project, task.id, task.revision, task.state, epoch, source, task.origin_message_id, selected, route,
        machine.uid, machine.nodeId, machine.scope, executor, access, members,
      ])).digest('hex');
      return { digest, access, epoch, revision: task.revision } as const;
    };
  } catch {
    return;
  }
}

export function taskConsentValid(ledger: RepairScopeLedger, job: ExecutorUpdateJobView,
  machine: MachineRecord) {
  if (!job.repair?.task_id) return true;
  return Boolean(job.install_project && job.repair.scope_digest
    && taskRepairScope(ledger, job.repair.task_id, job.install_project, machine, job.executor)?.digest === job.repair.scope_digest);
}

export function freshRepairReport(ledger: RepairScopeLedger, at: string | undefined) {
  return !!ledger.getTunables && freshModelFacts({ getTunables: ledger.getTunables })(at);
}

// The older lead flow approved a node-generated local install plan before probe details
// travelled with the report. Never use this compatibility rule for a named repair.
export function planMatchesAction(item: NodeExecutorStatus | undefined, repair: boolean, legacyLead: boolean) {
  if (repair) return executorRepairable(item);
  return executorInstallable(item) || (legacyLead && item?.installed === false && item.version === null
    && item.logged_in === null && !item.path && !item.probe_failure && !item.worker_issue && !item.install_block
    && !item.identity && !item.credential && !item.quota && item.update_supported === true
    && item.update_plan?.resources === null && item.update_plan.method === 'npm-tycho-local');
}

export function matchesRepairReport(ledger: RepairScopeLedger, job: ExecutorUpdateJobView,
  report: NodeExecutorReport | null, repair: boolean) {
  const item = report?.executors.find(entry => entry.executor === job.executor);
  return freshRepairReport(ledger, report?.at) && item?.version === job.before_version
    && item?.update_plan?.key === job.plan?.key && planMatchesAction(item, repair, false);
}
