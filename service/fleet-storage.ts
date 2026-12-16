// Only the current project and registration can turn a task observation into a preview.
import { inRange } from '../runner/snapshot.ts';
import { SURVEY_MAX_AGE_MS } from '../shared/storage-space.ts';
import type { NodeOutputReport } from '../shared/node-protocol.ts';
import type { TaskUsage } from '../shared/storage-survey.ts';
import type { Ledger, MachineRecord } from './ledger.ts';
import { poolAllowedForProject } from './node-pools.ts';
import { threadLifecycleOf } from './run-state.ts';
import { inForce } from './settings.ts';
import { backupSpace } from './backup-space.ts';
import { outputInventory } from './node-output.ts';
import type { HttpOptions } from './http.ts';

type Scope = { projectId: string; leadId?: string | null };
type Ports = {
  connected(id: string): boolean;
  reportedOutput?(id: string): NodeOutputReport | null;
};

export async function storagePreview({ ledger, machines, nodes, releases, settings }:
  Pick<HttpOptions, 'ledger' | 'machines' | 'nodes' | 'releases' | 'settings'>, projectId: string | null) {
  if (projectId !== null) ledger.getProject(projectId);
  const host = await backupSpace(releases.dataDir, settings.get('backup.dir'), releases.intent()?.handoff?.backup?.file);
  if (projectId === null) return host;
  // Permissions can change while reading the backup directory.
  ledger.getProject(projectId);
  return { host, machines: projectStorage(ledger, machines.list(), nodes, { projectId }, Date.now()) };
}

export function projectMachines(ledger: Ledger, inventory: readonly MachineRecord[], projectId: string) {
  const range = ledger.projectMachines(projectId);
  const names = range.machines.map(({ name }) => name);
  return inventory.filter(machine => {
    if (machine.leftAt !== undefined) return false;
    if (machine.poolId !== undefined) {
      const pool = ledger.nodePools?.getPool(machine.poolId);
      return pool !== undefined && poolAllowedForProject(pool, projectId);
    }
    return machine.scope === undefined ? !(names.length === 0 && range.gone > 0) && inRange(names, machine.id)
      : machine.scope.project_id === projectId;
  });
}

type Owner = ReturnType<Ledger['storageOwners']>[number];
type Row = Omit<TaskUsage, 'task' | 'run' | 'idle'> & {
  disposition: 'retain' | 'candidate' | 'unknown';
  reason: 'in_progress' | 'delivery_unconfirmed' | 'shared' | 'recovery' | 'checkout_unverified'
    | 'partial' | 'retention' | 'due_cache' | 'output_pending' | 'dependency_unknown';
};

function decision(row: TaskUsage, owner: Owner, partial: boolean, pending: boolean | undefined,
  due: () => boolean): Pick<Row, 'disposition' | 'reason'> {
  if (!row.idle || owner.active || !['done','abandoned'].includes(owner.state)) return { disposition: 'retain', reason: 'in_progress' };
  if (row.kind === 'artifact' || row.kind === 'legacy_output') return { disposition: 'retain', reason: 'delivery_unconfirmed' };
  if (row.kind === 'snapshot') return { disposition: 'retain', reason: 'recovery' };
  if (row.kind === 'shared') return { disposition: 'unknown', reason: 'shared' };
  if (row.kind !== 'cache') return { disposition: 'unknown', reason: 'checkout_unverified' };
  if (partial || row.allocated === null) return { disposition: 'unknown', reason: 'partial' };
  if (pending) return { disposition: 'retain', reason: 'output_pending' };
  if (pending === undefined || !owner.standalone || owner.dropped || !owner.closed_at || owner.state !== 'done')
    return { disposition: 'unknown', reason: 'dependency_unknown' };
  return due() ? { disposition: 'candidate', reason: 'due_cache' } : { disposition: 'retain', reason: 'retention' };
}

function sum(rows: Row[], key: 'bytes' | 'allocated') {
  let total = 0;
  for (const row of rows) {
    const value = row[key];
    if (value === null || !Number.isSafeInteger(total += value)) return null;
  }
  return total;
}

function observation(ledger: Ledger, machine: MachineRecord, nodes: Ports | undefined, scope: Scope, now: number) {
  const id = machine.id;
  const online = nodes?.connected(id);
  const report = online ? nodes?.reportedOutput?.(id) : null;
  const survey = report?.storage;
  const at = survey?.at ?? null;
  const unknown = { id, at, rows: [] as Row[], allocated: null, bytes: null, candidate_allocated: null, reclaimable: null };
  if (!online) return { ...unknown, status: 'offline' };
  if (!survey || !machine.nodeId || !report) return { ...unknown, status: 'unavailable' };
  const stale = (time: number) => time > now || now - time > SURVEY_MAX_AGE_MS;
  if (stale(survey.at)) return { ...unknown, status: 'stale' };
  const ids = [...new Set(survey.rows.map(r => r.run))];
  const tasks = ledger.storageOwners(ids, scope.projectId, scope.leadId ?? null, id, machine.nodeId);
  const bindings = ledger.runSourceBindings(tasks.map(t => t.id));
  const owners = new Map(tasks.filter(t => bindings.get(t.id)?.machine_uid === machine.uid).map(t => [t.id, t]));
  const capacity = report.capacity;
  const inventory = outputInventory(capacity);
  const occupied = inventory?.pending || capacity.external_bytes || capacity.other_node_reserved_bytes || report.references.items.length
    || report.legacy.items.length || survey.rows.some(r => r.kind === 'legacy_output');
  const verified = inventory?.node_id === machine.nodeId && report.references.next === undefined
    && capacity.space && !stale(capacity.space.at) && !capacity.space.volumes.some(v => v.fault);
  const pending = occupied ? true : verified ? false : undefined;
  const settings = ledger.getTunables();
  const cutoff = now - inForce(settings, 'retention.endedDays') * 86_400_000;
  const warm = inForce(settings, 'thread.warmTtlHours') * 3_600_000;
  const rows: Row[] = [];
  for (const row of survey.rows) {
    const owner = owners.get(row.run);
    if (!owner || owner.task !== row.task) continue;
    // Only a standalone, accepted work can qualify without reading the whole task tree.
    const due = () => Date.parse(owner.closed_at!) <= cutoff
      && threadLifecycleOf(owner, ledger.isTaskResumable(owner.task), now, warm) === 'archived';
    const { kind, volume, bytes, allocated } = row;
    rows.push({ kind, volume, bytes, allocated, ...decision(row, owner, survey.partial, pending, due) });
  }
  const candidates = rows.filter(r => r.disposition === 'candidate');
  const complete = !survey.partial && rows.length > 0;
  return { id, at, status: survey.partial ? 'partial' : rows.length ? 'current' : 'unattributed', rows,
    allocated: complete ? sum(rows, 'allocated') : null, bytes: complete ? sum(rows, 'bytes') : null,
    candidate_allocated: candidates.length ? sum(candidates, 'allocated') : null, reclaimable: null };
}

export function projectStorage(ledger: Ledger, inventory: readonly MachineRecord[], nodes: Ports | undefined, scope: Scope, now: number) {
  return projectMachines(ledger, inventory, scope.projectId).map(machine => {
    try { return observation(ledger, machine, nodes, scope, now); }
    catch {
      return { id: machine.id, at: null, status: 'unavailable', rows: [] as Row[], bytes: null, allocated: null,
        candidate_allocated: null, reclaimable: null };
    }
  });
}
