// A process can die on either side of the intent commit or the external receipt.
// A file without any deduplication stands in for a gateway that accepted the message.
import './guard.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createOutboxSender } from '../service/outbox-sender.ts';
import { fixture, USER } from './helpers.ts';

const child = `
  import './tests/guard.ts';
  import { appendFileSync } from 'node:fs';
  import { openLedger } from './service/ledger.ts';
  import { createOutboxSender } from './service/outbox-sender.ts';
  const [path, file, point] = process.argv.slice(1);
  const crash = () => process.kill(process.pid, 'SIGKILL');
  const { outbox } = openLedger(path, { testHooks: {
    beforeCommit(actions) {
      if (point === 'before' && actions.includes('outbox.attempt')) crash();
    },
    afterCommit(actions) {
      if (point === 'intent' && actions.includes('outbox.attempt')) crash();
      if (point === 'settled' && actions.includes('outbox.settled')) crash();
    },
  } });
  const sender = createOutboxSender({
    outbox, giveUpAfterMs: () => 10000, retryFirstMs: () => 1000, retryMaxMs: () => 1000,
    channels: { async wecom(row) {
      appendFileSync(file, row.id + '\\n');
      if (point === 'accepted') crash();
    } },
  });
  sender.start();
  await sender.stop();
`;

for (const point of ['before', 'intent', 'accepted', 'settled']) {
  test(`SIGKILL at ${point}: reopen the same ledger without replaying an unconfirmed send`, async t => {
    const f = fixture(t);
    const row = f.ledger.outbox.enqueue('wecom', 'markdown', { external_id: 'e5' });
    f.ledger.close();
    const file = join(f.dir, 'accepted');
    writeFileSync(file, '');
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', child, f.path, file, point], {
      cwd: join(import.meta.dirname, '..'), encoding: 'utf8', timeout: 15000,
      env: { ...process.env, TYCHO_DATA: f.dir, TYCHO_PREFIX: join(f.dir, 'prefix') },
    });
    assert.ifError(result.error);
    assert.ok(result.signal === 'SIGKILL' || (process.platform === 'win32' && result.status === 1 && !result.stderr), result.stderr);
    const ledger = f.open();
    const other = ledger.outbox.enqueue('weixin', 'markdown', {});
    const accepted = (id: string) => readFileSync(file, 'utf8').split('\n').filter(line => line === id).length;
    const send = async ({ id }: { id: string }) => appendFileSync(file, id + '\n');
    const sender = createOutboxSender({
      outbox: ledger.outbox, channels: { wecom: send, weixin: send },
      giveUpAfterMs: () => 10000, retryFirstMs: () => 1000, retryMaxMs: () => 1000,
    });
    sender.start();
    await sender.stop();
    assert.equal(accepted(row.id), point === 'intent' ? 0 : 1);
    assert.equal(accepted(other.id), 1);
    const unknown = point === 'intent' || point === 'accepted';
    const failures = ledger.outbox.listInboxFailures(false);
    assert.equal(failures.length, unknown ? 1 : 0);
    if (unknown) {
      assert.equal(failures[0]!.id, row.id);
      assert.match(failures[0]!.error!, /未确认/);
      assert.throws(() => ledger.outbox.retry(row.id, USER), /未确认/);
      ledger.outbox.confirmReceived(row.id, USER);
    }
    assert.deepEqual(ledger.outbox.counts(), { pending: 0, given_up: 0 });
    assert.equal(f.peek("SELECT * FROM change WHERE action = 'outbox.attempt' AND json_extract(detail_json, '$.outbox_id') = ?", row.id).length, 1);
  });
}
