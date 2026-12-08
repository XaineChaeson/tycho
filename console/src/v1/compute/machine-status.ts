import type { Machine, UnfinishedTaskRef } from '@/lib/types';

export function truncateExternalId(raw: string): string {
  const clean = raw.trim();
  if (clean.length <= 24) return clean;
  return `${clean.slice(0, 12)}…${clean.slice(-8)}`;
}

export function blockingReasonsForMachine(machine: Machine): {
  boundedBlocked: boolean;
  unknownSources: number;
  unverifiedRuns: number;
  unfinishedTasks: readonly UnfinishedTaskRef[];
} {
  const unknownSources = machine.node.output?.unknown_sources ?? 0;
  const reservedBytes = machine.node.output?.capacity?.reserved_bytes ?? 0;
  const unverifiedRuns = machine.node.reported_unknown ?? 0;
  const unfinishedTasks = machine.unfinished_tasks ?? [];
  const boundedBlocked = unknownSources > 0 || reservedBytes > 0;
  return { boundedBlocked, unknownSources, unverifiedRuns, unfinishedTasks };
}
