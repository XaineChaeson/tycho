// Poll-only attribution. Task and run identifiers never leave the Host in a space preview.
export const storageKinds = ['cache', 'checkout', 'worktree', 'artifact', 'snapshot', 'legacy_output', 'shared'] as const;
export type StorageKind = typeof storageKinds[number];
export const MAX_STORAGE_ROWS = 96;
export const MAX_STORAGE_ENTRIES = 1024;
export interface TaskUsage {
  task: string;
  run: string;
  idle: boolean;
  volume: number;
  kind: StorageKind;
  bytes: number;
  allocated: number | null;
}
export interface StorageSurvey {
  at: number;
  partial: boolean;
  visited: number;
  rows: TaskUsage[];
}

export const storageId = (id: unknown): id is string => typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id);

// Drop a bad optional report without changing the outcome of the capacity poll.
export function parseStorageSurvey(value?: StorageSurvey): StorageSurvey | undefined {
  const valid = (n: number) => Number.isSafeInteger(n) && n >= 0;
  if (!value || !valid(value.at) || typeof value.partial !== 'boolean' || !valid(value.visited)
    || value.visited > MAX_STORAGE_ENTRIES || !Array.isArray(value.rows) || value.rows.length > MAX_STORAGE_ROWS) return;
  const seen = new Set<string>();
  const owners = new Map<string, string>();
  const rows: TaskUsage[] = [];
  for (const row of value.rows) {
    if (!row || !storageId(row.task) || !storageId(row.run) || typeof row.idle !== 'boolean' || !storageKinds.includes(row.kind)
      || !valid(row.volume) || !row.volume || row.volume > 16 || !valid(row.bytes)
      || (row.allocated !== null && !valid(row.allocated))) return;
    const { task, run, idle, volume, kind, bytes, allocated } = row;
    const identity = run + '/' + idle;
    if (owners.has(task) && owners.get(task) !== identity) return;
    owners.set(task, identity);
    const key = [task, volume, kind].join('/');
    if (seen.has(key)) return;
    seen.add(key);
    rows.push({ task, run, idle, volume, kind, bytes, allocated });
  }
  return { at: value.at, partial: value.partial, visited: value.visited, rows };
}
