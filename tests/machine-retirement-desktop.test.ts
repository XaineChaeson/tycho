// A machine retirement must revoke only the installations the owner saw, and an
// aborted retirement must preserve their live streams, cached tickets and logins.
import './guard.ts';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { createDesktopDevices } from '../service/desktop-devices.ts';
import { InputError } from '../service/errors.ts';
import { createNodes } from '../service/nodes.ts';
import type { MachineReplacementPreview } from '../shared/machine-replacement.ts';
import { consoleApp } from './console-helpers.ts';
import { fixture, NODES_TUNED, USER } from './helpers.ts';

async function setup(t: TestContext) {
  let abort = false;
  const f = fixture(t, { testHooks: {
    beforeCommit(actions) {
      if (abort && actions.includes('machine.retire_cleanup')) throw new InputError('拒绝提交示例');
    },
  } });
  const { ledger } = f;
  const nodes = createNodes({ ledger, ...NODES_TUNED });
  const departed: string[] = [];
  const leave = nodes.leave;
  nodes.leave = id => {
    assert.equal(f.peek('SELECT uid FROM machine WHERE id = ?', id).length, 0);
    departed.push(id);
    return leave(id);
  };
  const desktopDevices = createDesktopDevices({ ledger, isMachineConnected: nodes.connected });
  const app = await consoleApp(t, { f, nodes, desktopDevices });
  function join(machineName = 'office') {
    const nodeToken = randomBytes(32).toString('hex');
    const tokenHash = createHash('sha256').update(nodeToken).digest('hex');
    const nodeId = randomBytes(16).toString('hex');
    const { uid, id } = ledger.joinMachine({
      id: machineName, host: machineName, nodeId, tokenHash, platform: 'win32', source: null, ephemeral: false,
    }, USER);
    return { uid, id, tokenHash, node_id: nodeId, node_token: nodeToken };
  }
  const old = join();
  async function bind(machine = old) {
    const headers = { ...app.origin, Cookie: await app.signIn(), 'Content-Type': 'application/json' };
    const install_id = randomBytes(16).toString('hex');
    const install_secret = randomBytes(32).toString('hex');
    const challenge = await app.post('/api/desktop/bind/challenge', {}, headers);
    const { ticket } = await challenge.json() as { ticket: string };
    const bound = await app.post('/api/desktop/bind/complete', {
      ticket, install_id, install_secret, device_label: '办公桌面', platform: 'win32', arch: 'x64', app_version: '0.2.6',
    }, headers);
    assert.equal(bound.status, 200);
    async function action(kind: string) {
      const res = await app.post('/api/desktop/device/action-ticket', { action: kind }, headers);
      assert.equal(res.status, 201);
      return (await res.json() as { ticket: string }).ticket;
    }
    const linked = await app.post('/api/desktop/device/link-existing', {
      ticket: await action('enable_execution'), install_id, install_secret,
      node_id: machine.node_id, node_token: machine.node_token,
    }, headers);
    assert.equal(linked.status, 200);
    const pending = await action('runtime_bootstrap');
    return {
      install_id, headers,
      status: async () => (await app.get('/api/desktop/device', headers)).status,
      peek: () => desktopDevices.peekActionTicket(pending, false, 'runtime_bootstrap', install_id, install_secret),
    };
  }
  async function preview(base?: MachineReplacementPreview, targetUid?: string) {
    const res = await app.post('/api/machines/replacement/preview', {
      old_uid: old.uid,
      ...(targetUid ? { mode: 'replace', target_uid: targetUid, retire_old: false } : { mode: 'retire' }),
      ...(base ? {
        expected_plan_id: base.plan_id, expected_decision_hash: base.decision_hash,
        expected_state_fingerprint: base.state_fingerprint, confirm_l2_changes: true,
        acknowledge_offline_output_risk: base.requires_offline_output_ack,
      } : {}),
    });
    assert.equal(res.status, 200);
    return (await res.json() as { preview: MachineReplacementPreview }).preview;
  }
  const apply = (plan_id: string) => app.post('/api/machines/replacement/apply', { plan_id, idempotency_key: 'clean-office' });
  return { app, f, ledger, old, join, bind, preview, apply, departed, nodes, setAbort: (value: boolean) => { abort = value; } };
}

