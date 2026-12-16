// A second live CLI must not steal a message, including after the sender is revoked.
// Both proof producers, the lead decision and executor command are test doubles.
import './guard.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { desktopRound, linkDesktop } from './desktop-cli-round.ts';
import { tableReadable } from './node-run-fixture.ts';

test('two desktop sessions dispatch A/B/A to independent CLIs and only B remains usable after revoking A', { timeout: 300_000 }, async t => {
  assert.ok(await tableReadable(), '本机无法核实进程表');
  const round = await desktopRound();
  t.after(round.stop);
  assert.notEqual(round.a.home, round.b.home);
  assert.notEqual(round.a.origin, round.b.origin);
  const a = await linkDesktop(round, round.a);
  const b = await linkDesktop(round, round.b);
  const first = await a.send();
  const delivery = await round.dispatch(round.a, first);
  assert.deepEqual(delivery, round.preflight);
  assert.equal(delivery.markers, 1);
  assert.equal(delivery.runs, 1);
  assert.equal(delivery.summary, '节点上这一轮跑完了');
  assert.equal(JSON.stringify(delivery).includes(round.a.identity.id), false);
  const other = await round.dispatch(round.b, await b.send());
  assert.notEqual(other.target, delivery.target);
  await round.checkDisconnect(first);
  round.verify();
  assert.deepEqual(await round.dispatch(round.a, await a.send()), delivery);
  await a.revoke();
  await round.refuse(first);
  assert.deepEqual(await round.dispatch(round.b, await b.send()), other);
  await b.unlink();
  await round.refuse(await b.send());
  round.verify();
});
