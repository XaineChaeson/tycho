// Install authority stops at the machine. Login and dispatch permissions stay with the original project.
import { createHash } from 'node:crypto';
import { parseTaskPrefer } from '../shared/tasks.ts';
import type { Ledger, MachineRecord, TaskRow } from './ledger.ts';
import type { ExecutorUpdateJobView } from '../shared/executor-updates.ts';
import { workerMachines } from './worker-model.ts';

type Consent = NonNullable<ExecutorUpdateJobView['worker_install']>;

export function installMachine(machine: MachineRecord, executor: string) {
  return !!machine.nodeId && !!machine.uid && /^win32(?: |$)/i.test(machine.platform ?? '') &&
    !machine.poolId && !machine.ephemeral && !machine.drainAt && !machine.leftAt && !machine.destroyedAt &&
    (!machine.scope?.executors || machine.scope.executors.includes(executor));
}

export function workerTargets(ledger: Ledger, task: TaskRow) {
  const project = task.project_id;
  if (!project || !['queued','held','waiting_person'].includes(task.state) || ledger.getProject(project).archived_at) return [];
  const accepts = workerMachines(ledger, task, ledger.taskSource(task.id), ledger.machineRange(task));
  const route = parseTaskPrefer(task.prefer_json)?.route;
  const selection = ledger.workerSelection(task.id);
  const ids = ledger.loginPool(task, true).ids.filter(id => (!task.login_id || task.login_id === id) &&
    (!route || route.some(entry => entry.account === id)));
  const managed = ids.flatMap(id => ledger.getAccount(id) ?? []);
  return ledger.composerMachines(project).flatMap(machine => ['codex','gemini'].flatMap(executor => {
    if (selection?.executor && selection.executor !== executor) return [];
    if (!installMachine(machine, executor) || !accepts(machine, { executor })) return [];
    const login = ledger.getMachineLogin(machine.id, executor);
    const local = !!login && ids.includes(login.id);
    const grants = managed.filter(account => account.executor === executor);
    if ((task.login_id || route) && !local && !grants.length) return [];
    // Bind the grant set without exposing login identifiers or material to the action.
    const members = [...grants, ...(local ? [login] : [])].map(row => [row.id, row.created_at]).sort();
    const scope = createHash('sha256').update(JSON.stringify([machine.scope, members])).digest('hex');
    return [{ uid: machine.uid, executor, project, task: task.id, revision: task.revision, scope,
      access: grants.length ? 'managed' : local ? 'local' : 'none' }];
  }));
}

export function stillAllowed(ledger: Ledger, machine: MachineRecord, executor: string, consent: Consent) {
  if (!installMachine(machine, executor)) return false;
  if (consent.project === null) return consent.task === null && consent.revision === null && !machine.scope;
  if (!consent.task || !consent.project) return false;
  try {
    return workerTargets(ledger, ledger.getTask(consent.task)).some(target =>
      target.uid === machine.uid && target.executor === executor && target.project === consent.project &&
      target.revision === consent.revision && target.access === consent.access && target.scope === consent.scope);
  } catch { return false; }
}
