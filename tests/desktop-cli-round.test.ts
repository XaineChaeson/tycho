// A verified sender must land once on the original CLI, even with runtime download unavailable.
// This case simulates only the native proof producer, lead decision and executor command.
import './guard.ts';
import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { desktopRound } from './desktop-cli-round.ts';
import { tableReadable } from './node-run-fixture.ts';

test('desktop proof over HTTP dispatches to a separate CLI and unlink leaves it polling', { timeout: 300_000 }, async t => {
  if (!await tableReadable()) return t.skip('本机无法核实进程表');
  const b = await desktopRound();
  t.after(b.stop);
  const { origin, host } = b;
  const login = await fetch(origin + '/login', { method: 'POST', headers: { origin },
    body: new URLSearchParams({ credential: host.auth.createLink().credential }), redirect: 'manual' });
  assert.equal(login.status, 303);
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
  const post = async (path: string, body = {}) => {
    const r = await fetch(origin + path, { method: 'POST', headers: { cookie, origin, 'content-type': 'application/json' },
      body: JSON.stringify(body) });
    assert.ok(r.ok, path + ' HTTP ' + r.status);
    return await r.json() as { ticket: string; device: { candidate_state: string; execution_state: string } };
  };
  const install_id = randomBytes(16).toString('hex'), install_secret = randomBytes(32).toString('hex');
  const proof = (ticket: string) => ({ ticket, install_id, install_secret, node_id: b.identity.id,
    node_proof: createHmac('sha256', createHash('sha256').update(b.token).digest('hex'))
      .update(`tycho-cli-v1:${ticket}:${install_id}:${b.identity.id}`).digest('hex') });
  const bind = async () => (await post('/api/desktop/bind/complete', proof((await post('/api/desktop/bind/challenge')).ticket))).device;
  const found = await bind();
  assert.equal(found.candidate_state, 'online');
  assert.equal(found.execution_state, 'console_only');
  const action = await post('/api/desktop/device/action-ticket', { action: 'enable_execution' });
  await post('/api/desktop/device/link-existing', proof(action.ticket));
  assert.equal((await bind()).execution_state, 'ready');
  await post('/api/messages', { project_id: b.project, text: '在本机写入临时标记' });
  const delivery = await b.dispatch();
  assert.deepEqual(delivery, b.preflight);
  assert.equal(delivery.markers, 1);
  assert.equal(delivery.runs, 1);
  assert.equal(delivery.summary, '节点上这一轮跑完了');
  assert.equal(JSON.stringify(delivery).includes(b.identity.id), false);
  await post('/api/desktop/device/disable');
  assert.equal((await bind()).execution_state, 'console_only');
  b.verify();
});
