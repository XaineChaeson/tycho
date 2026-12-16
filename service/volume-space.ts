// Sample only the named roots as the running service user. No writes, path fallback or tree walks.
import { constants } from 'node:fs';
import { access, lstat, statfs } from 'node:fs/promises';
import type { Volume, VolumeFault } from '../shared/storage-space.ts';

export function volumeFault(error: unknown): VolumeFault {
  switch ((error as NodeJS.ErrnoException | null)?.code) {
    case 'EPERM': case 'EACCES': return 'permission';
    case 'EROFS': return 'readonly';
    case 'ENOENT': return 'missing';
    case 'ENOSPC': return 'full';
    case 'EDQUOT': return 'quota';
    default: return 'unknown';
  }
}

const safe = (n: bigint) => n >= 0n && n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : null;
export function volumeNumbers(fs: Pick<import('node:fs').BigIntStatsFs, 'bsize' | 'bavail' | 'bfree' | 'files' | 'ffree' | 'blocks'>) {
  const valid = fs.bsize > 0n && fs.blocks > 0n && fs.bavail >= 0n && fs.bavail <= fs.bfree && fs.bfree <= fs.blocks;
  return {
    available: valid ? safe(fs.bavail * fs.bsize) : null,
    reserved: valid ? safe((fs.bfree - fs.bavail) * fs.bsize) : null,
    inodes: fs.files > 0n && fs.ffree <= fs.files ? safe(fs.ffree) : null,
  };
}

export async function volumesOf<R extends string>(roots: [R, string][]): Promise<Volume<R>[]> {
  const volumes: Volume<R>[] = [];
  const seen = new Map<bigint, Volume<R>>();
  for (const [role, path] of roots) {
    const row: Volume<R> = { roles: [role], available: null, reserved: null, inodes: null };
    try {
      const st = await lstat(path, { bigint: true });
      if (!st.isDirectory()) throw new Error();
      const prior = st.dev ? seen.get(st.dev) : undefined;
      const fault = await access(path, constants.R_OK | constants.W_OK | constants.X_OK).then(() => undefined, volumeFault);
      if (prior) {
        prior.roles.push(role);
        if (fault) prior.fault = fault;
        continue;
      }
      if (fault) row.fault = fault;
      Object.assign(row, volumeNumbers(await statfs(path, { bigint: true })));
      if (st.dev) seen.set(st.dev, row);
    } catch (error) {
      row.fault ??= volumeFault(error);
    }
    volumes.push(row);
  }
  return volumes;
}
