import { mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { verifySnapshot } from './db.ts';
import { backupSnapshotObjects } from './snapshot-object-backup.ts';

const MAX_PRE_UPGRADE_BACKUPS = 3;

export async function createPreUpgradeLedgerBackup(dataDir: string, currentVersion: string): Promise<string> {
  const sourcePath = join(dataDir, 'ledger.db');
  const backupsDir = join(dataDir, 'host-updates', 'backups');
  mkdirSync(backupsDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const safeVersion = currentVersion.replace(/[^0-9A-Za-z._-]/g, '_');
  const target = join(backupsDir, `ledger-pre-upgrade-${stamp}-v${safeVersion}.db`);
  const partial = `${target}.partial`;
  try {
    const source = new DatabaseSync(sourcePath, { readOnly: true });
    try {
      await backup(source, partial, { rate: 2 ** 31 - 1 });
    } finally {
      source.close();
    }
    verifySnapshot(partial);
    await backupSnapshotObjects({ ledgerFile: partial, from: dataDir, to: backupsDir });
    renameSync(partial, target);
  } finally {
    rmSync(partial, { force: true });
  }
  // Keep only the most recent pre-upgrade safety snapshots.
  try {
    const entries = readdirSync(backupsDir)
      .filter((name) => name.startsWith('ledger-pre-upgrade-') && name.endsWith('.db'))
      .sort()
      .reverse();
    for (const stale of entries.slice(MAX_PRE_UPGRADE_BACKUPS)) {
      rmSync(join(backupsDir, stale), { force: true });
    }
  } catch {
    // Best-effort pruning only.
  }
  return target;
}
