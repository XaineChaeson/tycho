import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const hashFile = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

export function writeRecord(path: string, value: unknown): void {
  const temp = path + '.' + process.pid + '.tmp';
  writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flush: true });
  renameSync(temp, path);
}

export async function exclusive<T>(dir: string, action: () => Promise<T>): Promise<T> {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // The OS releases SQLite's writer lock even on SIGKILL. Journal files are committed separately.
  const db = new DatabaseSync(join(dir, 'operation.lock.db'));
  try { db.exec('BEGIN IMMEDIATE'); return await action(); }
  finally { db.close(); }
}
