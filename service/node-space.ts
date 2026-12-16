// Reject the optional sample independently of the admission report on protocol 7.
import type { NodeRole, NodeSpace, Volume } from '../shared/storage-space.ts';
import type { Ledger, MachineRecord } from './ledger.ts';
import type { NodeOutputReport } from '../shared/node-protocol.ts';
import { corruptOutputFile, SURVEY_MAX_AGE_MS, type SpaceProblem } from '../shared/storage-space.ts';
import type { OutputCapacity } from '../shared/node-output.ts';

const count = (v: unknown) => Number.isSafeInteger(v) && Number(v) >= 0;
export function parseNodeSpace(value?: NodeSpace): NodeSpace | undefined {
  if (!value || !count(value.at) || !count(value.per_run) || !value.per_run
      || !Array.isArray(value.volumes) || value.volumes.length > 3) return;
  const seen = new Set<NodeRole>();
  const volumes: Volume<NodeRole>[] = [];
  for (const v of value.volumes) {
    if (!v || !Array.isArray(v.roles) || !v.roles.length || v.roles.length > 3
        || ![v.available, v.reserved, v.inodes].every(n => n === null || count(n))
        || (v.fault !== undefined && !['permission', 'readonly', 'unknown', 'missing', 'full', 'quota'].includes(v.fault))) return;
    for (const role of v.roles) {
      if (!['data', 'output', 'tasks'].includes(role) || seen.has(role)) return;
      seen.add(role);
    }
    volumes.push({ roles: [...v.roles], available: v.available, reserved: v.reserved, inodes: v.inodes, ...(v.fault && { fault: v.fault }) });
  }
  if (!seen.has('data') || !seen.has('output')) return;
  return { at: value.at, per_run: value.per_run, volumes };
}

function outputProblem(issue: string): SpaceProblem {
  if (/\b(EACCES|EPERM)\b/.test(issue)) return 'permission';
  if (/\bEROFS\b/.test(issue)) return 'readonly';
  if (/\bENOSPC\b/.test(issue)) return 'full';
  if (/\bEDQUOT\b/.test(issue)) return 'quota';
  if (/writer\.lock|输出启动fence|锁|租约/.test(issue)) return 'lock';
  if (corruptOutputFile(issue)) return 'json';
  if (issue.includes('清点待完成')) return 'pending';
  return 'inventory';
}

export function spaceProblems(connected: boolean, c: OutputCapacity | undefined, now: number): SpaceProblem[] {
  if (!connected) return ['offline'];
  if (!c) return ['pending'];
  const s = c.space;
  if (s && (now < s.at || now - s.at > SURVEY_MAX_AGE_MS)) return ['stale'];
  const reasons = new Set<SpaceProblem>();
  if (c.issue) reasons.add(outputProblem(c.issue));
  else if (!c.available_runs) reasons.add('budget');
  else if (c.available_runs === 1) reasons.add('last');
  if (!s && !c.issue) reasons.add('legacy');
  for (const v of s?.volumes ?? []) {
    if (v.fault) reasons.add(v.fault);
    if (v.inodes === 0) reasons.add('inode');
    if (v.available === null) {
      if (!v.fault) reasons.add('unknown');
    } else if (!v.available) reasons.add('full');
    else if (s && v.roles.includes('output')) {
      if (v.available < s.per_run) reasons.add('low');
      else if (!c.issue && v.available - s.per_run < c.reserved_bytes - c.used_bytes) reasons.add('committed');
    }
  }
  return [...reasons];
}

export function machineOutputView(ledger: Pick<Ledger, 'runOutputCaptureMeta'>, machine: Pick<MachineRecord, 'id' | 'nodeId'>,
    report: NodeOutputReport | null, connected: boolean) {
  if (!report) return null;
  const unknown_sources = report.references.items.filter(ref => {
    try {
      const runId = ref.run_dir.split('/')[3];
      if (!runId) return true;
      const run = ledger.runOutputCaptureMeta(runId);
      return !run || run.source !== ref.source || run.node_id !== machine.nodeId || run.machine_id !== machine.id;
    } catch { return true; }
  }).length;
  const problems = spaceProblems(connected, report.capacity, Date.now());
  const capacity = { ...report.capacity };
  delete capacity.sample;
  delete capacity.inventory;
  if (capacity.issue) capacity.issue = problems[0];
  const invalidFile = problems.includes('json') ? corruptOutputFile(report.capacity.issue) : undefined;
  return { capacity, unknown_sources, problems, ...(invalidFile && { invalidFile }) };
}
