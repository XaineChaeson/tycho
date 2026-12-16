// Inspect a bounded set of ledger files only. File names and allocated blocks do not prove disposability.
import { lstat, opendir, open } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { isDay } from './backup.ts';
import { volumesOf } from './volume-space.ts';
import type { BackupKind, BackupSpace, HostRole } from '../shared/storage-space.ts';

async function directory(path: string) {
  if (!(await lstat(path)).isDirectory()) throw new Error();
}

async function dailyBytes(path: string) {
  await directory(path);
  const report = join(path, 'backup.json');
  const st = await lstat(report);
  if (!st.isFile() || st.size > 65536) throw new Error();
  const handle = await open(report, 'r');
  try {
    const buffer = Buffer.alloc(st.size);
    if ((await handle.read(buffer)).bytesRead !== st.size) throw new Error();
    const data = JSON.parse(buffer.toString());
    if (typeof data.at !== 'string' || !Number.isFinite(Date.parse(data.at)) || !Number.isSafeInteger(data.ledger_bytes)) throw new Error();
    return BigInt(data.ledger_bytes);
  } finally { await handle.close(); }
}

interface RecoverySource {
  kinds: BackupKind[];
  volume: number | null;
  bytes: number | null;
  allocated: number | null;
  disposition: 'retain';
  reason: 'rollback' | 'recovery_unverified' | 'shared';
}

export async function backupSpace(data: string, daily: string, handoff?: string) {
  const parent = join(data, 'host-updates');
  const upgrades = join(parent, 'backups');
  const roots: [HostRole, string][] = [['ledger', data]];
  if (daily) roots.push(['daily', daily]);
  const result: BackupSpace = {
    at: Date.now(), volumes: [], counts: { daily: 0, migration: 0, upgrade: 0, rollback: 0 },
    allocated: 0, shared: 0, incomplete: false, rollback: 'unknown', reclaimable: null,
  };
  const seen = new Map<string, RecoverySource>();
  const volumes = new Map<bigint, number>();
  let bytes = 0n;
  async function include(file: string, kind: BackupKind, expected?: bigint) {
    const st = await lstat(file, { bigint: true });
    if (!st.isFile() || !st.size || (expected !== undefined && st.size !== expected)) throw new Error();
    if (kind === 'upgrade' && handoff && resolve(file) === resolve(handoff)) {
      kind = 'rollback';
      result.rollback = 'located';
    }
    result.counts[kind]++;
    if (!st.ino || !st.dev) { result.incomplete = true; return; }
    if (st.blocks <= 0n || process.platform === 'win32') result.allocated = null;
    const key = st.dev + '/' + st.ino;
    const prior = seen.get(key);
    if (prior) {
      if (!prior.kinds.includes(kind)) prior.kinds.push(kind);
      prior.reason = 'shared';
      return;
    }
    if (!volumes.has(st.dev)) volumes.set(st.dev, volumes.size + 1);
    seen.set(key, {
      kinds: [kind], volume: volumes.get(st.dev)!, disposition: 'retain',
      bytes: Number.isSafeInteger(Number(st.size)) ? Number(st.size) : null,
      allocated: process.platform !== 'win32' && st.blocks > 0n && Number.isSafeInteger(Number(st.blocks * 512n)) ? Number(st.blocks * 512n) : null,
      reason: st.nlink > 1n ? 'shared' : kind === 'rollback' ? 'rollback' : 'recovery_unverified',
    });
    if (st.nlink > 1n) result.shared++;
    bytes += st.blocks * 512n;
  }

  async function scan(root: string, visit: (name: string) => Promise<void>, optional = false) {
    try {
      await directory(root);
      let remaining = 512;
      for await (const entry of await opendir(root)) {
        if (!remaining--) { result.incomplete = true; break; }
        try { await visit(entry.name); } catch { result.incomplete = true; }
      }
      return true;
    } catch (error) {
      if (!optional || (error as NodeJS.ErrnoException).code !== 'ENOENT') result.incomplete = true;
      return false;
    }
  }
  await scan(data, async name => {
    if (/^ledger\.before-v\d+\.db$/.test(name)) await include(join(data, name), 'migration');
  });
  if (daily) await scan(daily, async name => {
    if (!isDay(name)) return;
    const path = join(daily, name);
    await include(join(path, 'ledger.db'), 'daily', await dailyBytes(path));
  });
  try {
    await directory(parent);
    if (await scan(upgrades, async name => {
      if (/^ledger-pre-upgrade-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z-v[\w.-]+\.db$/.test(name)) {
        await include(join(upgrades, name), 'upgrade');
      }
    }, true)) roots.push(['upgrade', upgrades]);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') result.incomplete = true;
  }
  if (handoff && result.rollback !== 'located') result.incomplete = true;
  result.volumes = await volumesOf(roots);
  result.allocated = result.incomplete || result.allocated === null || bytes > BigInt(Number.MAX_SAFE_INTEGER) ? null : Number(bytes);
  return { ...result, sources: [...seen.values()] };
}