test('retirement commits desktop, sessions and node together before closing cached access and SSE', async t => {
  const { app, f, ledger, old, bind, preview, apply, departed, setAbort } = await setup(t);
  const devices = [await bind(), await bind()];
  const { plan_id, can_apply } = await preview(await preview());
  assert.equal(can_apply, true);
  const events = await app.get('/api/stream', devices[0]!.headers);
  assert.equal(events.status, 200);
  assert.equal(app.stream.size, 1);
  setAbort(true);
  assert.equal((await apply(plan_id)).status, 400);
  assert.equal(f.peek("SELECT seq FROM change WHERE action IN ('desktop_client.revoke','machine.retire_cleanup')").length, 0);
  assert.equal(ledger.machineByNodeToken(old.tokenHash)?.uid, old.uid);
  assert.equal(app.stream.size, 1);
  assert.deepEqual(departed, []);
  for (const d of devices) {
    assert.equal(await d.status(), 200);
    assert.equal(d.peek().record.machine_uid, old.uid);
  }
  setAbort(false);
  const success = await apply(plan_id);
  assert.equal(success.status, 200);
  assert.equal((await success.json() as { revoked_desktop_clients: number }).revoked_desktop_clients, 2);
  assert.equal(app.stream.size, 0);
  await events.text();
  assert.equal(ledger.machineByNodeToken(old.tokenHash), undefined);
  for (const d of devices) {
    assert.equal(await d.status(), 401);
    assert.throws(d.peek);
    assert.ok(ledger.getDesktopClient(d.install_id)?.revoked_at);
  }
  assert.equal((await (await apply(plan_id)).json() as { idempotent_replay: boolean }).idempotent_replay, true);
  assert.deepEqual(departed, [old.id]);
});

test('swapping a desktop for another without changing the count invalidates the plan', async t => {
  const { ledger, old, bind, preview, apply } = await setup(t);
  const first = await bind();
  const { plan_id } = await preview(await preview());
  ledger.updateDesktopClient(first.install_id, { machine_uid: null, node_id: null, execution_opt_in: false },
    'desktop_client.disable_execution', {}, USER);
  const second = await bind();
  const response = await apply(plan_id);
  assert.equal(response.status, 409);
  assert.equal((await response.json() as { code: string }).code, 'PLAN_STALE');
  assert.equal(second.peek().record.machine_uid, old.uid);
  assert.equal(await first.status(), 200);
});

test('stale UID cleanup with no projects leaves a same-name replacement authenticated', async t => {
  const { ledger, old, join, bind, preview, apply, departed } = await setup(t);
  const stale = await bind();
  ledger.deleteMachine(old.id, USER);
  const fresh = join();
  const current = await bind(fresh);
  const { plan_id } = await preview(await preview());
  assert.equal((await apply(plan_id)).status, 200);
  assert.equal(await stale.status(), 401);
  assert.equal(await current.status(), 200);
  assert.equal(ledger.machineByNodeToken(fresh.tokenHash)?.uid, fresh.uid);
  assert.deepEqual(departed, []);
});

for (const revokeDuringProbe of [false, true]) {
  test(`kept desktop survives folder replacement and operator is rechecked after probing (revoked: ${revokeDuringProbe})`, async t => {
    const { app, f, old, join, bind, preview, apply, departed, nodes } = await setup(t);
    const kept = await bind();
    const target = join('replacement');
    nodes.connected = id => id === target.id;
    let revoke = false;
    nodes.send = async (_id, command) => {
      assert.equal(command.kind, 'browse_dirs');
      if (revoke) {
        const actor = app.auth.authenticate(app.cookie)!;
        assert.equal(app.auth.revokeSession(actor.id, USER), true);
      }
      return { path: '/work', parent: '/', dirs: [], files: [] };
    };
    assert.equal((await app.send('PUT', `/api/projects/${f.projectId}`, {
      sources: [{ kind: 'folder', machine_uid: old.uid, path: '/work' }],
    })).status, 200);
    const base = await preview(undefined, target.uid);
    assert.equal(base.can_apply, true);
    const plan = await preview(base, target.uid);
    revoke = revokeDuringProbe;
    const response = await apply(plan.plan_id);
    assert.equal(response.status, revoke ? 401 : 200);
    const source = f.ledger.projectSources(f.projectId)[0];
    assert.ok(source?.kind === 'folder');
    assert.equal(source.machine_uid, revoke ? old.uid : target.uid);
    assert.equal(kept.peek().record.machine_uid, old.uid);
    assert.equal(await kept.status(), 200);
    assert.deepEqual(departed, []);
  });
}
