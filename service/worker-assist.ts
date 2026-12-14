// Only registrations and an approval fingerprint cross the Host. The address,
// SSH user, public key and credential selection stay on the helper.
import { createHash } from 'node:crypto';
import type { ExecutorUpdateJobView as Job } from '../shared/executor-updates.ts';
import { workerInstallable, workerRepairable } from '../shared/executor-updates.ts';
import type { Ledger } from './ledger.ts';
import type { Nodes } from './nodes.ts';
import { workerTargets } from './worker-install.ts';
import { InputError } from './errors.ts';

type Channel = Pick<Nodes,'connected'|'reportedExecutors'|'send'>;
type Assist = NonNullable<Job['assist']>;
const digest = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const invalid = () => new InputError('请核对项目、原任务、两台机器的登记与授权、SSH 公钥指纹、动作和期限');

export function helperAllowed(ledger: Ledger, nodes: Channel, assist: Assist, targetUid: string, now: number) {
  const {project, machine, uid, helper, target, expires, executor} = assist;
  if (expires <= now || expires > now+600_000 || target === helper || targetUid === uid) return false;
  const explicit = ledger.projectMachines(project).machines.map(entry=>entry.uid);
  const other = ledger.composerMachines(project).find(m=>m.id===machine && m.uid===uid && m.nodeId===helper);
  return explicit.includes(uid) && explicit.includes(targetUid) && !!other && !other.poolId && !other.ephemeral &&
    !other.drainAt && !other.leftAt && !other.destroyedAt && /^(linux|darwin)( |$)/.test(other.platform ?? '') &&
    (!other.scope?.executors || other.scope.executors.includes(executor)) && nodes.connected(machine) &&
    !!nodes.reportedExecutors(machine)?.executors.some(item=>item.installed && !item.unusable && item.version);
}

export function recoveryPreview(ledger: Ledger, nodes: Channel, now: number, raw: Record<string,unknown>, project: string | null) {
  const {executor, machine_ids: ids, recovery: action, task_id: task, helper_id: machine, host_key_sha256: fingerprint, expires_at} = raw;
  if (!project || typeof executor !== 'string' || !Array.isArray(ids) || ids.length !== 1 || typeof ids[0] !== 'string' ||
    raw.outdated_only !== undefined || typeof task !== 'string' || !['codex','gemini'].includes(executor) ||
    (action !== 'check' && action !== 'install' && action !== 'repair')) throw invalid();
  const target = ledger.getMachine(ids[0]);
  const report = target && nodes.reportedExecutors(target.id);
  const status = report?.executors.find(row=>row.executor===executor);
  if (!target || !nodes.connected(target.id) || !report || !status ||
      (action === 'repair' && !workerRepairable(status)) || (action === 'install' && !workerInstallable(status))) throw invalid();
  const row = ledger.getTask(task);
  if (row.project_id !== project) throw invalid();
  const grant = workerTargets(ledger,row).find(item=>item.uid===target.uid && item.executor===executor);
  if (!grant || grant.access === 'none') throw invalid();
  let assist: Assist | undefined;
  if (machine !== undefined) {
    const helper = typeof machine === 'string' && ledger.getMachine(machine);
    if (!helper || typeof expires_at !== 'string' || typeof fingerprint !== 'string' ||
      !/^SHA256:[A-Za-z0-9+/]{43}$/.test(fingerprint) || !Number.isFinite(Date.parse(expires_at))) throw invalid();
    assist = {project,executor,machine:helper.id,uid:helper.uid,helper:helper.nodeId,target:target.nodeId,action,
      expires:Date.parse(expires_at),fingerprint,plan:action==='check' ? digest([grant,report.at]) : status.update_plan!.key};
    if (!helperAllowed(ledger,nodes,assist,target.uid,now)) throw invalid();
  } else if (action==='check' || expires_at !== undefined || fingerprint !== undefined) throw invalid();
  const approval = [target.uid,status.version,status.update_plan?.key ?? null,action,project,task,grant.revision,report.at,grant.access,grant.scope];
  const params = {executor, machine_ids:[target.id], recovery:action, task_id:task, project,
    ...(assist && {helper_id:assist.machine,host_key_sha256:fingerprint,expires_at})};
  return {params, version:digest([approval,target.nodeId,assist]), input:{executor,machineIds:[target.id],approvals:[approval],assist}};
}

export async function confirmAssistance(nodes: Channel, job: Job, valid: () => boolean) {
  const {machine,uid: _uid,...bound} = job.assist!;
  const request = {...bound,attempt:job.attempt_id!};
  const token = digest([request.project,request.helper,request.target,request.action,request.executor,
    request.fingerprint,request.expires,request.attempt,request.plan]);
  for (const step of ['prepare','trigger','consume'] as const) {
    if (!valid()) throw invalid();
    const reply = await nodes.send(step==='trigger' ? machine : job.machine_id,{kind:'worker_assist',step,request},20000,valid);
    if ((reply as {confirmed?:unknown})?.confirmed !== token) throw invalid();
  }
  if (!valid()) throw invalid();
}
