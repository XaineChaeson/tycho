// Diagnostic facts only. No device numbers, file names or node-supplied error text on the wire.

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
  | 'stale' | 'offline' | 'pending' | 'legacy' | 'committed';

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
