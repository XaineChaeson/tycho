// Diagnostic facts only. No device numbers, private paths or node-supplied error text in the view.

export const SURVEY_MAX_AGE_MS = 120_000;
export type NodeRole = 'data' | 'output' | 'tasks';
export type HostRole = 'ledger' | 'daily' | 'upgrade';
export type VolumeFault = 'permission' | 'readonly' | 'unknown' | 'missing' | 'full' | 'quota';
export interface Volume<R extends string> {
  roles: R[];
  available: number | null;
  reserved: number | null;
  inodes: number | null;
  fault?: VolumeFault;
}
export interface NodeSpace {
  at: number;
  per_run: number;
  volumes: Volume<NodeRole>[];
}
export type SpaceProblem = VolumeFault | 'inode' | 'low' | 'budget' | 'last' | 'lock' | 'inventory'
  | 'stale' | 'offline' | 'pending' | 'legacy' | 'committed' | 'json';

// Older hosts pass the inventory message. Never display its directory, source or free text.
export function corruptOutputFile(issue?: string) {
  return issue?.match(/JSON [^·]{1,12} · output\/(?:[a-f0-9]{10}…\/)?((?:owner|lease|capture|release|released)\.json)）$/u)?.[1];
}

export type BackupKind = 'daily' | 'upgrade' | 'migration' | 'rollback';
export interface BackupSpace {
  at: number;
  volumes: Volume<HostRole>[];
  counts: Record<BackupKind, number>;
  allocated: number | null;
  shared: number;
  incomplete: boolean;
  rollback: 'located' | 'unknown';
  reclaimable: null;
}
