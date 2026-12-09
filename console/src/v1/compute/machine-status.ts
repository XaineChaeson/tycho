import { humanizeDisplayPath, isBareUlid } from '../primitives';
import type { Machine } from '@/lib/types';

export function machineLabel(machine: Machine): string {
  return humanizeDisplayPath(machine.note || (isBareUlid(machine.id) ? machine.host || machine.id : machine.id));
}

export function truncateExternalId(raw: string): string {
  const clean = raw.trim();
  if (clean.length <= 24) return clean;
  return `${clean.slice(0, 12)}…${clean.slice(-8)}`;
}

export function blockingReasonsForMachine(machine: Machine) {
  const unknownSources = machine.node.output?.unknown_sources ?? 0;
  const reserved = (machine.node.output?.capacity?.reserved_bytes ?? 0) > 0;
  const active = Math.max(machine.active_runs ?? 0, machine.node.connected ? machine.node.reported_runs ?? 0 : 0);
  const unfinishedTasks = machine.unfinished_tasks ?? [];
  const blocked = active > 0 || reserved || unknownSources > 0 || (machine.node.reported_unknown ?? 0) > 0 || unfinishedTasks.length > 0;
  return { blocked, active, reserved, unknownSources, unfinishedTasks };
}
