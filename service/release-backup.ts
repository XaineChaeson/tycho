import { lstatSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { verifySnapshot } from './db.ts';
import { backupSnapshotObjects } from './snapshot-object-backup.ts';
import { acquireLock } from './lock.ts';
import { sealCopy } from './backup-evidence.ts';
import { rotatePublished } from './backup-rotation.ts';

export async function createPreUpgradeLedgerBackup(dataDir: string, currentVersion: string, allowed = () => false): Promise<string> {
  const sourcePath = join(dataDir, 'ledger.db');
  const backupsDir = join(dataDir, 'host-updates', 'backups');
  mkdirSync(backupsDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const safeVersion = currentVersion.replace(/[^0-9A-Za-z._-]/g, '_');
  const target = join(backupsDir, `ledger-pre-upgrade-${stamp}-v${safeVersion}.db`);
  const partial = `${target}.partial`;
  const unlock = acquireLock(join(dataDir, 'upgrade-backup.lock'), console.error);
  try {
    if ([target, partial].some(file => lstatSync(file, { throwIfNoEntry: false }))) throw new Error('已有同名升级备份，请核实');
    return await publish();
  } finally { unlock(); }

  async function publish() {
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
    try {
      const fresh = await sealCopy(dataDir, backupsDir, basename(target), currentVersion);
      await rotatePublished({ data: dataDir, root: backupsDir, fresh, allowed, log: console.error,
        policy: { kind: 'upgrade', next: null } });
    } catch (err) {
      console.error('暂停升级副本轮换：' + String(err));
    }
    return target;
  }
}
