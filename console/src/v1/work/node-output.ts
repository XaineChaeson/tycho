// Only the admission decision identifies this wait. A separate, possibly older
// machine report may explain it, but never proves a disk failure or a launch.
import type { Machine, Task } from '@/lib/types';
import type { WorkCopyFn, WorkCopyKey } from './thread-lifecycle';
import { machineName, nodeWaitTargets } from './task-wait';

export function outputReading(machine: Machine): WorkCopyKey {
  const node = machine.node;
  const c = node.output?.capacity;
  if (node.connected !== true || node.bounded_output !== 1 || !c) return 'output.unknown';
  if (c.issue === '节点输出容量清点待完成，暂停新预留') return 'output.pending'; // i18n-ignore
  if (c.issue !== undefined) {
    return typeof c.issue === 'string' && /^(输出存储无法核实（|旧原始输出|旧输出本机过程目录异常|legacy输出占用尚未核实)/.test(c.issue) // i18n-ignore
      ? 'output.issue' : 'output.unknown';
  }
  if (![c.limit_bytes, c.used_bytes, c.reserved_bytes, c.external_bytes, c.free_bytes, c.available_runs]
    .every(n => Number.isSafeInteger(n) && n >= 0)) return 'output.unknown';
  return c.available_runs === 0 ? 'output.zero' : 'output.ready';
}

export function outputLimit(task: Task, copy: WorkCopyFn, hasRuns = false) {
  if (task.output_target === 'origin') return copy('output.local');
  if (task.output_target === 'folder' || task.source?.pinned?.kind === 'folder') return copy('version.folder');
  if (task.resumable || task.latest_run?.session_ref) return copy('version.session');
  if (task.source && (hasRuns || task.latest_run || task.run_spans?.length)) return copy('output.tree');
  if (task.login_id) return copy('version.loginPin');
  const ids = nodeWaitTargets(task);
  const coherent = task.output_target === 'fixed'
    ? task.machine_id && ids.length === 1 && ids[0] === task.machine_id && machineName(task.machine_id)
    : task.output_target === 'auto' && task.machine_id === null;
  if (!coherent || task.output_restricted !== false || task.source === undefined ||
    (task.source && (task.source.pinned?.kind !== 'repo' || task.source_state !== 'current'))) return copy('output.restricted');
  return null;
}
