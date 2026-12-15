// Guards against deleting after revocation, and retries evicting the last rollback for an older program.
import './guard.ts';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createBackups } from '../service/backup.ts';
import { createPreUpgradeLedgerBackup } from '../service/release-backup.ts';
import { fixture } from './helpers.ts';

test('daily rotation rechecks permission even when reconfiguration waits for publication', async t => {
  const f = fixture(t);
  const dir = join(f.dir, 'daily');
  mkdirSync(dir);
  let day = 1;
  let enabled = true;
  const backups = createBackups({
    dataDir: f.dir, ledger: f.ledger, recovering: () => false,
    config: () => ({ dir: enabled ? dir : '', keepDays: 1, at: '01:00' }),
    clock: { now: () => new Date(2026, 10, day, 12).getTime(), setTimer() {}, clearTimer() {} },
    hooks: { beforeInstall() { if (day === 3) enabled = false; } },
  });
  assert.ok((await backups.trigger()).ok);
  day = 3;
  assert.ok((await backups.trigger()).ok);
  assert.ok(existsSync(join(dir, '2026-11-01', 'ledger.db')), '撤权后必须保留旧日备');
});

test('retries cannot evict the only pre-upgrade snapshot of the previous version', async t => {
  const { dir } = fixture(t);
  const first = await createPreUpgradeLedgerBackup(dir, '1.7.0');
  for (let i = 0; i < 3; i++) await createPreUpgradeLedgerBackup(dir, '1.7.1');
  assert.ok(existsSync(first), '连续重试后原版回退点必须仍在');
});
