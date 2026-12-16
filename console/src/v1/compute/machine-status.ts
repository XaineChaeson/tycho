import { computeFleetMachineCounts, retiredMachine } from '@shared/logical-accounts.ts';
import type { AccountsAndMachines, Machine } from '@/lib/types';
import { humanizeDisplayPath, isBareUlid } from '../primitives';

export function machineLabel(machine: Machine): string {
  return humanizeDisplayPath(machine.note || (isBareUlid(machine.id) ? machine.host || machine.id : machine.id));
}

export function truncateExternalId(raw: string): string {
  const clean = raw.trim();
  if (clean.length <= 24) return clean;
  return `${clean.slice(0, 12)}…${clean.slice(-8)}`;
}

// Destroyed pool instances carry `ends.destroyed_at` and belong in the collapsed history disclosure,
// never in live online/total denominators or primary pool node lists.
export function isDestroyedMachine(machine: Pick<Machine, 'node'>): boolean {
  return Boolean(machine.node?.ends?.destroyed_at);
}

// Retired nodes whose external cloud/container instance was intentionally retained.
export function isRetainedMachine(machine: Pick<Machine, 'node'>): boolean {
  return Boolean(machine.node?.ends?.retained_at);
}

// Re-registered or replaced pool instances superseded by a newer machine record (Wave 1).
export function isSupersededMachine(machine: Pick<Machine, 'node'>): boolean {
  return Boolean(machine.node?.ends?.superseded_at);
}

// Historical pool instances (destroyed, retained, or superseded) are folded out of the active
// scan list so operators only see live, offline, or actively retiring pool nodes at top level.
export function isHistoricalPoolMachine(machine: Pick<Machine, 'node'>): boolean {
  return isDestroyedMachine(machine) || isRetainedMachine(machine) || isSupersededMachine(machine);
}

// Live machines exclude destroyed tombstones, retained retired nodes, and superseded records so
// summary denominators (`在线 M/N`) reflect actual permanent + active pool capacity.
export function isLiveMachine(machine: Pick<Machine, 'node' | 'lifecycle'>): boolean {
  return !retiredMachine(machine);
}

export function liveMachineCounts(machines: readonly Machine[] | undefined): { online: number; total: number } | null {
  if (!machines) return null;
  const counts = computeFleetMachineCounts(machines);
  return { online: counts.total_online, total: counts.total_active };
}

export function blockingReasonsForMachine(machine: Machine) {
  const unknownSources = machine.node.output?.unknown_sources ?? 0;
  const reserved = (machine.node.output?.capacity?.reserved_bytes ?? 0) > 0;
  const active = Math.max(machine.active_runs ?? 0, machine.node.connected ? machine.node.reported_runs ?? 0 : 0);
  const unfinishedTasks = machine.unfinished_tasks ?? [];
  const blocked = active > 0 || reserved || unknownSources > 0 || (machine.node.reported_unknown ?? 0) > 0 || unfinishedTasks.length > 0;
  return { blocked, active, reserved, unknownSources, unfinishedTasks };
}

export function fleetBreakdown(page?: AccountsAndMachines) {
  const c = page?.fleet_counts?.ephemeral_online !== undefined ? page.fleet_counts : computeFleetMachineCounts(page?.machines ?? []);
  return {
    permanent: { online: c.permanent_online, total: c.permanent },
    pool: { online: c.pool_members_online, total: c.pool_members },
    temporary: { online: c.ephemeral_online!, total: c.ephemeral_active },
    retired: c.retired,
  };
}

export function focusMachine(uid: string, destination: 'versions' | 'registration') {
  const row = document.getElementById(destination + '-' + uid);
  row?.focus({ preventScroll: true });
  row?.scrollIntoView?.({ block: 'center', inline: 'nearest' });
}
