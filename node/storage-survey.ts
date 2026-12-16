// Independent of admission and cleanup. Only local, managed roots may supply file metadata.
import type { BigIntStats } from 'node:fs';
import { lstat, open, opendir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { NodeRunSummary } from '../shared/node-protocol.ts';
import { MAX_STORAGE_ENTRIES, MAX_STORAGE_ROWS, storageId, type StorageKind, type StorageSurvey, type TaskUsage } from '../shared/storage-survey.ts';
import { isDesktopMetadata } from './desktop-metadata.ts';
import { parseTaskWorkspaceRecord, WORKDIR_ROOT_ENV } from './source.ts';
import { threadWorkspaceKey } from './workspace-continuation.ts';

type Runs = readonly NodeRunSummary[];
type Owner = Pick<TaskUsage, 'task' | 'run'>;
interface Directory extends Owner { path: string; relative: string; kind?: StorageKind; depth: number }
const stat = (path: string) => lstat(path, { bigint: true });
const unchanged = (a: BigIntStats, b: BigIntStats) =>
  a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs;

function classify(path: string): StorageKind | undefined {
  if (/^codex-home\/(cache|models_cache\.json|plugins\/cache)$/.test(path)) return 'cache';
  if (/^(repo|runs\/[^/]+\/repo|[0-9A-Z]{26}(?:-[\da-f]+)?)$/.test(path)) return 'checkout';
  if (/^runs\/[^/]+\/artifacts$/.test(path)) return 'artifact';
  if (/^runs\/[^/]+\/snapshot$/.test(path)) return 'snapshot';
  if (/^runs\/[^/]+\/(stdout\.ndjson|stderr\.log)$/.test(path)) return 'legacy_output';
}

export async function collectStorage(data: string, runs: Runs, workdirRoot?: string): Promise<StorageSurvey> {
  const sample: StorageSurvey = { at: Date.now(), visited: 0, partial: false, rows: [] };
  const queue: Directory[] = [];
  const volumes = new Map<bigint, number>();
  const files = new Map<string, Owner & { kind: StorageKind; st: BigIntStats }>();
  const checks = new Map<string, BigIntStats>();
  const tasks = new Map<string, string>();
  const busy = new Set<string>();
  const root = join(data, 'tasks');
  const repoBase = join(workdirRoot?.trim() || process.env[WORKDIR_ROOT_ENV]?.trim() || data, 'repo-worktrees');
  const checkDir = async (path: string) => {
    const info = await stat(path);
    if (!info.isDirectory()) throw new Error();
    checks.set(path, info);
  };
  // The record supplies only a validated key and repository hash. Never follow a recorded path.
  async function checkout(path: string, st: BigIntStats, owner: Owner) {
    if (st.size > 8192n || !st.isFile() || st.nlink !== 1n) throw new Error();
    const file = await open(path, 'r');
    try {
      if (!unchanged(st, await file.stat({ bigint: true }))) throw new Error();
      const buffer = Buffer.alloc(Number(st.size));
      if ((await file.read(buffer)).bytesRead !== buffer.length) throw new Error();
      const record = parseTaskWorkspaceRecord(buffer.toString(), owner.task);
      const hash = basename(record.repo_root);
      const repo = join(repoBase, hash);
      const trees = join(repo, '.git', 'tycho-worktrees');
      const dir = join(trees, record.key);
      if (!/^[0-9a-f]{24}$/.test(hash) || record.repo_root !== repo || record.worktrees_root !== trees
        || record.dir !== dir || basename(path) !== record.key + '.json'
        || record.key !== threadWorkspaceKey(owner.task, record.binding_key, record.generation)) throw new Error();
      for (const parent of [repoBase, repo, join(repo, '.git'), trees]) await checkDir(parent);
      queue.push({ ...owner, path: dir, depth: 0, relative: '', kind: 'worktree' });
    } finally { await file.close(); }
  }
  try {
    for (const { task_id, run_id, alive } of runs) {
      if (!storageId(task_id) || !storageId(run_id)) { sample.partial = true; continue; }
      if (!tasks.has(task_id) && tasks.size >= 32) { sample.partial = true; break; }
      if (alive !== false) busy.add(task_id);
      if ((tasks.get(task_id) ?? '') < run_id) tasks.set(task_id, run_id);
    }
    if (tasks.size) {
      await checkDir(data);
      await checkDir(root);
    }
    for (const [task, run] of tasks) queue.push({ task, run, path: join(root, task), relative: '', depth: 0 });
    walk: for (const dir of queue) {
      if (dir.depth >= 10) { sample.partial = true; continue; }
      try {
        await checkDir(dir.path);
        for await (const entry of await opendir(dir.path)) {
          if (sample.visited === MAX_STORAGE_ENTRIES) { sample.partial = true; break walk; }
          sample.visited++;
          if (isDesktopMetadata(entry)) continue;
          const relative = dir.relative ? dir.relative + '/' + entry.name : entry.name;
          const kind = dir.kind ?? classify(relative);
          const record = !dir.kind && /^\.workspaces\/[^/]+\.json$/.test(relative);
          if (!kind && !record && !/^(codex-home(?:\/plugins)?|runs(?:\/[\w-]+)?|\.workspaces)$/.test(relative)) continue;
          const path = join(dir.path, entry.name);
          const st = await stat(path);
          checks.set(path, st);
          const owner = { task: dir.task, run: dir.run };
          if (record) {
            await checkout(path, st, owner);
          } else if (st.isDirectory()) {
            queue.push({ ...owner, path, relative, depth: dir.depth + 1, kind });
          } else if (kind && st.isFile() && st.dev && st.ino) {
            const key = st.dev + '/' + st.ino;
            const prior = files.get(key);
            if (prior) {
              if (prior.task !== dir.task || !unchanged(prior.st, st)) sample.partial = true;
              prior.kind = 'shared';
            } else files.set(key, { ...owner, kind: st.nlink === 1n ? kind : 'shared', st });
          } else sample.partial = true;
        }
      } catch { sample.partial = true; }
    }
    for (const [path, before] of checks) {
      if (!unchanged(before, await stat(path))) { sample.partial = true; break; }
    }
  } catch { sample.partial = true; }
  const groups = new Map<string, TaskUsage>();
  for (const { task, run, kind, st } of files.values()) {
    if (!volumes.has(st.dev)) volumes.set(st.dev, volumes.size + 1);
    const volume = volumes.get(st.dev)!;
    const key = [task, volume, kind].join('/');
    if (volume > 16 || (!groups.has(key) && groups.size >= MAX_STORAGE_ROWS)) { sample.partial = true; break; }
    const row: TaskUsage = groups.get(key) ?? { task, run, volume, kind, idle: !busy.has(task), bytes: 0, allocated: 0 };
    if (!Number.isSafeInteger(row.bytes + Number(st.size))) { sample.partial = true; break; }
    row.bytes += Number(st.size);
    if (row.allocated !== null) {
      const value = row.allocated + Number(st.blocks * 512n);
      row.allocated = process.platform === 'win32' || st.blocks < 0n || !Number.isSafeInteger(value) ? null : value;
    }
    groups.set(key, row);
  }
  sample.rows = [...groups.values()];
  return sample;
}

// Piggyback the last complete pass on the normal poll. Even a hung filesystem cannot hold a poll.
export function plannedStorage(read: (runs: Runs) => Promise<StorageSurvey>) {
  let last: StorageSurvey | undefined;
  let next = 0;
  let busy = false;
  return (runs: Runs, now = Date.now()) => {
    if (!busy && now >= next) {
      busy = true;
      next = now + 60_000;
      void read(runs).then(value => { last = value; }, () => { last = undefined; }).finally(() => { busy = false; });
    }
    return last;
  };
}
