import { existsSync, readdirSync, type Dirent } from 'node:fs';
import { join } from 'node:path';
import type { HostProcesses } from './hostprocess.ts';
import { managedWorktreesBases } from './source.ts';
import { inspectWorkspace, pruneStaleLeases, safeWorkspaceKey } from './thread-worktree.ts';

export interface WorkspaceRecoverySummary {
  reposScanned: number;
  leasesInspected: number;
  leasesPruned: number;
  leasesKept: number;
  unreadableLeases: number;
  dirtyWorkspacesPreserved: number;
  unknownDirsPreserved: number;
}

// Conservative startup/restart recovery for managed thread worktrees: inspects each lease with
// `inspectWorkspace` (verifying PID liveness and start identity) before calling `pruneStaleLeases`.
// Never deletes worktree directories, uncommitted/untracked files, unknown directories, unreadable
// lease files, or active leases.
export async function recoverManagedWorkspaces(options: {
  dataDir: string;
  workdirRoot?: string;
  procs?: HostProcesses;
  log?: (line: string) => void;
  now?: number;
}): Promise<WorkspaceRecoverySummary> {
  const summary: WorkspaceRecoverySummary = {
    reposScanned: 0,
    leasesInspected: 0,
    leasesPruned: 0,
    leasesKept: 0,
    unreadableLeases: 0,
    dirtyWorkspacesPreserved: 0,
    unknownDirsPreserved: 0,
  };
  const log = options.log;
  const now = options.now ?? Date.now();
  for (const base of managedWorktreesBases(options.dataDir, options.workdirRoot)) {
    let entries;
    try {
      entries = readdirSync(base, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name.includes('.incoming.') || entry.isSymbolicLink() || !entry.isDirectory()) continue;
      const repoRoot = join(base, entry.name);
      if (!existsSync(join(repoRoot, '.git'))) continue;
      const worktreesRoot = join(repoRoot, '.git', 'tycho-worktrees');
      if (!existsSync(worktreesRoot)) continue;
      summary.reposScanned += 1;

      const inspectedKeys = new Set<string>();
      const staleKeys = new Set<string>();
      let unreadableHere = 0;
      let activeHere = 0;

      const leasesDir = join(worktreesRoot, '.leases');
      let leaseFiles: string[] = [];
      try {
        leaseFiles = readdirSync(leasesDir).filter((name) => name.endsWith('.json'));
      } catch {
        leaseFiles = [];
      }
      for (const fileName of leaseFiles) {
        const rawKey = fileName.slice(0, -'.json'.length);
        let key: string;
        try {
          key = safeWorkspaceKey(rawKey);
        } catch {
          unreadableHere += 1;
          log?.(`重启核查：跳过非法工作区租约文件名 ${fileName}（原样保留）`);
          continue;
        }
        inspectedKeys.add(key);
        summary.leasesInspected += 1;
        let inspected;
        try {
          inspected = await inspectWorkspace({ repoRoot, key });
        } catch (error) {
          unreadableHere += 1;
          log?.(`重启核查：无法检查工作区 ${key}（原样保留）：${(error as Error).message}`);
          continue;
        }
        if (inspected.exists && !inspected.worktreeOfRepo) {
          summary.unknownDirsPreserved += 1;
          log?.(`重启核查：受管路径 ${inspected.dir} 不是本仓库 worktree，保留不删`);
        } else if (inspected.dirty) {
          summary.dirtyWorkspacesPreserved += 1;
          log?.(`重启核查：工作区 ${inspected.dir} 含未提交或未跟踪改动，保留目录不删`);
        }
        if (inspected.lease === null) {
          unreadableHere += 1;
          continue;
        }
        let confirmedStale = inspected.lease.stale || inspected.lease.expiresAt <= now;
        if (confirmedStale && inspected.lease.expiresAt > now && options.procs !== undefined && options.procs.alive(inspected.lease.pid)) {
          const started = await options.procs.startOf(inspected.lease.pid);
          if (started === undefined) {
            confirmedStale = false;
          }
        }
        if (confirmedStale) staleKeys.add(key);
        else activeHere += 1;
      }

      let rootEntries: Dirent[];
      try {
        rootEntries = readdirSync(worktreesRoot, { withFileTypes: true });
      } catch {
        rootEntries = [];
      }
      for (const item of rootEntries) {
        if (item.name === '.meta' || item.name === '.leases') continue;
        if (inspectedKeys.has(item.name)) continue;
        if (item.isSymbolicLink() || !item.isDirectory()) {
          summary.unknownDirsPreserved += 1;
          continue;
        }
        let key: string;
        try {
          key = safeWorkspaceKey(item.name);
        } catch {
          summary.unknownDirsPreserved += 1;
          continue;
        }
        try {
          const inspected = await inspectWorkspace({ repoRoot, key });
          if (inspected.exists && !inspected.worktreeOfRepo) {
            summary.unknownDirsPreserved += 1;
          } else if (inspected.dirty) {
            summary.dirtyWorkspacesPreserved += 1;
          }
        } catch {
          summary.unknownDirsPreserved += 1;
        }
      }

      if (staleKeys.size > 0) {
        try {
          const result = await pruneStaleLeases(repoRoot, options.now === undefined ? {} : { now: options.now });
          summary.leasesPruned += result.pruned.length;
          summary.leasesKept += result.kept;
          summary.unreadableLeases += result.unreadable.length;
          if (result.pruned.length > 0 || result.unreadable.length > 0) {
            log?.(`重启核查：受管仓库 ${repoRoot} 清理失效租约 ${result.pruned.length} 份，保留 ${result.kept} 份（不可读 ${result.unreadable.length} 份）`);
          }
        } catch (error) {
          summary.leasesKept += activeHere + unreadableHere;
          summary.unreadableLeases += unreadableHere;
          log?.(`重启核查：清理受管仓库 ${repoRoot} 失效租约失败（原样保留）：${(error as Error).message}`);
        }
      } else {
        summary.leasesKept += activeHere + unreadableHere;
        summary.unreadableLeases += unreadableHere;
      }
    }
  }
  return summary;
}
