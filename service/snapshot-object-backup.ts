import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { isMainThread, Worker, workerData } from 'node:worker_threads';
import { readSnapshotObject, storeSnapshotObject } from './snapshot-objects.ts';

interface CopyJob {
  ledgerFile: string;
  from: string;
  to: string;
}

// Enumerate the immutable backup's references, never the live ledger or live project files.
// A missing or corrupt object fails the backup before publication and a restore before replacement.
export function copySnapshotObjects({ ledgerFile, from, to }: CopyJob): void {
  const url = pathToFileURL(ledgerFile);
  url.searchParams.set('immutable', '1');
  const db = new DatabaseSync(url, { readOnly: true });
  try {
    const refs = db.prepare(`SELECT DISTINCT json_extract(file.value, '$.object_sha256') AS digest
      FROM run, json_each(CASE WHEN json_valid(snapshot_json) THEN snapshot_json END, '$.project_files') file
      WHERE CASE WHEN file.type = 'object' THEN json_type(file.value, '$.object_sha256') IS NOT NULL END`);
    for (const { digest } of refs.iterate()) {
      const bytes = readSnapshotObject(from, digest);
      if (from !== to) storeSnapshotObject(to, digest as string, bytes);
    }
  } finally {
    db.close();
  }
}

// Old ledgers can contain hundreds of MB of inline snapshots. Scanning the backup and
// verifying object bytes must not hold up the Host event loop.
export function backupSnapshotObjects(job: CopyJob): Promise<void> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: { copyFrozenAttachments: job }, execArgv: [] });
    worker.once('error', reject);
    worker.once('exit', (code) => code === 0 ? resolve() : reject(new Error('备份冻结附件失败')));
  });
}

if (!isMainThread && workerData?.copyFrozenAttachments) copySnapshotObjects(workerData.copyFrozenAttachments);
