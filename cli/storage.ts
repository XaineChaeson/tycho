// A separate CLI invocation keeps directory I/O out of Host requests and node polls.
import { constants, type BigIntStats } from 'node:fs';
import { access, lstat, opendir, statfs } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { storageBudget, type StorageFile, type StorageSample, type StorageVolume } from '../service/storage-budget.ts';
import { dataDirOf } from '../service/config.ts';
import { layoutOf, prefixOf } from './paths.ts';
import type { Cli } from './system.ts';

const safe = (n: bigint) => n >= 0n && n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : null;
const stat = (path: string) => lstat(path, { bigint: true });
const unchanged = (a: BigIntStats, b: BigIntStats) =>
  a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs;
type Label = Pick<StorageFile, 'kind' | 'point' | 'version'>;

function classify(relative: string): Label | undefined {
  if (/^ledger\.db(?:-wal|-shm)?$/.test(relative)) return { kind: 'ledger' };
  if (/^ledger\.before-v\d+\.db$/.test(relative)) return { kind: 'migration' };
  const upgrade = /^host-updates\/backups\/ledger-pre-upgrade-(\d{4}-\d\d-\d\dT\d\d)-(\d\d)-(\d\d)-(\d{3})Z-v([\w.-]+)\.db$/.exec(relative);
  if (upgrade) return { kind: 'upgrade', point: `${upgrade[1]}:${upgrade[2]}:${upgrade[3]}.${upgrade[4]}Z`, version: upgrade[5] };
  if (/^host-updates\/[^/]+\/tycho-[^/]+\.tar\.gz$/.test(relative)) return { kind: 'release' };
  if (/^host-updates\/backups\/snapshot-objects\//.test(relative)) return { kind: 'objects' };
  if (/^nodes\/[^/]+\/output\//.test(relative)) return { kind: 'output' };
  if (/^tasks\/[^/]+\/codex-home\/cache\//.test(relative)) return { kind: 'cache' };
  if (relative.startsWith('repo-worktrees/')) return { kind: 'worktree' };
  return undefined;
}

function descend(relative: string) {
  return /^(?:host-updates(?:\/[^/]+)?|host-updates\/backups\/snapshot-objects|nodes(?:\/[^/]+(?:\/output)?)?|tasks(?:\/[^/]+(?:\/codex-home(?:\/cache)?)?)?|repo-worktrees)$/.test(relative)
    || ['objects', 'output', 'cache', 'worktree'].includes(classify(relative)?.kind ?? '');
}

export async function localStorage(data: string, versions?: string, daily?: string): Promise<StorageSample> {
  const sample: StorageSample = { at: Date.now(), volumes: [], files: [] };
  const roots = new Map<string, string>();
  const checks = new Map<string, BigIntStats>();
  async function measure(path: string, info: BigIntStats, role?: string) {
    if (!info.dev) throw new Error();
    const device = String(info.dev);
    let disk = sample.volumes.find(v => v.device === device);
    if (!disk) {
      if (sample.volumes.length >= 16) throw new Error();
      disk = { device, roles: [], total: null, reserved: null, available: null };
      sample.volumes.push(disk);
      roots.set(device, path);
    }
    if (role) {
      disk.roles.push(role);
      try { await access(path, constants.R_OK | constants.W_OK | constants.X_OK); }
      catch (error) { disk.fault = fault(error); }
    }
    checks.set(path, info);
    return device;
  }
  function fault(error: unknown): StorageVolume['fault'] {
    switch ((error as NodeJS.ErrnoException).code) {
      case 'EPERM': case 'EACCES': return 'permission';
      case 'EROFS': return 'readonly';
      case 'ENOENT': return 'missing';
      default: return 'unknown';
    }
  }
  const queue = [{ path: data, relative: '', depth: 0, daily: false }];
  if (daily) {
    if (!isAbsolute(daily)) throw new Error();
    queue.push({ path: daily, relative: '', depth: 0, daily: true });
  }
  let left = 1024;
  try {
    if (versions) {
      const info = await stat(versions);
      if (!info.isDirectory()) throw new Error();
      await measure(versions, info, 'versions');
    }
    for (const dir of queue) {
      const before = await stat(dir.path);
      if (!before.isDirectory()) throw new Error();
      if (!dir.relative) await measure(dir.path, before, dir.daily ? 'daily' : 'data');
      if (dir.relative === 'host-updates') await measure(dir.path, before, 'release');
      if (dir.relative === 'host-updates/backups') await measure(dir.path, before, 'upgrade');
      checks.set(dir.path, before);
      if (dir.depth >= 10) { sample.truncated = true; continue; }
      for await (const entry of await opendir(dir.path)) {
        if (--left < 0) { sample.truncated = true; break; }
        const relative = dir.relative ? dir.relative + '/' + entry.name : entry.name;
        const label: Label | undefined = dir.daily
          ? dir.depth === 1 && entry.name === 'ledger.db' ? { kind: 'daily', point: dir.relative } : undefined
          : classify(relative);
        const directory = dir.daily ? /^\d{4}-\d\d-\d\d$/.test(relative) : descend(relative);
        if (!label && !directory) continue;
        const path = join(dir.path, entry.name);
        const info = await stat(path);
        if (info.isSymbolicLink()) {
          sample.incomplete = true;
        } else if (info.isDirectory() && directory) {
          if (/^host-updates\/[^/]+$/.test(relative) && relative !== 'host-updates/backups' && before.dev !== info.dev) {
            sample.incomplete = true;
          }
          queue.push({ path, relative, depth: dir.depth + 1, daily: dir.daily });
        } else if (info.isFile() && label) {
          const device = await measure(path, info);
          sample.files.push({ ...label, device, ino: info.ino ? String(info.ino) : null,
            size: safe(info.size), allocated: process.platform === 'win32' ? null : safe(info.blocks * 512n),
            linked: info.nlink > 1n });
        } else if (label || !info.isFile()) sample.incomplete = true;
      }
      if (left < 0) break;
    }
    for (const [path, before] of checks) {
      if (!unchanged(before, await stat(path))) { sample.incomplete = true; break; }
    }
  } catch (error) {
    sample.incomplete = true;
    if (sample.volumes.length === 0) throw error;
    for (const disk of sample.volumes) disk.fault ??= fault(error);
  }
  for (const disk of sample.volumes) {
    try {
      const path = roots.get(disk.device)!;
      const fs = await statfs(path, { bigint: true });
      if (!unchanged(checks.get(path)!, await stat(path))) disk.fault = 'changed';
      if (fs.bsize > 0n && fs.blocks >= fs.bfree && fs.bfree >= fs.bavail && fs.bavail >= 0n) {
        disk.total = safe(fs.blocks * fs.bsize);
        disk.reserved = safe((fs.bfree - fs.bavail) * fs.bsize);
        disk.available = safe(fs.bavail * fs.bsize);
      }
    } catch (error) { disk.fault = fault(error); }
  }
  return sample;
}

async function readInput() {
  if (process.stdin.isTTY) throw new Error();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    if ((size += chunk.length) > 512 * 1024) throw new Error();
    chunks.push(chunk);
  }
  const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!input || typeof input !== 'object' || Array.isArray(input) || !Object.hasOwn(input, 'plan')) throw new Error();
  return input;
}

export async function storageDoctor(cli: Cli, stdin: boolean, daily?: string) {
  try {
    const input = stdin ? await readInput() : { plan: {} };
    if (Object.keys(input).some(key => key !== 'sample' && key !== 'plan') || (daily && Object.hasOwn(input, 'sample'))) throw new Error();
    const prefix = prefixOf(cli.appRoot);
    const sample = Object.hasOwn(input, 'sample') ? input.sample
      : await localStorage(dataDirOf(cli.system.env, cli.system.home), prefix ? layoutOf(prefix).versions : undefined, daily);
    cli.out(JSON.stringify({ source: Object.hasOwn(input, 'sample') ? 'sample' : 'local',
      ...storageBudget(sample, input.plan, Date.now()) }, null, 2));
    return 0;
  } catch {
    cli.err('无法估算空间。请核对本机目录权限或标准输入的 JSON 格式和大小。');
    return 1;
  }
}
