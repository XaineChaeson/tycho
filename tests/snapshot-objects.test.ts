// Guards against freezing the same attachment into every SQLite row, losing immutable
// bytes on restart or restore, and publishing a backup whose attachments are unreadable.
import './guard.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createBackups } from '../service/backup.ts';
import { createPreUpgradeLedgerBackup } from '../service/host-update.ts';
import { restoreBackup } from '../service/restore.ts';
import { writeSnapshot } from '../runner/snapshot.ts';
import { consoleApp } from './console-helpers.ts';
import { claudeTier, DONE, fixture, USER } from './helpers.ts';

const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

test('five rounds freeze each payload once and restore their original worker bytes from online backup', async (t) => {
  const f = fixture(t);
  const binary = Buffer.alloc(1024 * 1024, 0xbd);
  const text = '冻结附件\n'.repeat(8192);
  const projectFiles = [
    { id: 'file1', name: 'large.bin', path: 'project-files/large.bin', mime: 'application/octet-stream', encoding: 'base64', text: binary.toString('base64') },
    { id: 'file2', name: 'notes.txt', path: 'project-files/notes.txt', mime: 'text/plain', text },
  ];
  const ids: string[] = [];
  let inlineBytes = 0;
  let storedBytes = 0;
  const task = f.queuedTask();
  for (let i = 0; i < 5; i++) {
    if (i) f.ledger.continueTask(task.id, '继续核对原附件', undefined, USER);
    const run = f.ledger.createRun(task.id, { ...f.login, expectedRevision: f.task(task.id).revision, snapshot: {
      brief: '数据核对', history: [], timeout_ms: 1000, tier: 'standard', tier_value: claudeTier('file'),
      ...(i ? { session_ref: 'continued' } : {}), project_files: projectFiles,
    } }, USER);
    const row = f.run(run.id).snapshot_json;
    storedBytes += Buffer.byteLength(row);
    const comparable = { ...JSON.parse(row), project_files: projectFiles };
    inlineBytes += Buffer.byteLength(JSON.stringify(comparable));
    assert.ok(!row.includes(binary.subarray(0, 120).toString('base64')), 'the persisted snapshot still embeds the binary');
    assert.equal(JSON.parse(row).project_files[0].id, 'file1');
    ids.push(run.id);
    f.ledger.markRunRunning(run.id, { sessionRef: 'continued' });
    f.ledger.settleRun(run.id, 0, DONE);
  }
  assert.ok(storedBytes < inlineBytes / 100);
  const objects = join(f.dir, 'snapshot-objects');
  assert.deepEqual(readdirSync(objects).sort(), [digest(binary), digest(Buffer.from(text))].sort());
  if (process.platform !== 'win32') {
    assert.equal(statSync(objects).mode & 0o777, 0o700);
    assert.equal(statSync(join(objects, digest(binary))).mode & 0o777, 0o600);
  }
  t.diagnostic(`five rounds: inline=${inlineBytes} bytes, stored=${storedBytes} bytes, distinct objects=${binary.length + Buffer.byteLength(text)} bytes`);

  const legacy = f.runningRun().run;
  f.setRunSnapshot(legacy.id, { ...JSON.parse(f.run(ids[0]!).snapshot_json), project_files: projectFiles });
  ids.push(legacy.id);

  const { get } = await consoleApp(t, { f });
  for (const id of [ids[0]!, legacy.id]) {
    const response = await get('/api/runs/' + id + '/snapshot');
    assert.equal(response.status, 200);
    const { snapshot } = await response.json() as { snapshot: { project_files: unknown } };
    assert.deepEqual(snapshot.project_files, projectFiles);
  }

  const backupsDir = join(f.dir, 'backups');
  mkdirSync(backupsDir);
  const backups = createBackups({ dataDir: f.dir, config: () => ({ dir: backupsDir, at: '01:00', keepDays: 2 }),
    ledger: f.ledger, recovering: () => false, log: () => {} });
  const result = await backups.trigger();
  assert.ok(result.ok, JSON.stringify(result));
  const backup = join(backupsDir, readdirSync(backupsDir)[0]!);
  const restored = join(f.dir, 'restored');
  restoreBackup(restored, backup);
  const reopened = f.open({}, join(restored, 'ledger.db'));
  for (const id of ids) {
    const round = reopened.readRunSnapshot(reopened.getRun(id));
    assert.deepEqual(round.project_files, projectFiles);
    const output = join(restored, id);
    writeSnapshot(round, output);
    assert.equal(digest(readFileSync(join(output, 'project-files', 'large.bin'))), digest(binary));
    assert.equal(readFileSync(join(output, 'project-files', 'notes.txt'), 'utf8'), text);
  }
  const preUpgradeFile = await createPreUpgradeLedgerBackup(f.dir, '1.1.0');
  const rollback = join(f.dir, 'rollback');
  restoreBackup(rollback, preUpgradeFile);
  const rollbackLedger = f.open({}, join(rollback, 'ledger.db'));
  assert.deepEqual(rollbackLedger.readRunSnapshot(rollbackLedger.getRun(ids[0]!)).project_files, projectFiles);

  const repairDir = join(f.dir, 'repair');
  const damagedObjects = join(repairDir, 'snapshot-objects');
  mkdirSync(damagedObjects, { recursive: true, mode: 0o755 });
  writeFileSync(join(damagedObjects, digest(binary)), 'broken');
  const recoveredText = join(damagedObjects, digest(Buffer.from(text)));
  writeFileSync(recoveredText, text, { mode: 0o644 });
  restoreBackup(repairDir, backup);
  assert.equal(digest(readFileSync(join(damagedObjects, digest(binary)))), digest(binary));
  if (process.platform !== 'win32') {
    assert.equal(statSync(damagedObjects).mode & 0o777, 0o700);
    assert.equal(statSync(recoveredText).mode & 0o777, 0o600);
  }

  writeFileSync(join(objects, digest(binary)), Buffer.alloc(binary.length, 0));
  assert.throws(() => f.ledger.readRunSnapshot(f.run(ids[0]!)), /摘要/);
  assert.equal((await backups.trigger()).ok, false);
  await assert.rejects(createPreUpgradeLedgerBackup(f.dir, '1.1.0'), /摘要/);
  assert.equal(readdirSync(join(f.dir, 'host-updates', 'backups')).some(name => name.endsWith('.partial')), false);
  writeFileSync(join(backup, 'snapshot-objects', digest(binary)), 'bad');
  assert.throws(() => restoreBackup(join(f.dir, 'broken'), backup), /摘要/);
});
