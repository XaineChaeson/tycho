import { renameSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const DEFAULT_DELAYS_MS = [50, 100, 200, 400, 800, 1200, 1600, 2000] as const;

function isTransientRenameError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && TRANSIENT_RENAME_CODES.has(code);
}

export interface RenameRetryOptions {
  delaysMs?: readonly number[];
  renameFn?: (from: string, to: string) => void;
}

// Windows NTFS antivirus / Defender / Search Indexer briefly holds read handles on freshly
// written files inside a staging directory (especially HTML/PNG/archives), causing atomic
// directory renames to throw transient EPERM/EBUSY/EACCES. Retry with bounded backoff.
export async function renameWithRetry(from: string, to: string, opts: RenameRetryOptions = {}): Promise<void> {
  const delays = opts.delaysMs ?? DEFAULT_DELAYS_MS;
  const doRename = opts.renameFn ?? renameSync;
  for (let attempt = 0; ; attempt += 1) {
    try {
      doRename(from, to);
      return;
    } catch (err) {
      if (!isTransientRenameError(err) || attempt >= delays.length) throw err;
      await sleep(delays[attempt]!);
    }
  }
}

const SYNC_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

export function renameSyncWithRetry(from: string, to: string, opts: RenameRetryOptions = {}): void {
  const delays = opts.delaysMs ?? [50, 100, 200, 400, 800];
  const doRename = opts.renameFn ?? renameSync;
  for (let attempt = 0; ; attempt += 1) {
    try {
      doRename(from, to);
      return;
    } catch (err) {
      if (!isTransientRenameError(err) || attempt >= delays.length) throw err;
      Atomics.wait(SYNC_SLEEP_BUF, 0, 0, delays[attempt]!);
    }
  }
}
